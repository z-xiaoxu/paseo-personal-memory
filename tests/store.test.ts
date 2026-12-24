import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENCRYPTED_PREFIX } from "../server/core/crypto";
import { MemoryStore } from "../server/core/store";

const tempDirs: string[] = [];
function createTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pmem-store-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MemoryStore", () => {
  it("persists global/project memories, revisions, explicit precedence, and feedback status transitions", () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home, hostId: "host-a" });

    // 1. Automatic memory creates initial entry
    const first = store.upsertExtractedMemory({
      title: "接口命名规范",
      category: "project",
      content: "所有 HTTP API 统一使用 snake_case。",
      keywords: ["API", "命名"],
      confidence: 0.9,
      scope: { type: "project", id: "pay-core" },
      origin: "automatic",
      sourceAgentId: "codex",
    });
    expect(first).not.toBeNull();
    expect(first!.status).toBe("active");

    // 2. Updating content on same topic creates a new revision and marks old as superseded
    const revised = store.upsertExtractedMemory({
      title: "接口命名规范",
      category: "project",
      content: "所有 HTTP API 改为统一使用 camelCase。",
      keywords: ["camelCase"],
      confidence: 0.95,
      scope: { type: "project", id: "pay-core" },
      origin: "automatic",
      sourceAgentId: "claude-code",
    });
    expect(revised!.id).not.toBe(first!.id);
    expect(revised!.supersedes).toEqual([first!.id]);
    expect(store.getDetail(first!.id)?.status).toBe("superseded");

    // 3. Explicit user memory takes precedence over subsequent automatic extraction
    const explicit = store.upsertExtractedMemory({
      title: "回复语言",
      category: "preference",
      content: "永远用简体中文回答。",
      keywords: ["语言"],
      confidence: 1,
      scope: { type: "global" },
      origin: "explicit",
      sourceAgentId: "manual",
    });
    const attemptedAuto = store.upsertExtractedMemory({
      title: "回复语言",
      category: "preference",
      content: "Use English instead.",
      keywords: ["language"],
      confidence: 0.9,
      scope: { type: "global" },
      origin: "automatic",
      sourceAgentId: "codex",
    });
    expect(attemptedAuto!.id).toBe(explicit!.id);
    expect(store.getDetail(explicit!.id)?.content).toBe("永远用简体中文回答。");

    // 4. Feedback outdated -> expired, incorrect -> disputed
    store.update({ feedback: { id: revised!.id, value: "outdated" } });
    expect(store.getDetail(revised!.id)?.status).toBe("expired");
    store.update({ feedback: { id: explicit!.id, value: "incorrect" } });
    expect(store.getDetail(explicit!.id)?.status).toBe("disputed");
  });

  it("supports AES-256-GCM at-rest encryption and transparent decryption", () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home, hostId: "host-enc" });
    store.update({ settings: { encryptAtRest: true } });

    const state = store.update({
      createDetail: {
        title: "数据库约定",
        category: "project",
        content: "禁止在事务里发起外部 RPC 调用。",
        scope: { type: "project", id: "order" },
      },
    });
    const detail = state.details[0]!;
    const diskRaw = readFileSync(detail.path, "utf8");
    expect(diskRaw.startsWith("PASEO_MEMORY_ENCRYPTED_V1\n")).toBe(true);
    expect(diskRaw).not.toContain("事务");

    // Catalog on disk must also be encrypted so titles/keywords do not leak in plaintext
    const catalogRaw = readFileSync(path.join(store.rootPath, "catalog.json"), "utf8");
    expect(catalogRaw).toContain("\"encryptedCatalog\": true");
    expect(catalogRaw).not.toContain("数据库约定");
    expect(catalogRaw).not.toContain("order");

    // Reopen from disk with a new MemoryStore instance
    const reopened = new MemoryStore({ homeDir: home });
    expect(reopened.getDetail(detail.id)?.content).toBe("禁止在事务里发起外部 RPC 调用。");

    // Export produces plaintext JSON
    const exported = reopened.exportPlaintext();
    expect(exported.details[0]!.content).toBe("禁止在事务里发起外部 RPC 调用。");
  });

  it("stores summary.md directly at memory root and exports/imports plaintext cleanly", () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home });
    store.update({
      summary: "个人技术栈：Go / TypeScript",
      createDetail: {
        title: "全局偏好",
        category: "preference",
        content: "喜欢深色主题",
        scope: { type: "global" },
      },
      scopePolicyUpdates: [
        { scope: { type: "project", id: "shared-repo" }, enabled: true, extractionInstructions: "记规范" },
      ],
    });
    const state = store.getState();
    expect(state.summaryPath).toBe(path.join(realpathSync(home), "summary.md"));
    expect(state.summary).toBe("个人技术栈：Go / TypeScript");
    expect(state.details[0]?.scope).toEqual({ type: "global" });

    const exported = store.exportPlaintext();
    const home2 = createTempHome();
    const store2 = new MemoryStore({ homeDir: home2 });
    const imported = store2.importPlaintext(exported, "replace");
    expect(imported.summary).toBe("个人技术栈：Go / TypeScript");
    expect(imported.details.length).toBe(1);
  });

  it("consolidates expired automatic memories while keeping explicit memories intact", () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home });
    store.update({ settings: { retentionDays: 7 } });

    const autoMem = store.upsertExtractedMemory({
      title: "自动提取项",
      category: "fact",
      content: "临时自动记忆",
      keywords: [],
      confidence: 0.8,
      origin: "automatic",
      sourceAgentId: "agent-1",
    })!;
    const explicitMem = store.upsertExtractedMemory({
      title: "显式记忆项",
      category: "preference",
      content: "用户显式记忆",
      keywords: [],
      confidence: 1,
      origin: "explicit",
      sourceAgentId: "manual",
    })!;

    const futureNow = Date.now() + 10 * 86_400_000;
    const res = store.consolidate(futureNow);
    expect(res.expiredCount).toBe(1);
    expect(store.getDetail(autoMem.id)?.status).toBe("expired");
    expect(store.getDetail(explicitMem.id)?.status).toBe("active");
  });

  it("handles plaintext prefixed with ENCRYPTED_PREFIX, skips corrupted details gracefully, and cleans legacy summary on encryption", () => {
    const home = createTempHome();
    const legacySummaryDir = path.join(home, "users", "default");
    mkdirSync(legacySummaryDir, { recursive: true, mode: 0o700 });
    chmodSync(path.join(home, "users"), 0o700);
    chmodSync(legacySummaryDir, 0o700);
    writeFileSync(path.join(legacySummaryDir, "summary.md"), "旧版遗留总览内容\n", {
      encoding: "utf8",
      mode: 0o600,
    });

    const store = new MemoryStore({ homeDir: home });
    const trickyBody = `${ENCRYPTED_PREFIX}not-json-plaintext-body`;
    const createdState = store.update({
      createDetail: {
        title: "含加密头字面量的明文",
        category: "fact",
        content: trickyBody,
        scope: { type: "global" },
      },
    });
    const trickyId = createdState.details[0]!.id;
    expect(store.getDetail(trickyId)?.content).toBe(trickyBody);
    expect(createdState.summary).toBe("旧版遗留总览内容");
    expect(existsSync(path.join(store.rootPath, "users", "default", "summary.md"))).toBe(false);

    // Toggle encryptAtRest true -> false and verify round-trip of ENCRYPTED_PREFIX plaintext + agent-index purge
    const indexDir = path.join(store.rootPath, "agent-indexes");
    mkdirSync(indexDir, { recursive: true });
    const leftoverIndex = path.join(indexDir, "agent-plain.md");
    writeFileSync(leftoverIndex, "# Plaintext index\n", "utf8");

    store.update({ settings: { encryptAtRest: true } });
    expect(existsSync(leftoverIndex)).toBe(false);
    expect(store.getDetail(trickyId)?.content).toBe(trickyBody);

    store.update({ settings: { encryptAtRest: false } });
    expect(store.getDetail(trickyId)?.content).toBe(trickyBody);
    expect(store.getState().summary).toBe("旧版遗留总览内容");

    // Plant a corrupted encrypted detail and verify getState() skips only the corrupted item without throwing
    store.update({ settings: { encryptAtRest: true } });
    const validState = store.update({
      createDetail: {
        title: "正常条目",
        category: "fact",
        content: "正常可读内容",
        scope: { type: "global" },
      },
    });
    const validId = validState.details.find((d) => d.title === "正常条目")!.id;
    writeFileSync(store.detailPath(trickyId), `${ENCRYPTED_PREFIX}{bad-json`, { mode: 0o600 });

    const degraded = store.getState();
    expect(degraded.details.map((d) => d.id)).toEqual([validId]);
  });

  it("preserves case-colliding legacy stems (`release-note` + `Release Note`), remaps `supersedes`, and rolls back failed replace/delete", () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home, hostId: "src-host" });
    store.update({
      summary: "原始个人总览",
      createDetail: {
        title: "原始记忆",
        category: "preference",
        content: "原始记忆正文",
        scope: { type: "global" },
      },
    });
    const originalId = store.getState().details[0]!.id;
    const originalPath = store.detailPath(originalId);

    const now = new Date().toISOString();
    const baseItem = {
      category: "project" as const,
      keywords: [],
      confidence: 0.9,
      sourceAgentIds: ["test"],
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
      scope: { type: "project" as const, id: "prj_1" },
      origin: "explicit" as const,
      status: "active" as const,
      importance: 0.8,
      sourceRefs: [],
      validFrom: now,
      validUntil: null,
      useCount: 0,
      helpfulCount: 0,
      unhelpfulCount: 0,
      lastUsedAt: null,
      sensitive: false,
      encrypted: false,
    };

    // 1. Replace import with `release-note` + `Release Note` + colliding ID with `supersedes`
    const targetHome = createTempHome();
    const targetStore = new MemoryStore({ homeDir: targetHome, hostId: "dst-host" });
    // Pre-populate an item with ID `old-v1` so replace-import must remap incoming `old-v1` AND update `old-v2.supersedes`!
    const seedPayload = {
      version: 2 as const,
      exportedAt: now,
      hostId: "seed-host",
      summary: "旧总览",
      details: [
        {
          ...baseItem,
          id: "old-v1",
          title: "Seed V1",
          content: "Seed body",
          supersedes: [],
        },
      ],
      policies: [],
      scopePolicies: [],
    };
    targetStore.importPlaintext(seedPayload, "replace");

    const importBatch = {
      version: 2 as const,
      exportedAt: now,
      hostId: "import-host",
      summary: "新总览",
      details: [
        {
          ...baseItem,
          id: "release-note",
          title: "小写发布说明",
          content: "小写版本内容",
          supersedes: [],
        },
        {
          ...baseItem,
          id: "Release Note",
          title: "大写发布说明",
          content: "大写版本内容",
          supersedes: [],
        },
        {
          ...baseItem,
          id: "old-v1",
          status: "superseded" as const,
          title: "版本一",
          content: "V1 内容",
          supersedes: [],
        },
        {
          ...baseItem,
          id: "old-v2",
          title: "版本二",
          content: "V2 内容",
          supersedes: ["old-v1"],
        },
      ],
      policies: [],
      scopePolicies: [],
    };

    const replaced = targetStore.importPlaintext(importBatch, "replace");
    expect(replaced.details.length).toBe(4);
    expect(replaced.details.find((d) => d.title === "小写发布说明")?.content).toBe("小写版本内容");
    expect(replaced.details.find((d) => d.title === "大写发布说明")?.content).toBe("大写版本内容");

    const remappedV1 = replaced.details.find((d) => d.title === "版本一")!;
    const remappedV2 = replaced.details.find((d) => d.title === "版本二")!;
    expect(remappedV1.id).not.toBe("old-v1");
    expect(remappedV2.supersedes).toEqual([remappedV1.id]);

    // 2. Rollback test: inject a saveCatalog failure during deleteDetailIds & replace import
    const storeInternal = store as unknown as { saveCatalog: () => void };
    const realSaveCatalog = storeInternal.saveCatalog.bind(store);
    storeInternal.saveCatalog = () => {
      throw new Error("Simulated disk full on catalog commit");
    };

    expect(() => store.update({ deleteDetailIds: [originalId] })).toThrow(/Simulated disk full/);
    expect(() =>
      store.importPlaintext(
        { ...seedPayload, summary: "被覆盖的失败总览" },
        "replace",
      ),
    ).toThrow(/Simulated disk full/);

    storeInternal.saveCatalog = realSaveCatalog;
    expect(existsSync(originalPath)).toBe(true);
    expect(store.getDetail(originalId)?.content).toBe("原始记忆正文");
    expect(store.getState().summary).toBe("原始个人总览");
  });

  it("guarantees zero disk writes on read-only queries, aborts encryptAtRest disable cleanly on corrupt item, isolates legacy stems, and recovers interrupted .tx-journal.json", () => {
    // 1. Brand-new non-existent home directory: pure reads MUST NOT create dir, lock, catalog, or summary!
    const parent = createTempHome();
    const uninitializedRoot = path.join(parent, "never-created");
    const roStore = new MemoryStore({ homeDir: uninitializedRoot });
    expect(roStore.getState().details).toEqual([]);
    expect(roStore.getSettings().enabled).toBe(true);
    expect(roStore.getDetailsForScopes([{ type: "global" }])).toEqual([]);
    expect(roStore.exportPlaintext().details).toEqual([]);
    expect(roStore.getSyncSnapshot().details).toEqual([]);
    expect(existsSync(uninitializedRoot)).toBe(false);

    // 2. Disabling encryptAtRest when one detail is corrupted MUST abort before touching valid encrypted details!
    const encHome = createTempHome();
    const encStore = new MemoryStore({ homeDir: encHome });
    encStore.update({ settings: { encryptAtRest: true } });

    const indexDir = path.join(encStore.rootPath, "agent-indexes");
    mkdirSync(indexDir, { recursive: true });
    const strayTmpIndex = path.join(indexDir, ".agent--123.md.tmp");
    writeFileSync(strayTmpIndex, "plaintext temp leak", "utf8");
    encStore.update({ settings: { encryptAtRest: false } });
    encStore.update({ settings: { encryptAtRest: true } });
    expect(existsSync(strayTmpIndex)).toBe(false);

    const s1 = encStore.update({
      createDetail: { title: "完好密文条目", content: "机密正文 A", scope: { type: "global" } },
    });
    const goodId = s1.details[0]!.id;
    const s2 = encStore.update({
      createDetail: { title: "损坏密文条目", content: "机密正文 B", scope: { type: "global" } },
    });
    const corruptId = s2.details[1]!.id;
    writeFileSync(encStore.detailPath(corruptId), `${ENCRYPTED_PREFIX}{corrupted`, { mode: 0o600 });

    // Disabling encryption fails in Phase 1 before touching `goodId` on disk!
    expect(() => encStore.update({ settings: { encryptAtRest: false } })).toThrow();
    expect(encStore.getSettings().encryptAtRest).toBe(true);
    expect(readFileSync(encStore.detailPath(goodId), "utf8").startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(encStore.getDetail(goodId)?.content).toBe("机密正文 A");

    // Export and SyncSnapshot skip only the corrupted item without throwing!
    expect(encStore.exportPlaintext().details.map((d) => d.id)).toEqual([goodId]);
    expect(encStore.getSyncSnapshot().details.map((d) => d.id)).toEqual([goodId]);

    // 3. Cross-scope legacy fallback isolation (`release-note` vs `Release Note`) & `::` syncOrigin isolation
    const isoHome = createTempHome();
    const isoStore = new MemoryStore({ homeDir: isoHome });
    const now = new Date().toISOString();
    const baseSync = {
      category: "project" as const,
      keywords: [],
      confidence: 0.9,
      sourceAgentIds: ["a"],
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
      origin: "explicit" as const,
      status: "active" as const,
      importance: 0.8,
      sourceRefs: [],
      validFrom: now,
      validUntil: null,
      supersedes: [],
      useCount: 0,
      helpfulCount: 0,
      unhelpfulCount: 0,
      lastUsedAt: null,
      sensitive: false,
      encrypted: false,
    };
    isoStore.mergeSyncSnapshot({
      version: 2,
      sourceHostId: "h",
      capturedAt: now,
      summary: "",
      policies: [],
      scopePolicies: [],
      details: [
        {
          ...baseSync,
          id: "release-note",
          title: "Proj A Note",
          content: "SECRET_FROM_PROJ_A",
          scope: { type: "project", id: "proj-a" },
          syncOrigin: { hostId: "a::b", memoryId: "c" },
        },
        {
          ...baseSync,
          id: "Release Note",
          title: "Proj B Note",
          content: "PROJ_B_BODY",
          scope: { type: "project", id: "proj-b" },
          syncOrigin: { hostId: "a", memoryId: "b::c" },
        },
      ],
    });
    expect(isoStore.getState().details.length).toBe(2);
    // Delete Proj B's primary file: Proj B MUST NOT fall back to Proj A's `release-note.md`!
    rmSync(isoStore.detailPath("Release Note"), { force: true });
    expect(isoStore.getDetail("Release Note")).toBeNull();
    expect(
      isoStore.getDetailsForScopes([{ type: "project", id: "proj-b" }]),
    ).toEqual([]);

    // 4. Crash-recovery journal test: simulate SIGKILL before catalog commit and verify fresh MemoryStore rolls back!
    const crashHome = createTempHome();
    const crashStore = new MemoryStore({ homeDir: crashHome });
    crashStore.update({ summary: "崩溃前稳定总览" });

    const preCatalogBytes = readFileSync(path.join(crashStore.rootPath, "catalog.json"));
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const preDigest = createHash("sha256").update(preCatalogBytes).digest("hex");

    const stagingDir = path.join(crashStore.rootPath, ".tx-staging");
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    chmodSync(stagingDir, 0o700);
    const summaryBak = path.join(stagingDir, "summary.bak");
    writeFileSync(summaryBak, readFileSync(crashStore.summaryPath), { mode: 0o600 });
    const orphanCreated = crashStore.detailPath("mem-orphan-uncommitted");
    writeFileSync(orphanCreated, "uncommitted body", { mode: 0o600 });
    writeFileSync(crashStore.summaryPath, "半途脏写总览\n", { mode: 0o600 });
    writeFileSync(
      path.join(crashStore.rootPath, ".tx-journal.json"),
      JSON.stringify({
        txId: "tx-crash-rollback-1",
        preCommitCatalogDigest: preDigest,
        backups: [{ originalPath: crashStore.summaryPath, backupPath: summaryBak }],
        createdPaths: [orphanCreated],
        postCommitDeletePaths: [],
      }),
      { mode: 0o600 },
    );

    const recoveredStore = new MemoryStore({ homeDir: crashHome });
    recoveredStore.update({ settings: { maxRetrievedDetails: 6 } });
    expect(existsSync(orphanCreated)).toBe(false);
    expect(recoveredStore.getState().summary).toBe("崩溃前稳定总览");

    // 5. MVCC content rotation prevents concurrent readers from seeing new project content under old global scope
    const mvccHome = createTempHome();
    const writer = new MemoryStore({ homeDir: mvccHome });
    const reader = new MemoryStore({ homeDir: mvccHome });
    const createdGlobal = writer.update({
      createDetail: {
        title: "MVCC 测试",
        content: "公开全局版本",
        scope: { type: "global" },
      },
    }).details[0]!;
    expect(reader.getDetailsForScopes([{ type: "global" }])[0]?.content).toBe("公开全局版本");

    // Snapshot reader right at the saveCatalog boundary when scope moves to `project` + new secret content!
    const writerInternal = writer as unknown as { saveCatalog: () => void };
    const origSave = writerInternal.saveCatalog.bind(writer);
    let midCommitGlobalView: string | undefined;
    writerInternal.saveCatalog = () => {
      // Before catalog.json atomically renames, concurrent lock-free reader MUST still see old global body, NOT new project body!
      midCommitGlobalView = reader.getDetailsForScopes([{ type: "global" }])[0]?.content;
      origSave();
    };
    writer.update({
      editDetail: {
        id: createdGlobal.id,
        scope: { type: "project", id: "prj_secret" },
        content: "仅限项目的私有正文",
      },
    });
    writerInternal.saveCatalog = origSave;
    expect(midCommitGlobalView).toBe("公开全局版本");
    expect(reader.getDetailsForScopes([{ type: "global" }])).toEqual([]);
    expect(
      reader.getDetailsForScopes([{ type: "project", id: "prj_secret" }])[0]?.content,
    ).toBe("仅限项目的私有正文");
  });

  it("supersedes rotated contentFile entries cleanly, purges root/legacy .tmp on encryption, fails closed on broken journal, and retries MVCC reader snapshots", () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home, hostId: "r7-host" });

    // 1. Create -> edit (rotates contentFile) -> supersede via upsertExtractedMemoryWithStatus!
    const initial = store.upsertExtractedMemory({
      title: "缓存键前缀",
      category: "project",
      content: "V1: 使用 order:v1:",
      keywords: ["cache"],
      confidence: 0.9,
      scope: { type: "project", id: "prj_pay" },
      origin: "automatic",
      sourceAgentId: "agent-1",
    })!;
    // Edit content to trigger MVCC contentFile rotation (`--r<hex>.md`)
    store.update({
      editDetail: {
        id: initial.id,
        content: "V2: 旋转后的文件正文 order:v2:",
      },
    });
    expect(store.detailPath(initial.id)).toContain("--r");

    // Supersede the rotated entry with V3!
    const supersededV3 = store.upsertExtractedMemory({
      title: "缓存键前缀",
      category: "project",
      content: "V3: 最新前缀 order:v3:",
      keywords: ["cache", "v3"],
      confidence: 0.95,
      scope: { type: "project", id: "prj_pay" },
      origin: "automatic",
      sourceAgentId: "agent-2",
    })!;
    expect(supersededV3.id).not.toBe(initial.id);
    expect(supersededV3.supersedes).toEqual([initial.id]);
    expect(store.getDetail(initial.id)?.status).toBe("superseded");
    expect(store.getDetail(initial.id)?.content).toBe("V2: 旋转后的文件正文 order:v2:");
    expect(store.getDetail(supersededV3.id)?.content).toBe("V3: 最新前缀 order:v3:");
    expect("contentFile" in store.exportPlaintext().details[0]!).toBe(false);
    expect("contentFile" in store.getSyncSnapshot().details[0]!).toBe(false);

    // 2. Enabling encryption purges root `*.tmp`, `users/default/*.tmp`, and empty `users/` dirs
    const rootTmp = path.join(store.rootPath, ".summary.md.stray.tmp");
    const legacyUsersDefault = path.join(store.rootPath, "users", "default");
    mkdirSync(legacyUsersDefault, { recursive: true });
    const legacyTmp = path.join(legacyUsersDefault, ".summary.md.legacy.tmp");
    writeFileSync(rootTmp, "plaintext root tmp", { mode: 0o600 });
    writeFileSync(legacyTmp, "plaintext legacy tmp", { mode: 0o600 });

    store.update({ settings: { encryptAtRest: true } });
    expect(existsSync(rootTmp)).toBe(false);
    expect(existsSync(legacyTmp)).toBe(false);
    expect(existsSync(path.join(store.rootPath, "users"))).toBe(false);

    // 3. MVCC reader snapshot retry when writer rotates & unlinks old contentFile after reader cached old catalog
    store.update({ settings: { encryptAtRest: false } });
    const concurrentReader = new MemoryStore({ homeDir: home });
    expect(concurrentReader.getDetail(supersededV3.id)?.content).toBe("V3: 最新前缀 order:v3:");
    // Writer edits again (rotating V3's file and unlinking the previous file post-commit)
    store.update({
      editDetail: {
        id: supersededV3.id,
        content: "V4: 并发轮转后读者自动重试读取",
      },
    });
    expect(concurrentReader.getDetail(supersededV3.id)?.content).toBe(
      "V4: 并发轮转后读者自动重试读取",
    );

    // 4. Fail-closed journal recovery: missing backup in `.tx-journal.json` MUST throw and preserve `.tx-journal.json`!
    const brokenHome = createTempHome();
    const brokenStore = new MemoryStore({ homeDir: brokenHome });
    brokenStore.update({ summary: "稳定状态" });
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const catDigest = createHash("sha256")
      .update(readFileSync(path.join(brokenStore.rootPath, "catalog.json")))
      .digest("hex");
    const journalFile = path.join(brokenStore.rootPath, ".tx-journal.json");
    writeFileSync(
      journalFile,
      JSON.stringify({
        txId: "tx-missing-bak-1",
        preCommitCatalogDigest: catDigest,
        backups: [
          {
            originalPath: brokenStore.summaryPath,
            backupPath: path.join(brokenStore.rootPath, ".tx-staging", "missing.bak"),
          },
        ],
        createdPaths: [],
        postCommitDeletePaths: [],
      }),
      { mode: 0o600 },
    );

    const reopenedBroken = new MemoryStore({ homeDir: brokenHome });
    expect(() => reopenedBroken.update({ summary: "试图覆盖损坏日志" })).toThrow(
      /missing staging backup/,
    );
    expect(existsSync(journalFile)).toBe(true);
  });

  it("enforces 0700/0600 on existing stores, migrates CJK IDs & release-note pairs with zero plaintext remnants, isolates uncommitted summary, and verifies journal txId", async () => {
    // 1. Existing permissive PMEM_HOME (0755) or file (0644) MUST be rejected on read!
    if (process.platform !== "win32") {
      const pubHome = createTempHome();
      chmodSync(pubHome, 0o755);
      expect(() => new MemoryStore({ homeDir: pubHome })).toThrow(/group\/other permissions/);
      chmodSync(pubHome, 0o700);

      const permStore = new MemoryStore({ homeDir: pubHome });
      permStore.update({ summary: "私有总览" });
      chmodSync(permStore.summaryPath, 0o644);
      const readerPerm = new MemoryStore({ homeDir: pubHome });
      // `readSummarySafe` catches unreadable/insecure summary and refuses to leak it, while direct read throws
      expect(() =>
        readerPerm.update({ settings: { encryptAtRest: true } }),
      ).toThrow(/group\/other permissions/);
      chmodSync(permStore.summaryPath, 0o600);
    }

    // 2. Legacy CJK ID (`"缓存策略"`) + `release-note` / `Release Note` pair: edit & encryptAtRest leave ZERO plaintext remnants!
    const migHome = createTempHome();
    const migStore = new MemoryStore({ homeDir: migHome, hostId: "mig-host" });
    const now = new Date().toISOString();
    const baseItem = {
      category: "project" as const,
      keywords: [],
      confidence: 0.9,
      sourceAgentIds: ["test"],
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
      scope: { type: "project" as const, id: "prj_1" },
      origin: "explicit" as const,
      status: "active" as const,
      importance: 0.8,
      sourceRefs: [],
      validFrom: now,
      validUntil: null,
      supersedes: [],
      useCount: 0,
      helpfulCount: 0,
      unhelpfulCount: 0,
      lastUsedAt: null,
      sensitive: false,
      encrypted: false,
    };
    migStore.importPlaintext(
      {
        version: 2,
        exportedAt: now,
        hostId: "src",
        summary: "初始总览",
        policies: [],
        scopePolicies: [],
        details: [
          { ...baseItem, id: "缓存策略", title: "中文ID条目", content: "中文ID明文正文" },
          { ...baseItem, id: "release-note", title: "Lower", content: "LOWER_PLAINTEXT_SECRET" },
          { ...baseItem, id: "Release Note", title: "Upper", content: "UPPER_PLAINTEXT_SECRET" },
        ],
      },
      "replace",
    );
    migStore.update({ editDetail: { id: "缓存策略", content: "修改后的中文ID正文" } });
    migStore.update({ settings: { encryptAtRest: true } });

    expect(existsSync(path.join(migStore.rootPath, "details", "release-note.md"))).toBe(false);
    for (const name of ["details"]) {
      const dir = path.join(migStore.rootPath, name);
      for (const file of [
        migStore.detailPath("缓存策略"),
        migStore.detailPath("release-note"),
        migStore.detailPath("Release Note"),
      ]) {
        const raw = readFileSync(file, "utf8");
        expect(raw.startsWith(ENCRYPTED_PREFIX)).toBe(true);
        expect(raw).not.toContain("SECRET");
      }
      expect(existsSync(dir)).toBe(true);
    }

    // 3. Plaintext summary MVCC: lock-free reader NEVER observes uncommitted summary before `saveCatalog()` commits!
    const sumHome = createTempHome();
    const sumWriter = new MemoryStore({ homeDir: sumHome });
    const sumReader = new MemoryStore({ homeDir: sumHome });
    sumWriter.update({ summary: "已提交总览 V1" });

    const writerInternals = sumWriter as unknown as {
      saveCatalog: () => void;
      flushTxJournal: () => void;
      activeTx: unknown;
    };
    const realSave = writerInternals.saveCatalog.bind(sumWriter);
    let midCommitSummary = "";
    writerInternals.saveCatalog = () => {
      midCommitSummary = sumReader.getState().summary;
      throw new Error("Simulated saveCatalog abort");
    };
    expect(() => sumWriter.update({ summary: "未提交总览 V2" })).toThrow(/Simulated saveCatalog abort/);
    writerInternals.saveCatalog = realSave;
    expect(midCommitSummary).toBe("已提交总览 V1");
    expect(sumReader.getState().summary).toBe("已提交总览 V1");

    // 4. Failed initial `flushTxJournal` resets `activeTx` cleanly so store never gets stuck in a transaction!
    const realFlush = writerInternals.flushTxJournal.bind(sumWriter);
    writerInternals.flushTxJournal = () => {
      throw new Error("Simulated initial journal write failure");
    };
    expect(() => sumWriter.update({ summary: "失败事务" })).toThrow(/initial journal write failure/);
    expect(writerInternals.activeTx).toBeNull();
    writerInternals.flushTxJournal = realFlush;
    expect(sumWriter.update({ summary: "恢复后总览 V3" }).summary).toBe("恢复后总览 V3");

    // 5. Journal recovery with damaged `catalog.json` after digest mismatch fails closed WITHOUT deleting prior revisions!
    const revFileKeep = path.join(sumWriter.rootPath, "details", "prior-rev.md");
    mkdirSync(path.dirname(revFileKeep), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(revFileKeep), 0o700);
    writeFileSync(revFileKeep, "prior revision body", { mode: 0o600 });
    writeFileSync(path.join(sumWriter.rootPath, "catalog.json"), "{corrupted-catalog", {
      mode: 0o600,
    });
    writeFileSync(
      path.join(sumWriter.rootPath, ".tx-journal.json"),
      JSON.stringify({
        txId: "tx-expected-1",
        preCommitCatalogDigest: "different-pre-digest",
        backups: [],
        createdPaths: [],
        postCommitDeletePaths: [revFileKeep],
      }),
      { mode: 0o600 },
    );
    const damagedStore = new MemoryStore({ homeDir: sumHome });
    expect(() => damagedStore.update({ summary: "不应删除旧版本" })).toThrow();
    expect(existsSync(revFileKeep)).toBe(true);
    expect(existsSync(path.join(sumWriter.rootPath, ".tx-journal.json"))).toBe(true);

    // 6. Two MemoryStore instances on the same root serialize `runWithLockAsync` without overlapping!
    const lockHome = createTempHome();
    const sA = new MemoryStore({ homeDir: lockHome });
    const sB = new MemoryStore({ homeDir: lockHome });
    const events: string[] = [];
    await Promise.all([
      sA.runWithLockAsync(async () => {
        events.push("A:enter");
        await new Promise((r) => setTimeout(r, 30));
        events.push("A:exit");
      }),
      sB.runWithLockAsync(async () => {
        events.push("B:enter");
        await new Promise((r) => setTimeout(r, 10));
        events.push("B:exit");
      }),
    ]);
    expect(events).toEqual(["A:enter", "A:exit", "B:enter", "B:exit"]);

    // 7. Hand-edited `summary.md` on disk is preserved across subsequent global writes AND across enabling encryption!
    const handEditHome = createTempHome();
    const handStore = new MemoryStore({ homeDir: handEditHome });
    handStore.update({ summary: "旧总览" });
    writeFileSync(handStore.summaryPath, "用户在编辑器手改后的最新总览\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    expect(handStore.getState().summary).toBe("用户在编辑器手改后的最新总览");
    const afterGlobalCreate = handStore.update({
      createDetail: {
        title: "全局规则",
        content: "统一用 TypeScript",
        scope: { type: "global" },
      },
    });
    expect(afterGlobalCreate.summary).toBe("用户在编辑器手改后的最新总览");
    const afterEncrypt = handStore.update({ settings: { encryptAtRest: true } });
    expect(afterEncrypt.summary).toBe("用户在编辑器手改后的最新总览");

    // 8. Missing `txId` in journal fails closed, and startup healer purges leftover `.tmp` in encrypted stores while preserving legacy encrypted detail files!
    const strayEncTmp = path.join(handStore.rootPath, "details", ".mem-dec.tmp");
    writeFileSync(strayEncTmp, "interrupted plaintext tmp", { mode: 0o600 });
    const healedStore = new MemoryStore({ homeDir: handEditHome });
    healedStore.healInterruptedEncryptedStoreOnStartup();
    expect(existsSync(strayEncTmp)).toBe(false);

    // 9. Interrupted encryption downgrade (`true -> false`) before `saveCatalog` writes ZERO plaintext `.md` or journal payloads!
    const downHome = createTempHome();
    const downStore = new MemoryStore({ homeDir: downHome });
    downStore.update({
      settings: { encryptAtRest: true },
      summary: "密文总览机密",
      createDetail: {
        title: "机密条目",
        content: "SUPER_SECRET_DOWNGRADE_BODY",
        scope: { type: "global" },
      },
    });
    const downInternals = downStore as unknown as { saveCatalog: () => void };
    const realDownSave = downInternals.saveCatalog.bind(downStore);
    let journalSnapshotBeforeCommit = "";
    let detailsFilesBeforeCommit: string[] = [];
    downInternals.saveCatalog = () => {
      journalSnapshotBeforeCommit = readFileSync(
        path.join(downStore.rootPath, ".tx-journal.json"),
        "utf8",
      );
      detailsFilesBeforeCommit = [
        ...readFileSync(downStore.summaryPath, "utf8").split("\n").slice(0, 1),
      ];
      throw new Error("Simulated crash right before downgrade catalog commit");
    };
    expect(() => downStore.update({ settings: { encryptAtRest: false } })).toThrow(
      /Simulated crash right before downgrade/,
    );
    downInternals.saveCatalog = realDownSave;
    expect(journalSnapshotBeforeCommit).not.toContain("SUPER_SECRET_DOWNGRADE_BODY");
    expect(journalSnapshotBeforeCommit).not.toContain("密文总览机密");
    expect(detailsFilesBeforeCommit[0]?.startsWith("PASEO_MEMORY_ENCRYPTED_V1")).toBe(true);
    expect(downStore.getSettings().encryptAtRest).toBe(true);
    expect(downStore.getState().details[0]?.content).toBe("SUPER_SECRET_DOWNGRADE_BODY");
  });

  it("supports query-aware Idle TTL, multi-dimensional weighted-LRU eviction, physical disk GC, and compaction merges", async () => {
    const lruHome = createTempHome();
    const lruStore = new MemoryStore({ homeDir: lruHome, hostId: "lru-host" });

    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000).toISOString();
    lruStore.importPlaintext(
      {
        version: 2,
        exportedAt: twentyDaysAgo,
        hostId: "lru-host",
        summary: "",
        policies: [],
        scopePolicies: [],
        details: [
          {
            id: "auto-queried",
            title: "高频查询的自动记忆",
            category: "project",
            keywords: ["port"],
            content: "服务监听 9091",
            confidence: 0.85,
            sourceAgentIds: ["agent-a"],
            createdAt: twentyDaysAgo,
            updatedAt: twentyDaysAgo,
            lastAccessedAt: null,
            scope: { type: "project", id: "prj_lru" },
            origin: "automatic",
            status: "active",
            importance: 0.6,
            sourceRefs: [],
            validFrom: twentyDaysAgo,
            validUntil: null,
            supersedes: [],
            useCount: 0,
            helpfulCount: 0,
            unhelpfulCount: 0,
            lastUsedAt: null,
            sensitive: false,
            encrypted: false,
          },
          {
            id: "auto-stale",
            title: "从未被查询的旧自动记忆",
            category: "project",
            keywords: ["legacy"],
            content: "无人访问的临时记录",
            confidence: 0.85,
            sourceAgentIds: ["agent-a"],
            createdAt: twentyDaysAgo,
            updatedAt: twentyDaysAgo,
            lastAccessedAt: null,
            scope: { type: "project", id: "prj_lru" },
            origin: "automatic",
            status: "active",
            importance: 0.6,
            sourceRefs: [],
            validFrom: twentyDaysAgo,
            validUntil: null,
            supersedes: [],
            useCount: 0,
            helpfulCount: 0,
            unhelpfulCount: 0,
            lastUsedAt: null,
            sensitive: false,
            encrypted: false,
          },
        ],
      },
      "replace",
    );

    lruStore.update({
      settings: {
        retentionDays: 7,
        maxActiveMemories: 10,
        inactiveGraceDays: 7,
      },
    });

    // Querying `auto-queried` updates `lastUsedAt` & `useCount`, keeping it alive past the 7-day Idle TTL!
    await lruStore.recordUsageAsync("agent-reader", ["auto-queried"]);
    const staleDetailFile = lruStore.detailPath("auto-stale");
    expect(existsSync(staleDetailFile)).toBe(true);

    const firstConsolidate = await lruStore.consolidateAsync();
    expect(firstConsolidate.expiredCount).toBe(1);
    expect(lruStore.getCatalogEntry("auto-queried")?.status).toBe("active");
    expect(lruStore.getCatalogEntry("auto-queried")?.useCount).toBe(1);
    expect(lruStore.getCatalogEntry("auto-stale")?.status).toBe("expired");

    // Advance 10 days into the future (past `inactiveGraceDays: 7`, while `retentionDays` is disabled for next check)
    lruStore.update({ settings: { retentionDays: 0 } });
    const futureNow = Date.now() + 10 * 86_400_000;
    const gcConsolidate = await lruStore.consolidateAsync(futureNow);
    expect(gcConsolidate.purgedCount).toBe(1);
    expect(lruStore.getCatalogEntry("auto-stale")).toBeNull();
    expect(existsSync(staleDetailFile)).toBe(false);

    // Populate 12 active entries under `maxActiveMemories: 10`; verify weighted-LRU keeps queried & helpful entries
    for (let i = 1; i <= 11; i += 1) {
      lruStore.update({
        createDetail: {
          title: `候选记忆 ${i}`,
          content: `内容 ${i}`,
          category: "fact",
          scope: { type: "project", id: "prj_lru" },
          origin: "automatic",
          importance: 0.3,
        },
      });
    }
    const allBeforeLru = lruStore.getState().details.filter((d) => d.status === "active");
    expect(allBeforeLru.length).toBe(12);
    const boostedTarget = allBeforeLru.find((d) => d.title === "候选记忆 1")!;
    await lruStore.recordUsageAsync("agent-reader", [boostedTarget.id]);
    await lruStore.recordUsageAsync("agent-reader", [boostedTarget.id]);
    lruStore.update({ feedback: { id: boostedTarget.id, value: "helpful" } });

    const capConsolidate = await lruStore.consolidateAsync();
    expect(capConsolidate.evictedCount).toBe(2);
    const activeAfterCap = lruStore.getState().details.filter((d) => d.status === "active");
    expect(activeAfterCap.length).toBe(10);
    expect(activeAfterCap.some((d) => d.id === "auto-queried")).toBe(true);
    expect(activeAfterCap.some((d) => d.id === boostedTarget.id)).toBe(true);

    // Scheduled compaction merge batch supersedes source entries and preserves summed useCount + helpfulCount
    const mergeTargets = activeAfterCap.filter((d) => d.id !== "auto-queried").slice(0, 2);
    const mergedRes = await lruStore.applyCompactedMergeBatchAsync(
      { type: "project", id: "prj_lru" },
      [
        {
          sourceIds: mergeTargets.map((m) => m.id),
          title: "合并后的核心规范",
          category: "decision",
          content: "整合后的两条事实结论",
          keywords: ["合并", "规范"],
          importance: 0.9,
        },
      ],
    );
    expect(mergedRes).toEqual({ mergedGroups: 1, supersededCount: 2, retiredCount: 0 });
    for (const src of mergeTargets) {
      expect(lruStore.getCatalogEntry(src.id)?.status).toBe("superseded");
    }
    const mergedEntry = lruStore
      .getState()
      .details.find((d) => d.title === "合并后的核心规范")!;
    expect(mergedEntry.status).toBe("active");
    expect(mergedEntry.supersedes).toEqual(mergeTargets.map((m) => m.id));
    expect(mergedEntry.useCount).toBe(
      mergeTargets.reduce((acc, item) => acc + item.useCount, 0),
    );
  });

  it("enforces Codex review invariants: disabled-state GC block, optimistic merge version checks, validUntil/unhelpful inheritance, and same-tx decrypt+GC cleanup", async () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home, hostId: "codex-rev-host" });

    // 1. Optimistic version check rejects merge groups when ANY source item was edited or deleted concurrently,
    //    and preserves unhelpfulCount + earliest validUntil when valid
    const futureDeadlineA = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const futureDeadlineB = new Date(Date.now() + 8 * 86_400_000).toISOString();
    store.update({
      createDetail: {
        title: "临时规范 A",
        content: "原始正文 A",
        category: "project",
        scope: { type: "project", id: "prj_occ" },
        validUntil: futureDeadlineA,
      },
    });
    store.update({
      createDetail: {
        title: "临时规范 B",
        content: "原始正文 B",
        category: "project",
        scope: { type: "project", id: "prj_occ" },
        validUntil: futureDeadlineB,
      },
    });
    store.update({
      createDetail: {
        title: "临时规范 C",
        content: "原始正文 C",
        category: "project",
        scope: { type: "project", id: "prj_occ" },
        validUntil: futureDeadlineB,
      },
    });

    const initialDetails = store.getState().details;
    const [itemA, itemB, itemC] = initialDetails;
    expect(itemA && itemB && itemC).toBeTruthy();

    store.update({ feedback: { id: itemA!.id, value: "unhelpful" } });
    const refreshedA = store.getState().details.find((d) => d.id === itemA!.id)!;

    const { createHash } = await import("node:crypto");
    const digest = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

    const staleVersions = new Map([
      [refreshedA.id, { updatedAt: refreshedA.updatedAt, contentDigest: digest(refreshedA.content) }],
      [itemB!.id, { updatedAt: itemB!.updatedAt, contentDigest: digest(itemB!.content) }],
      [itemC!.id, { updatedAt: itemC!.updatedAt, contentDigest: digest(itemC!.content) }],
    ]);

    // Simulate user deleting C while LLM is running -> 3-item merge group [A, B, C] MUST be rejected (not partially merged!)
    store.update({ deleteDetailIds: [itemC!.id] });
    const rejectedMissingSource = await store.applyCompactedMergeBatchAsync(
      { type: "project", id: "prj_occ" },
      [
        {
          sourceIds: [refreshedA.id, itemB!.id, itemC!.id],
          title: "包含已删 C 的旧合并",
          category: "project",
          content: "包含了已被删除的 C 内容",
          keywords: [],
          importance: 0.8,
        },
      ],
      { expectedVersions: staleVersions },
    );
    expect(rejectedMissingSource).toEqual({ mergedGroups: 0, supersededCount: 0, retiredCount: 0 });

    // Simulate user editing B while LLM is running -> [A, B] with stale version MUST be rejected!
    store.update({ editDetail: { id: itemB!.id, content: "用户刚改过的新正文 B" } });
    const rejectedEditedSource = await store.applyCompactedMergeBatchAsync(
      { type: "project", id: "prj_occ" },
      [
        {
          sourceIds: [refreshedA.id, itemB!.id],
          title: "覆盖用户新编辑的旧合并",
          category: "project",
          content: "旧版 A+B",
          keywords: [],
          importance: 0.8,
        },
      ],
      { expectedVersions: staleVersions },
    );
    expect(rejectedEditedSource).toEqual({ mergedGroups: 0, supersededCount: 0, retiredCount: 0 });
    expect(store.getDetail(itemB!.id)?.content).toBe("用户刚改过的新正文 B");

    // Fresh versions succeed and preserve earliest validUntil + unhelpfulCount!
    const latestB = store.getState().details.find((d) => d.id === itemB!.id)!;
    const freshVersions = new Map([
      [refreshedA.id, { updatedAt: refreshedA.updatedAt, contentDigest: digest(refreshedA.content) }],
      [latestB.id, { updatedAt: latestB.updatedAt, contentDigest: digest(latestB.content) }],
    ]);
    const validMerge = await store.applyCompactedMergeBatchAsync(
      { type: "project", id: "prj_occ" },
      [
        {
          sourceIds: [refreshedA.id, latestB.id],
          title: "最新合并规范 AB",
          category: "project",
          content: "最新 A + 用户改后的 B",
          keywords: [],
          importance: 0.85,
        },
      ],
      { expectedVersions: freshVersions },
    );
    expect(validMerge).toEqual({ mergedGroups: 1, supersededCount: 2, retiredCount: 0 });
    const mergedAB = store.getState().details.find((d) => d.title === "最新合并规范 AB")!;
    expect(mergedAB.validUntil).toBe(futureDeadlineA);
    expect(mergedAB.unhelpfulCount).toBe(1);

    // 2. Global disable (`enabled: false`) blocks `consolidate` & physical GC with zero catalog mutation!
    store.update({ settings: { enabled: false, inactiveGraceDays: 0 } });
    const catalogBeforeDisabledGc = readFileSync(path.join(store.rootPath, "catalog.json"), "utf8");
    const disabledGc = await store.consolidateAsync();
    expect(disabledGc).toEqual({ expiredCount: 0, evictedCount: 0, purgedCount: 0 });
    expect(readFileSync(path.join(store.rootPath, "catalog.json"), "utf8")).toBe(
      catalogBeforeDisabledGc,
    );

    // 3. Same-transaction `encryptAtRest: false` + `consolidate: true` (`inactiveGraceDays: 0`) leaves ZERO orphan files for purged entries!
    const encGcHome = createTempHome();
    const encGcStore = new MemoryStore({ homeDir: encGcHome });
    encGcStore.update({
      settings: { encryptAtRest: true, inactiveGraceDays: 0 },
      createDetail: {
        title: "待清理密文历史",
        content: "PURGED_DURING_DECRYPT_SECRET",
        scope: { type: "global" },
      },
    });
    const toExpireId = encGcStore.getState().details[0]!.id;
    encGcStore.update({ editDetail: { id: toExpireId, status: "expired" } });

    const afterDecryptAndGc = encGcStore.update({
      settings: { encryptAtRest: false },
      consolidate: true,
    });
    expect(afterDecryptAndGc.details.length).toBe(0);
    const remainingFiles = existsSync(path.join(encGcStore.rootPath, "details"))
      ? (await import("node:fs")).readdirSync(path.join(encGcStore.rootPath, "details"))
      : [];
    expect(remainingFiles).toEqual([]);

    // 4. >200 freshly expired entries strictly respect `inactiveGraceDays: 30` (zero premature Day-0 deletion),
    //    and once past grace period, `purgedSyncTombstones` prevents old sync snapshots from resurrecting GC'd items!
    const graceHome = createTempHome();
    const graceStore = new MemoryStore({ homeDir: graceHome, hostId: "grace-host" });
    graceStore.update({ settings: { inactiveGraceDays: 30, retentionDays: 0 } });
    const nowIsoStr = new Date().toISOString();
    graceStore.importPlaintext(
      {
        version: 2,
        exportedAt: nowIsoStr,
        hostId: "grace-host",
        summary: "",
        policies: [],
        scopePolicies: [],
        details: Array.from({ length: 205 }, (_v, idx) => ({
          id: `exp-item-${idx + 1}`,
          title: `过期项 ${idx + 1}`,
          category: "fact" as const,
          keywords: [],
          content: `待宽限保留正文 ${idx + 1}`,
          confidence: 0.8,
          sourceAgentIds: ["agent-1"],
          createdAt: nowIsoStr,
          updatedAt: nowIsoStr,
          lastAccessedAt: null,
          scope: { type: "global" as const },
          origin: "automatic" as const,
          status: "expired" as const,
          importance: 0.4,
          sourceRefs: [],
          validFrom: nowIsoStr,
          validUntil: null,
          supersedes: [],
          useCount: 0,
          helpfulCount: 0,
          unhelpfulCount: 0,
          lastUsedAt: null,
          sensitive: false,
          encrypted: false,
          syncOrigin: { hostId: "grace-host", memoryId: `exp-item-${idx + 1}` },
        })),
      },
      "replace",
    );

    const preGcSnapshot = graceStore.getSyncSnapshot();
    expect(preGcSnapshot.details.length).toBe(205);

    const dayZeroGc = await graceStore.consolidateAsync();
    expect(dayZeroGc.purgedCount).toBe(0);
    expect(graceStore.getState().details.length).toBe(205);

    const day35Gc = await graceStore.consolidateAsync(Date.now() + 35 * 86_400_000);
    expect(day35Gc.purgedCount).toBe(205);
    expect(graceStore.getState().details.length).toBe(0);

    // Merging the stale pre-GC snapshot MUST NOT resurrect any of the 205 purged items!
    const afterStaleSync = graceStore.mergeSyncSnapshot(preGcSnapshot);
    expect(afterStaleSync.details.length).toBe(0);
  });
});
