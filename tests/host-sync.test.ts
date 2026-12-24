import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../server/core/store";
import {
  decryptHostSyncEnvelope,
  encryptHostSyncEnvelope,
  generateHostSyncPairingKey,
} from "../server/core/sync-crypto";
import { runAgentScopeCompactionPrompt } from "../server/service/extractor";
import { MemoryService } from "../server/service/memory-service";
import { MemoryScheduleRunner } from "../server/service/scheduler";
import {
  parseHostSyncPeerUrl,
  sendHostSyncExchange,
  validateHostSyncListenHost,
} from "../server/service/sync-exchange";
import { HostSyncService } from "../server/service/sync-service";
import {
  formatHostSyncPairingInvite,
  parseHostSyncImportInput,
} from "../shared/contracts";
import {
  DEFAULT_HOST_SYNC_SETTINGS,
  PersonalMemorySettingsSchema,
} from "../shared/settings";

const tempDirs: string[] = [];
const activeServices: HostSyncService[] = [];

function createTempHome(prefix = "pmem-host-sync-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function mockPaseoWithProjects(
  projects: Array<{ projectId: string; projectKey?: string | null }>,
) {
  return {
    projects: {
      async list() {
        return { projects };
      },
    },
  } as never;
}

afterEach(async () => {
  while (activeServices.length > 0) {
    await activeServices.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("HostSync V3 Lite (Peer-to-Peer Encrypted Periodic Sync)", () => {
  it("defaults to disabled with 4-hour interval and enforces strict bind-host & URL safety", () => {
    const parsed = PersonalMemorySettingsSchema.parse({});
    expect(parsed.hostSync).toEqual(DEFAULT_HOST_SYNC_SETTINGS);
    expect(parsed.hostSync.enabled).toBe(false);
    expect(parsed.hostSync.autoSyncEnabled).toBe(false);
    expect(parsed.hostSync.intervalHours).toBe(4);
    expect(parsed.hostSync.listenHost).toBe("127.0.0.1");

    expect(validateHostSyncListenHost("127.0.0.1")).toBe("127.0.0.1");
    expect(validateHostSyncListenHost("localhost")).toBe("127.0.0.1");
    expect(validateHostSyncListenHost("100.64.1.2")).toBe("100.64.1.2");
    expect(validateHostSyncListenHost("192.168.1.10")).toBe("192.168.1.10");
    expect(() => validateHostSyncListenHost("0.0.0.0")).toThrow(/forbidden/i);
    expect(() => validateHostSyncListenHost("::")).toThrow(/forbidden/i);
    expect(() => validateHostSyncListenHost("8.8.8.8")).toThrow(/not allowed/i);

    expect(parseHostSyncPeerUrl("http://127.0.0.1:38421").pathname).toBe("/pmem-sync/exchange");
    expect(() => parseHostSyncPeerUrl("http://user:pass@127.0.0.1:38421")).toThrow(/credentials/i);
    expect(() => parseHostSyncPeerUrl("ftp://127.0.0.1:38421")).toThrow(/protocol/i);
  });

  it("performs bidirectional encrypted exchange, maps Git projectKey, preserves Lamport content winner over feedback, and skips sensitive/workspace entries", async () => {
    const homeA = createTempHome("pmem-host-a-");
    const homeB = createTempHome("pmem-host-b-");
    const storeA = new MemoryStore({ homeDir: homeA, hostId: "host-mac" });
    const storeB = new MemoryStore({ homeDir: homeB, hostId: "host-devbox" });
    const svcA = new MemoryService({ store: storeA });
    const svcB = new MemoryService({ store: storeB });

    const projectsA = [
      { projectId: "prj_mac_repo", projectKey: "remote:github.com/z-xiaoxu/demo" },
      { projectId: "prj_mac_only", projectKey: "remote:github.com/z-xiaoxu/mac-only" },
      { projectId: "prj_mac_local", projectKey: "host:srv_mac:/Users/me/scratch" },
    ];
    let projectsB: Array<{ projectId: string; projectKey?: string | null }> = [
      { projectId: "prj_devbox_repo", projectKey: "remote:github.com/z-xiaoxu/demo" },
    ];

    const syncA = new HostSyncService({
      service: svcA,
      homeDir: homeA,
      getPaseo: () => mockPaseoWithProjects(projectsA),
    });
    const syncB = new HostSyncService({
      service: svcB,
      homeDir: homeB,
      getPaseo: () => mockPaseoWithProjects(projectsB),
    });
    activeServices.push(syncA, syncB);

    // Pair both hosts with the same 32-byte key
    const { pairingKey } = syncB.generatePairingKey();
    syncA.setPairingKey(pairingKey);

    // Start listener on B (ephemeral port via listenPort=0? Settings schema requires >=1024, so pick an available port)
    const port = 39000 + Math.floor(Math.random() * 10000);
    syncB.applySettings({
      ...DEFAULT_HOST_SYNC_SETTINGS,
      enabled: true,
      listenEnabled: true,
      listenHost: "127.0.0.1",
      listenPort: port,
    });
    await syncB.waitForReconcile();
    expect(syncB.getStatus().listening).toBe(true);

    syncA.applySettings({
      ...DEFAULT_HOST_SYNC_SETTINGS,
      enabled: true,
      peerUrl: `http://127.0.0.1:${port}`,
      autoSyncEnabled: true,
      intervalHours: 4,
    });
    await syncA.waitForReconcile();

    // Populate memories on A and B
    const memGlobalA = svcA.update({
      createDetail: {
        title: "回复语言偏好",
        content: "统一使用简体中文回复",
        category: "preference",
        scope: { type: "global" },
      },
    }).details[0]!;
    svcA.update({
      createDetail: {
        title: "Demo 仓库单测命令",
        content: "提交前必须运行 npm run typecheck",
        category: "procedure",
        scope: { type: "project", id: "prj_mac_repo" },
      },
    });
    svcA.update({
      createDetail: {
        title: "Mac 尚未在 Devbox 打开的项目",
        content: "仅在 mac-only 仓库使用的部署约定",
        category: "project",
        scope: { type: "project", id: "prj_mac_only" },
      },
    });
    svcA.update({
      createDetail: {
        title: "非 Git 本地目录笔记",
        content: "只属于 Mac 本地目录",
        category: "fact",
        scope: { type: "project", id: "prj_mac_local" },
      },
    });
    svcA.update({
      createDetail: {
        title: "工作区临时草稿",
        content: "不该跨主机同步",
        category: "other",
        scope: { type: "workspace", id: "ws-mac-1" },
      },
    });
    svcA.update({
      createDetail: {
        title: "个人身份证号",
        content: "身份证 110101199001011234",
        category: "other",
        scope: { type: "global" },
        sensitive: true,
      },
    });

    svcB.update({
      createDetail: {
        title: "Devbox Go Proxy 配置",
        content: "GOPROXY=https://proxy.golang.org,direct",
        category: "fact",
        scope: { type: "global" },
      },
    });

    // First exchange: both hosts merge
    const run1 = await syncA.syncWithPeerNow(mockPaseoWithProjects(projectsA), "manual");
    expect(run1.ok).toBe(true);

    const titlesOnA = svcA.getState().details.map((d) => d.title);
    const titlesOnB = svcB.getState().details.map((d) => d.title);

    expect(titlesOnA).toContain("Devbox Go Proxy 配置");
    expect(titlesOnB).toContain("回复语言偏好");
    expect(titlesOnB).toContain("Demo 仓库单测命令");
    // Workspace, non-git, sensitive, and unmatched project MUST NOT appear on B
    expect(titlesOnB).not.toContain("工作区临时草稿");
    expect(titlesOnB).not.toContain("非 Git 本地目录笔记");
    expect(titlesOnB).not.toContain("个人身份证号");
    expect(titlesOnB).not.toContain("Mac 尚未在 Devbox 打开的项目");
    expect(syncB.getStatus().lastStats?.skippedUnmatchedProjects).toBe(1);

    // Mapped project memory on B has B's local projectId
    const demoOnB = svcB.getState().details.find((d) => d.title === "Demo 仓库单测命令")!;
    expect(demoOnB.scope).toEqual({ type: "project", id: "prj_devbox_repo" });

    // Second exchange immediately is idempotent
    const run2 = await syncA.syncWithPeerNow(mockPaseoWithProjects(projectsA), "manual");
    expect(run2.ok).toBe(true);
    expect(run2.status.lastStats?.importedCount).toBe(0);
    expect(run2.status.lastStats?.updatedCount).toBe(0);

    // Lamport content edit on A beats helpful feedback `updatedAt` on B (no stale content rollback!)
    svcA.update({
      editDetail: {
        id: memGlobalA.id,
        content: "统一使用简体中文回复，结论先行",
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    const globalAOnB = svcB.getState().details.find((d) => d.title === "回复语言偏好")!;
    svcB.update({ feedback: { id: globalAOnB.id, value: "helpful" } });

    const run3 = await syncA.syncWithPeerNow(mockPaseoWithProjects(projectsA), "manual");
    expect(run3.ok).toBe(true);
    const syncedOnA = svcA.getState().details.find((d) => d.title === "回复语言偏好")!;
    const syncedOnB = svcB.getState().details.find((d) => d.title === "回复语言偏好")!;
    expect(syncedOnA.content).toBe("统一使用简体中文回复，结论先行");
    expect(syncedOnB.content).toBe("统一使用简体中文回复，结论先行");
    expect(syncedOnA.helpfulCount).toBe(1);
    expect(syncedOnB.helpfulCount).toBe(1);

    // Later B opens `mac-only` project -> next sync automatically imports it (no Pending table needed!)
    projectsB = [
      ...projectsB,
      { projectId: "prj_devbox_mac_only", projectKey: "remote:github.com/z-xiaoxu/mac-only" },
    ];
    const run4 = await syncA.syncWithPeerNow(mockPaseoWithProjects(projectsA), "manual");
    expect(run4.ok).toBe(true);
    const macOnlyOnB = svcB.getState().details.find((d) => d.title === "Mac 尚未在 Devbox 打开的项目");
    expect(macOnlyOnB?.scope).toEqual({ type: "project", id: "prj_devbox_mac_only" });
  });

  it("propagates explicit deletions & sensitive retractions (Remove-Wins), isolates local GC, and rejects wrong key / replay", async () => {
    const homeA = createTempHome("pmem-tomb-a-");
    const homeB = createTempHome("pmem-tomb-b-");
    const storeA = new MemoryStore({ homeDir: homeA, hostId: "host-a" });
    const storeB = new MemoryStore({ homeDir: homeB, hostId: "host-b" });
    const svcA = new MemoryService({ store: storeA });
    const svcB = new MemoryService({ store: storeB });

    const syncA = new HostSyncService({ service: svcA, homeDir: homeA, getPaseo: () => undefined });
    const syncB = new HostSyncService({ service: svcB, homeDir: homeB, getPaseo: () => undefined });
    activeServices.push(syncA, syncB);

    const { pairingKey } = syncB.generatePairingKey();
    syncA.setPairingKey(pairingKey);
    const port = 49000 + Math.floor(Math.random() * 10000);
    syncB.applySettings({
      ...DEFAULT_HOST_SYNC_SETTINGS,
      enabled: true,
      listenEnabled: true,
      listenHost: "127.0.0.1",
      listenPort: port,
    });
    await syncB.waitForReconcile();
    syncA.applySettings({
      ...DEFAULT_HOST_SYNC_SETTINGS,
      enabled: true,
      peerUrl: `http://127.0.0.1:${port}`,
    });
    await syncA.waitForReconcile();

    // Create 3 memories on A and sync to B
    svcA.update({
      createDetail: { title: "待删除记忆", content: "将被用户主动删除", category: "fact", scope: { type: "global" } },
    });
    svcA.update({
      createDetail: { title: "待撤回敏感记忆", content: "初始普通内容", category: "fact", scope: { type: "global" } },
    });
    svcA.update({
      createDetail: {
        title: "仅在B被GC淘汰的记忆",
        content: "自动记忆将在小容量B上过期",
        category: "fact",
        origin: "automatic",
        scope: { type: "global" },
      },
    });
    expect((await syncA.syncWithPeerNow(undefined, "manual")).ok).toBe(true);
    expect(svcB.getState().details).toHaveLength(3);

    // 1. A deletes "待删除记忆" while B edits it offline -> Remove-Wins deletes it on B too
    const delOnA = svcA.getState().details.find((d) => d.title === "待删除记忆")!;
    const delOnB = svcB.getState().details.find((d) => d.title === "待删除记忆")!;
    svcA.update({ deleteDetailIds: [delOnA.id] });
    svcB.update({ editDetail: { id: delOnB.id, content: "B离线改了它但应被墓碑删除" } });

    // 2. A marks "待撤回敏感记忆" as sensitive -> B's shared copy must be retracted, A keeps it locally
    const sensOnA = svcA.getState().details.find((d) => d.title === "待撤回敏感记忆")!;
    svcA.update({ editDetail: { id: sensOnA.id, sensitive: true } });

    // 3. B expires & physically GCs "仅在B被GC淘汰的记忆" locally -> MUST NOT delete it on A, and MUST NOT revive old version on B
    const gcOnB = svcB.getState().details.find((d) => d.title === "仅在B被GC淘汰的记忆")!;
    svcB.update({ settings: { inactiveGraceDays: 0 } });
    svcB.update({ editDetail: { id: gcOnB.id, status: "expired" } });
    storeB.consolidate();
    expect(svcB.getState().details.find((d) => d.title === "仅在B被GC淘汰的记忆")).toBeUndefined();

    expect((await syncA.syncWithPeerNow(undefined, "manual")).ok).toBe(true);

    // Verify Remove-Wins deletion
    expect(svcA.getState().details.find((d) => d.title === "待删除记忆")).toBeUndefined();
    expect(svcB.getState().details.find((d) => d.title === "待删除记忆")).toBeUndefined();

    // Verify privacy retraction
    expect(svcA.getState().details.find((d) => d.title === "待撤回敏感记忆")?.sensitive).toBe(true);
    expect(svcB.getState().details.find((d) => d.title === "待撤回敏感记忆")).toBeUndefined();

    // Verify local GC isolation: still alive on A, remains suppressed on B
    const gcOnA = svcA.getState().details.find((d) => d.title === "仅在B被GC淘汰的记忆");
    expect(gcOnA).toBeDefined();
    expect(svcB.getState().details.find((d) => d.title === "仅在B被GC淘汰的记忆")).toBeUndefined();

    // If A edits "仅在B被GC淘汰的记忆" to a newer logical version, B re-imports the updated version!
    svcA.update({ editDetail: { id: gcOnA!.id, content: "A 更新了这条重要记忆的 V2 内容" } });
    expect((await syncA.syncWithPeerNow(undefined, "manual")).ok).toBe(true);
    expect(svcB.getState().details.find((d) => d.title === "仅在B被GC淘汰的记忆")?.content).toBe(
      "A 更新了这条重要记忆的 V2 内容",
    );

    // 4. Security: replay old sequence is rejected with 401
    const sharedKeyBuf = Buffer.from(pairingKey, "base64url");
    const replayEnv = encryptHostSyncEnvelope({
      sharedKey: sharedKeyBuf,
      direction: "request",
      senderReplicaId: storeA.getHostSyncReplicaId(),
      sequence: 1, // stale sequence!
      payload: {
        version: 3,
        replicaId: storeA.getHostSyncReplicaId(),
        capturedAt: new Date().toISOString(),
        details: [],
        tombstones: [],
      },
    });
    await expect(
      sendHostSyncExchange({ peerUrl: `http://127.0.0.1:${port}`, envelope: replayEnv }),
    ).rejects.toThrow(/401|replay/i);

    // 5. Security: wrong pairing key is rejected without mutating B
    const wrongKeyBuf = Buffer.from(generateHostSyncPairingKey(), "base64url");
    const wrongKeyEnv = encryptHostSyncEnvelope({
      sharedKey: wrongKeyBuf,
      direction: "request",
      senderReplicaId: "attacker-replica",
      sequence: 99,
      payload: {
        version: 3,
        replicaId: "attacker-replica",
        capturedAt: new Date().toISOString(),
        details: [],
        tombstones: [],
      },
    });
    await expect(
      sendHostSyncExchange({ peerUrl: `http://127.0.0.1:${port}`, envelope: wrongKeyEnv }),
    ).rejects.toThrow(/401|authenticate/i);

    // 6. Verify decrypt direction mismatch rejection
    expect(() =>
      decryptHostSyncEnvelope({
        sharedKey: sharedKeyBuf,
        expectedDirection: "response",
        rawEnvelope: replayEnv,
      }),
    ).toThrow(/direction/i);

    // 7. Scheduled timer sync softly skips when peer is offline (listener stopped)
    await syncB.stop();
    const offlineTimerRes = await syncA.syncWithPeerNow(undefined, "timer");
    expect(offlineTimerRes.ok).toBe(true);
    expect(offlineTimerRes.summary).toMatch(/offline|unreachable/i);
  });

  it("propagates compaction superseding without duplication, isolates local LRU eviction, and parses pairing invites", async () => {
    // 1. Pairing invite encode/decode (both full invite URI and raw Base64URL key)
    const sampleKey = generateHostSyncPairingKey();
    const invite = formatHostSyncPairingInvite({
      pairingKey: sampleKey,
      peerUrl: "http://10.37.113.119:38421/pmem-sync/exchange",
    });
    expect(invite.startsWith("pmem-sync://v1?")).toBe(true);
    expect(parseHostSyncImportInput(invite)).toEqual({
      pairingKey: sampleKey,
      peerUrl: "http://10.37.113.119:38421",
    });
    expect(parseHostSyncImportInput(sampleKey)).toEqual({
      pairingKey: sampleKey,
      peerUrl: null,
    });

    // 2. Compaction superseding propagates cleanly while local LRU eviction stays isolated
    const homeA = createTempHome("pmem-comp-a-");
    const homeB = createTempHome("pmem-comp-b-");
    const storeA = new MemoryStore({ homeDir: homeA, hostId: "host-a" });
    const storeB = new MemoryStore({ homeDir: homeB, hostId: "host-b" });
    const svcA = new MemoryService({ store: storeA });
    const svcB = new MemoryService({ store: storeB });

    const syncA = new HostSyncService({ service: svcA, homeDir: homeA, getPaseo: () => undefined });
    const syncB = new HostSyncService({ service: svcB, homeDir: homeB, getPaseo: () => undefined });
    activeServices.push(syncA, syncB);

    const { pairingKey } = syncB.generatePairingKey();
    syncA.setPairingKey(pairingKey);
    const port = 49000 + Math.floor(Math.random() * 10000);
    syncB.applySettings({
      ...DEFAULT_HOST_SYNC_SETTINGS,
      enabled: true,
      listenEnabled: true,
      listenHost: "127.0.0.1",
      listenPort: port,
    });
    await syncB.waitForReconcile();
    syncA.applySettings({
      ...DEFAULT_HOST_SYNC_SETTINGS,
      enabled: true,
      peerUrl: `http://127.0.0.1:${port}`,
    });
    await syncA.waitForReconcile();

    svcA.update({
      createDetail: {
        title: "回复风格 A1",
        content: "请默认使用简体中文回复。",
        category: "preference",
        scope: { type: "global" },
      },
    });
    svcA.update({
      createDetail: {
        title: "回复风格 A2",
        content: "回答保持简洁并结论先行。",
        category: "preference",
        scope: { type: "global" },
      },
    });
    svcA.update({
      createDetail: {
        title: "低优先级临时记录",
        content: "在容量紧张的主机上会被本地 LRU 淘汰。",
        category: "fact",
        origin: "automatic",
        importance: 0.1,
        scope: { type: "global" },
      },
    });

    expect((await syncA.syncWithPeerNow(undefined, "manual")).ok).toBe(true);
    expect(svcB.getState().details.filter((d) => d.status === "active")).toHaveLength(3);

    // Compact A1 + A2 on Host A
    const a1 = svcA.getState().details.find((d) => d.title === "回复风格 A1")!;
    const a2 = svcA.getState().details.find((d) => d.title === "回复风格 A2")!;
    const compacted = await svcA.applyScheduledCompaction({ type: "global" }, [
      {
        sourceIds: [a1.id, a2.id],
        title: "回复语言与风格规范",
        category: "preference",
        content: "默认使用简体中文回复，保持简洁并结论先行。",
        keywords: ["简体中文", "简洁", "结论先行"],
        importance: 0.9,
      },
    ]);
    expect(compacted).toEqual({ mergedGroups: 1, supersededCount: 2, retiredCount: 0 });

    // Trigger local capacity LRU eviction on Host B (maxActiveMemories=10, add 8 filler entries)
    for (let i = 1; i <= 8; i += 1) {
      svcB.update({
        createDetail: {
          title: `Host B 本地高价值记忆 ${i}`,
          content: `高优先级本地保留条目 ${i}`,
          category: "decision",
          origin: "explicit",
          importance: 0.95,
          scope: { type: "global" },
        },
      });
    }
    svcB.update({ settings: { maxActiveMemories: 10, inactiveGraceDays: 30 } });
    storeB.consolidate();
    const lruOnB = svcB.getState().details.find((d) => d.title === "低优先级临时记录")!;
    expect(lruOnB.status).toBe("expired");

    // Sync A <-> B
    expect((await syncA.syncWithPeerNow(undefined, "manual")).ok).toBe(true);

    // Host B must have superseded old A1/A2 and imported merged entry (no duplicate active explosion!)
    const activeTitlesOnB = svcB
      .getState()
      .details.filter((d) => d.status === "active")
      .map((d) => d.title);
    expect(activeTitlesOnB).toContain("回复语言与风格规范");
    expect(activeTitlesOnB).not.toContain("回复风格 A1");
    expect(activeTitlesOnB).not.toContain("回复风格 A2");

    // Host A's "低优先级临时记录" MUST stay active despite Host B's local LRU eviction!
    const lruOnA = svcA.getState().details.find((d) => d.title === "低优先级临时记录")!;
    expect(lruOnA.status).toBe("active");
  });

  it("normalizes >12 compaction keywords without failing and returns quickly for slow background compaction RPC", async () => {
    const home = createTempHome("pmem-compact-rpc-");
    const store = new MemoryStore({ homeDir: home, hostId: "host-compact" });
    const svc = new MemoryService({ store });

    for (let i = 1; i <= 4; i += 1) {
      svc.update({
        createDetail: {
          title: `条目 ${i}`,
          content: `测试内容 ${i}`,
          category: "fact",
          scope: { type: "global" },
        },
      });
    }
    const items = svc.getState().details;
    const manyKeywords = Array.from({ length: 16 }, (_, i) => `kw-${i + 1}`);
    const fakePaseo = {
      providers: {
        async snapshot() {
          return {
            entries: [{ provider: "codex", enabled: true, status: "ready" }],
          };
        },
        async listModels() {
          return {
            models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, isSelectable: true }],
          };
        },
      },
      agents: {
        async create() {
          return {
            async waitForFinish() {
              await new Promise((r) => setTimeout(r, 500));
              return {
                status: "idle",
                lastMessage: JSON.stringify({
                  merges: [
                    {
                      sourceIds: [items[0]!.id, items[1]!.id],
                      title: "合并后的测试记忆",
                      category: "fact",
                      content: "合并了条目 1 和条目 2 的核心事实。",
                      keywords: manyKeywords,
                      importance: 0.85,
                    },
                  ],
                }),
              };
            },
            async archive() {},
          };
        },
      },
    } as any;

    // 1. Direct prompt parsing clamps >12 keywords to 12 instead of throwing ZodError
    const compacted = await runAgentScopeCompactionPrompt({
      paseo: fakePaseo,
      providerSlashModel: "codex/gpt-5",
      cwd: home,
      scopeLabel: "Global",
      memories: items,
    });
    expect(compacted.merges).toHaveLength(1);
    expect(compacted.merges[0]!.keywords).toHaveLength(12);
    expect(compacted.retirements).toHaveLength(0);

    // 2. triggerScheduleFromRpc returns promptly for slow agent-compact instead of hitting 30s RPC timeout
    const runner = new MemoryScheduleRunner({
      service: svc,
      getPaseo: () => fakePaseo,
    });
    runner.syncSchedules([
      {
        id: "sched-compact-test",
        name: "Test compact",
        enabled: true,
        kind: "agent-compact",
        intervalHours: 24,
        provider: "auto",
        model: "",
      },
    ]);
    const startedAt = Date.now();
    const rpcRes = await runner.triggerScheduleFromRpc("sched-compact-test", fakePaseo);
    const elapsedMs = Date.now() - startedAt;
    expect(rpcRes.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(480);
    expect(rpcRes.status?.running).toBe(true);

    // Wait for background run to finish and verify clean completion
    await new Promise((r) => setTimeout(r, 700));
    const finalStatus = runner.getStatuses().find((s) => s.id === "sched-compact-test");
    expect(finalStatus?.running).toBe(false);
    expect(finalStatus?.lastError).toBeNull();
    runner.stop();
  });

  it("excludes hostOnly memories from outbound host-sync and retracts when toggled to hostOnly", () => {
    const dirA = createTempHome("pmem-hostonly-a-");
    const dirB = createTempHome("pmem-hostonly-b-");
    const storeA = new MemoryStore({ homeDir: dirA, hostId: "host-a" });
    const storeB = new MemoryStore({ homeDir: dirB, hostId: "host-b" });

    storeA.update({
      createDetail: {
        title: "Host A local gh path",
        content: "gh is at ~/.local/bin/gh",
        category: "fact",
        keywords: ["gh"],
        scope: { type: "global" },
        hostOnly: true,
      },
    });
    storeA.update({
      createDetail: {
        title: "Shared style preference",
        content: "Use concise bullet points",
        category: "preference",
        keywords: ["style"],
        scope: { type: "global" },
      },
    });

    const out1 = storeA.buildHostSyncOutboundPayload(new Map());
    expect(out1.excludedSensitiveCount).toBe(0);
    expect(out1.payload.details).toHaveLength(1);
    expect(out1.payload.details[0]!.title).toBe("Shared style preference");

    storeB.applyHostSyncIncomingPayload({
      senderReplicaId: out1.payload.replicaId,
      sequence: 1,
      incoming: out1.payload,
      projectIdsByKey: new Map(),
      projectKeyById: new Map(),
      checkInboundReplay: false,
    });
    expect(storeB.getState().details.filter((d) => d.status === "active")).toHaveLength(1);

    // Toggle shared entry to hostOnly=true on host A -> retracts from host B on next sync
    const sharedIdA = storeA
      .getState()
      .details.find((d) => d.title === "Shared style preference")!.id;
    storeA.update({ editDetail: { id: sharedIdA, hostOnly: true } });

    const out2 = storeA.buildHostSyncOutboundPayload(new Map());
    expect(out2.payload.details).toHaveLength(0);
    expect(out2.payload.tombstones.length).toBeGreaterThanOrEqual(1);

    storeB.applyHostSyncIncomingPayload({
      senderReplicaId: out2.payload.replicaId,
      sequence: 2,
      incoming: out2.payload,
      projectIdsByKey: new Map(),
      projectKeyById: new Map(),
      checkInboundReplay: false,
    });
    expect(storeB.getState().details.filter((d) => d.status === "active")).toHaveLength(0);
  });

  it("shares appliesToHostId memories across hosts while blocking cross-host agent invalidation, deletion, overwrite, and compaction", async () => {
    const dirA = createTempHome("pmem-applies-a-");
    const dirB = createTempHome("pmem-applies-b-");
    const storeA = new MemoryStore({ homeDir: dirA, hostId: "devbox-linux" });
    const storeB = new MemoryStore({ homeDir: dirB, hostId: "macbook-pro" });
    const svcA = new MemoryService({ store: storeA });
    const svcB = new MemoryService({ store: storeB });

    // DevBox saves its gh path with appliesToHostId = "devbox-linux" (shared, NOT hostOnly)
    svcA.saveAgentMemory(
      { agentId: "agent-a", isSubagent: false },
      {
        title: "GitHub CLI path",
        content: "On Linux DevBox, gh is at ~/.local/bin/gh.",
        category: "fact",
        keywords: ["gh"],
        scope: { type: "global" },
        importance: 0.8,
        appliesToHostId: "devbox-linux",
      },
    );

    const outA = storeA.buildHostSyncOutboundPayload(new Map());
    expect(outA.payload.details).toHaveLength(1);
    expect(outA.payload.details[0]!.appliesToHostId).toBe("devbox-linux");

    storeB.applyHostSyncIncomingPayload({
      senderReplicaId: outA.payload.replicaId,
      sequence: 1,
      incoming: outA.payload,
      projectIdsByKey: new Map(),
      projectKeyById: new Map(),
      checkInboundReplay: false,
    });

    const syncedOnMac = storeB.getState().details.find((d) => d.appliesToHostId === "devbox-linux")!;
    expect(syncedOnMac).toBeTruthy();

    // Mac saves its OWN gh path with same title -> coexists cleanly without overwriting DevBox's record!
    const macGh = svcB.saveAgentMemory(
      { agentId: "agent-b", isSubagent: false },
      {
        title: "GitHub CLI path",
        content: "On MacBook, gh is at /opt/homebrew/bin/gh.",
        category: "fact",
        keywords: ["gh"],
        scope: { type: "global" },
        importance: 0.8,
        appliesToHostId: "macbook-pro",
      },
    );
    expect(macGh.id).not.toBe(syncedOnMac.id);
    expect(storeB.getState().details.filter((d) => d.status === "active")).toHaveLength(2);

    // Mac agent CANNOT mark DevBox's memory outdated/incorrect/unhelpful or forget it!
    for (const badFeedback of ["outdated", "incorrect", "unhelpful"] as const) {
      expect(() =>
        svcB.submitAgentFeedback({ agentId: "agent-b", isSubagent: false }, syncedOnMac.id, badFeedback),
      ).toThrow(/belongs to host "devbox-linux"/);
    }
    expect(() =>
      svcB.forgetAgentMemories({ agentId: "agent-b", isSubagent: false }, { ids: [syncedOnMac.id] }),
    ).toThrow(/bound to another host/);

    // Mac agent forget by query skips DevBox's memory and only deletes Mac's own memory
    const deleted = svcB.forgetAgentMemories(
      { agentId: "agent-b", isSubagent: false },
      { query: "GitHub CLI path" },
    );
    expect(deleted).toBe(1);
    expect(storeB.getCatalogEntry(syncedOnMac.id)?.status).toBe("active");

    // Mac compaction CANNOT retire DevBox's memory
    const compactRes = await svcB.applyScheduledCompaction({ type: "global" }, [], {
      retirements: [{ id: syncedOnMac.id, reason: "wrong host" }],
    });
    expect(compactRes.retiredCount).toBe(0);
    expect(storeB.getCatalogEntry(syncedOnMac.id)?.status).toBe("active");
  });
});
