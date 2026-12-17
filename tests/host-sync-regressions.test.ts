import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryStore } from "../server/core/store";
import { MemoryService } from "../server/service/memory-service";
import { MemoryScheduleRunner } from "../server/service/scheduler";
import { HostSyncService } from "../server/service/sync-service";
import { DEFAULT_HOST_SYNC_SETTINGS, HostSyncSettingsSchema } from "../shared/settings";
import {
  inviteEndpoint,
  formatHostSyncPairingInvite,
  parseHostSyncImportInput,
} from "../shared/contracts";
import { generateHostSyncPairingKey } from "../server/core/sync-crypto";
import type { MemoryCreateDetailInput } from "../shared/memory-types";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

function host(name: string, projects: { projectId: string; projectKey: string }[] = []) {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "pmem-review-"));
  const store = new MemoryStore({ homeDir, hostId: name });
  const service = new MemoryService({ store });
  const api = { projects: { list: async () => ({ projects }) } };
  const sync = new HostSyncService({ service, homeDir, getPaseo: () => api as never });
  cleanup.push(async () => {
    await sync.stop();
    await service.enqueueWrite(() => {});
    rmSync(homeDir, { recursive: true, force: true });
  });
  const add = (title: string, opts: Partial<MemoryCreateDetailInput> = {}) =>
    service
      .update({ createDetail: { title, content: title, category: "fact", ...opts } })
      .details.at(-1)!;
  const details = () => service.getState().details;
  const active = () =>
    details()
      .filter((d) => d.status === "active")
      .map((d) => d.title)
      .sort();
  return { homeDir, service, store, sync, api, add, details, active };
}

const base = { ...DEFAULT_HOST_SYNC_SETTINGS, enabled: true };
async function pair(a = host("mac"), b = host("devbox")) {
  const key = b.sync.generatePairingKey().pairingKey;
  a.sync.setPairingKey(key);
  b.sync.applySettings({ ...base, listenEnabled: true, listenPort: 0 });
  await b.sync.waitForReconcile();
  const peerUrl = b.sync.getStatus().listenAddress!;
  a.sync.applySettings({ ...base, peerUrl, autoSyncEnabled: true });
  await a.sync.waitForReconcile();
  const exchange = async () => {
    const result = await a.sync.syncWithPeerNow();
    expect(result.ok, result.summary).toBe(true);
    return result;
  };
  return { a, b, key, peerUrl, exchange };
}

async function compact(h: ReturnType<typeof host>, title: string, content = title, invalid?: unknown) {
  const sourceIds = h
    .details()
    .filter((d) => d.title.startsWith("src"))
    .map((d) => d.id);
  const response = invalid ?? {
    merges: [{ title, content, sourceIds, category: "fact", importance: 0.9, keywords: [] }],
  };
  const api = {
    providers: {
      snapshot: async () => ({ entries: [{ provider: "codex", status: "ready", enabled: true }] }),
      listModels: async () => ({ models: [{ id: "test", isDefault: true, isSelectable: true }] }),
    },
    agents: {
      create: async () => ({
        waitForFinish: async () => ({ status: "idle", lastMessage: JSON.stringify(response) }),
        archive: async () => {},
      }),
    },
  };
  const runner = new MemoryScheduleRunner({ service: h.service, getPaseo: () => api as never });
  runner.syncSchedules([
    {
      id: "test",
      name: "test",
      kind: "agent-compact",
      intervalHours: 24,
      enabled: true,
      provider: "auto",
      model: "",
    },
  ]);
  try {
    return await runner.executeSchedule("test");
  } finally {
    runner.stop();
  }
}

it("keeps a newer edit active on a larger peer even when the editor evicts it", async () => {
  const { a, b, exchange } = await pair();
  const note = a.add("low", { importance: 0, origin: "automatic" });
  await exchange();
  a.service.update({ editDetail: { id: note.id, content: "edited before LRU" } });
  for (let i = 0; i < 10; i++) a.add("keep" + i, { importance: 1 });
  a.service.update({ settings: { maxActiveMemories: 10 } });
  a.store.consolidate();
  await exchange();
  expect(a.active()).not.toContain("low");
  expect(b.details().find((d) => d.title === "low")).toMatchObject({
    status: "active",
    content: "edited before LRU",
  });
});

it("does not forward local expiry even after exact dedup promotes the keeper version", async () => {
  const { a, b, exchange } = await pair();
  for (const title of ["low1", "low2"])
    a.add(title, { importance: 0, origin: "automatic", content: "same" });
  for (let i = 0; i < 10; i++) a.add("keep" + i, { importance: 1 });
  await exchange();
  a.service.update({ settings: { maxActiveMemories: 10 } });
  a.store.consolidate();
  await exchange();
  expect(b.active().filter((t) => t.startsWith("low"))).toHaveLength(1);
});

it("keeps sensitive keywords out of shared records during exact dedup", async () => {
  const { a, b, exchange } = await pair();
  a.add("visible", { importance: 1, content: "same" });
  await exchange();
  a.add("private", { importance: 0, content: "same", sensitive: true, keywords: ["private-tag"] });
  a.store.consolidate();
  await exchange();
  expect(b.details().flatMap((d) => d.keywords)).not.toContain("private-tag");
  expect(a.active()).toHaveLength(2);
});

it.each(["gc now", "offline 31 days", "concurrent"])(
  "converges with one live summary after %s",
  async (scenario) => {
    const { a, b, exchange } = await pair();
    for (const title of ["src1", "src2", "other1", "other2"]) a.add(title);
    await exchange();
    if (scenario === "gc now") a.service.update({ settings: { inactiveGraceDays: 0 } });
    expect((await compact(a, "summary-a")).ok).toBe(true);
    if (scenario === "concurrent") expect((await compact(b, "summary-b")).ok).toBe(true);
    if (scenario === "offline 31 days") a.store.consolidate(Date.now() + 31 * 86400000);
    await exchange();
    await exchange();
    expect(a.active()).toEqual(b.active());
    expect(b.active()).toHaveLength(3);
    expect(b.active().filter((t) => t.startsWith("summary"))).toHaveLength(1);
  },
);

it("rejects truncated content and malformed model output before superseding sources", async () => {
  const a = host("mac");
  for (let i = 0; i < 4; i++) a.add("src" + i);
  expect((await compact(a, "summary", "x".repeat(6000) + "tail")).ok).toBe(false);
  expect((await compact(a, "summary", "text", { merges: {} })).ok).toBe(false);
  expect(a.active()).toHaveLength(4);
});

it("does not accept invitations, credentials or raw keys as a plain peer URL", () => {
  const key = generateHostSyncPairingKey();
  const invite = formatHostSyncPairingInvite({ pairingKey: key, peerUrl: "http://10.0.0.1:38421" });
  for (const peerUrl of [
    invite,
    key,
    "http://user:pw@host",
    "http://host?key=" + key,
    "http://host/#" + key,
  ]) {
    expect(HostSyncSettingsSchema.safeParse({ peerUrl }).success).toBe(false);
  }
  expect(() => parseHostSyncImportInput(invite.replace("http", "ftp"))).toThrow();
});

it("preserves a four-hour interval while the peer is offline after success", async () => {
  const { a, b, exchange } = await pair();
  await exchange();
  await b.sync.stop();
  const now = Date.now() + 4 * 3600000 + 10000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  await a.sync["onTimerWake"]();
  expect(Date.parse(a.sync.getStatus().nextScheduledAt!) - now).toBe(4 * 3600000);
});

it("verifies an invitation without writing memories and commits the new key only with the saved settings ticket", async () => {
  const { a, b, exchange } = await pair();
  const replacement = host("next");
  const key = replacement.sync.generatePairingKey().pairingKey;
  replacement.sync.applySettings({ ...base, listenEnabled: true, listenPort: 0 });
  await replacement.sync.waitForReconcile();
  const peerUrl = replacement.sync.getStatus().listenAddress!;
  a.add("untouched");
  await expect(a.sync.preparePairing(peerUrl, generateHostSyncPairingKey())).rejects.toThrow(/401/);
  const { ticket } = await a.sync.preparePairing(peerUrl, key);
  // A second open screen preparing another key cannot overwrite the first ticket.
  await a.sync.preparePairing(
    b.sync.getStatus().listenAddress!,
    readFileSync(path.join(b.homeDir, "sync.key"), "utf8"),
  );
  expect(replacement.details()).toHaveLength(0);
  expect(replacement.sync.getStatus().lastSyncAt).toBeNull();
  // A conflicting settings save leaves the previous peer paired.
  await exchange();
  expect(b.active()).toEqual(["untouched"]);
  await a.sync.stop();
  const restarted = new HostSyncService({
    service: a.service,
    homeDir: a.homeDir,
    getPaseo: () => a.api as never,
  });
  cleanup.push(() => restarted.stop());
  restarted.applySettings({ ...base, peerUrl, pairingTicket: ticket });
  await restarted.waitForReconcile();
  const result = await restarted.preview(true);
  expect(result.peer?.globals).toBe(0);
  expect(replacement.details()).toHaveLength(0);
  expect((await restarted.syncWithPeerNow()).ok).toBe(true);
  expect(replacement.active()).toEqual(["untouched"]);
});

it("provides an encrypted peer receipt, distinguishes missing projects, and requires matching explicit directory links", async () => {
  const { a, b, exchange, peerUrl } = await pair(
    host("mac", [{ projectId: "a", projectKey: "host:mac:/home" }]),
    host("dev", [{ projectId: "b", projectKey: "host:dev:/home" }]),
  );
  a.add("global");
  a.add("project", { scope: { type: "project", id: "a" } });
  a.add("sensitive", { scope: { type: "project", id: "a" }, sensitive: true });
  const first = await exchange();
  expect(first.status).toMatchObject({
    running: false,
    peerStats: { importedCount: 1 },
    lastStats: { skippedLocalProjectMemories: 1 },
  });
  expect(b.active()).toEqual(["global"]);
  a.sync.applySettings({ ...base, peerUrl, projectLinks: { a: "home" } });
  await a.sync.waitForReconcile();
  expect((await exchange()).status.peerStats?.skippedUnmatchedProjects).toBe(1);
  expect(b.active()).toEqual(["global"]);
  b.sync.applySettings({
    ...base,
    listenEnabled: true,
    listenPort: Number(new URL(peerUrl).port),
    projectLinks: { b: "home" },
  });
  await b.sync.waitForReconcile();
  const preview = await a.sync.preview(true);
  expect(preview.local).toMatchObject({ projects: 1, projectTotal: 2, sensitive: 1 });
  expect(preview.peer?.projects).toBe(0);
  expect((await exchange()).status.peerStats?.importedCount).toBe(1);
  expect(b.details().find((d) => d.title === "project")?.scope.id).toBe("b");
  expect(b.active()).toEqual(["global", "project"]);
  vi.spyOn(b.api.projects, "list").mockRejectedValue(new Error("unavailable"));
  expect((await exchange()).status.peerStats?.projectsUnavailable).toBe(true);
});

it("migrates legacy versionless entries consistently across feedback and local LRU", async () => {
  const { a, b, exchange } = await pair(host("z-origin"));
  a.add("legacy", { importance: 0, origin: "automatic" });
  const file = path.join(a.homeDir, "catalog.json");
  const json = JSON.parse(readFileSync(file, "utf8"));
  delete json.details[0].syncVersion;
  json.hostSyncState.replicaId = "a-uuid";
  json.hostSyncState.clock = 0;
  writeFileSync(file, JSON.stringify(json));
  await exchange();
  b.service.update({ feedback: { id: b.details()[0]!.id, value: "helpful" } });
  for (let i = 0; i < 10; i++) a.add("keep" + i, { importance: 1 });
  a.service.update({ settings: { maxActiveMemories: 10 } });
  a.store.consolidate();
  await exchange();
  await exchange();
  expect(a.active()).not.toContain("legacy");
  expect(b.active()).toContain("legacy");
});

it("keeps a private saved note separate and propagates new public keywords", async () => {
  const { a, b, exchange } = await pair();
  const common = {
    title: "same title",
    content: "same text",
    keywords: ["first"],
    category: "fact" as const,
    sourceAgentId: "test",
    confidence: 1,
  };
  const first = a.store.upsertExtractedMemory(common)!;
  await exchange();
  const privateNote = a.store.upsertExtractedMemory({
    ...common,
    sensitive: true,
    keywords: ["private-tag"],
  })!;
  expect(privateNote.id).not.toBe(first.id);
  const saved = a.store.upsertExtractedMemory({ ...common, keywords: ["second"] })!;
  expect(saved.id).toBe(first.id);
  await exchange();
  expect(b.details().map((d) => d.keywords)).toEqual([["first", "second"]]);
});

it("uses only a running listener for invites, including IPv6", async () => {
  const { b } = await pair();
  const active = b.sync.getStatus();
  expect(inviteEndpoint(active)).toBeNull();
  const address = "http://[fd12::1]:38421/pmem-sync/exchange";
  const status = { ...active, listenAddress: address };
  expect(inviteEndpoint(status)).toBe(address);
  expect(inviteEndpoint({ ...status, enabled: false })).toBeNull();
  expect(inviteEndpoint({ ...status, listening: false })).toBeNull();
  expect(inviteEndpoint({ ...status, listenError: "bind failed" })).toBeNull();
  expect(inviteEndpoint({ ...status, listenAddress: "http://[::1]:38421" })).toBeNull();
});

it("chooses one shared compaction owner while leaving unlinked projects local", async () => {
  const { a, b, peerUrl } = await pair(
    host("mac", [
      { projectId: "git", projectKey: "remote:org/repo" },
      { projectId: "local", projectKey: "host:mac:/local" },
      { projectId: "shared", projectKey: "host:mac:/shared" },
    ]),
  );
  a.sync.applySettings({ ...base, peerUrl, projectLinks: { shared: "docs" } });
  expect(await a.sync.sharedScopesToSkip()).toEqual(
    new Set(["global", "project:git", "project:shared"]),
  );
  expect((await b.sync.sharedScopesToSkip()).size).toBe(0);
  a.sync.applySettings({ ...base, peerUrl, compactShared: true });
  expect((await a.sync.sharedScopesToSkip()).size).toBe(0);
});

it("allows a later explicit correction to supersede a GC marker", async () => {
  const { a, b, exchange } = await pair();
  for (const title of ["src1", "src2", "other1", "other2"]) a.add(title);
  await exchange();
  a.service.update({ settings: { inactiveGraceDays: 0 } });
  expect((await compact(a, "summary")).ok).toBe(true);
  await exchange();
  const old = b.details().find((d) => d.title === "src1")!;
  expect(old.status).toBe("superseded");
  b.service.update({
    editDetail: { id: old.id, status: "active", content: "updated with a new detail" },
  });
  await exchange();
  await exchange();
  expect(a.details().find((d) => d.title === "src1")).toMatchObject({
    status: "active",
    content: "updated with a new detail",
  });
});

it("leaves an unsent update active on the other host after local idle expiration", async () => {
  const { a, b, exchange } = await pair();
  const old = a.add("idle", { origin: "automatic" });
  await exchange();
  a.service.update({ editDetail: { id: old.id, content: "revised" } });
  a.store.consolidate(Date.now() + 91 * 86400000);
  expect(a.active()).toHaveLength(0);
  await exchange();
  expect(b.details()[0]).toMatchObject({ status: "active", content: "revised" });
});

it("keeps one exact match when the two hosts favor different copies locally", async () => {
  const { a, b, exchange } = await pair();
  a.add("copy-a", { content: "one text" });
  a.add("copy-b", { content: "one text" });
  await exchange();
  for (const [local, preferred] of [[a, "copy-a"], [b, "copy-b"]] as const) {
    const id = local.details().find((entry) => entry.title === preferred)!.id;
    local.service.update({ feedback: { id, value: "helpful" } });
    local.store.consolidate();
  }
  await exchange();
  await exchange();
  expect(a.active()).toHaveLength(1);
  expect(b.active()).toEqual(a.active());
});

it("still stops the HTTP listener when disabled even if a stale/corrupt pairing ticket fails activation", async () => {
  const { b, peerUrl, key } = await pair();
  expect(b.sync.getStatus().listening).toBe(true);
  const { ticket } = await b.sync.preparePairing(peerUrl, key).catch(() => ({
    ticket: "00000000-0000-4000-8000-000000000001",
  }));
  // Corrupt pending file so activate() throws
  const { writeFileSync } = await import("node:fs");
  const pathMod = await import("node:path");
  writeFileSync(pathMod.join(b.homeDir, "sync.key.pending"), "{broken-json", { mode: 0o600 });

  // Turning off listener with an active ticket must still stop the listener instead of early-returning
  b.sync.applySettings({
    ...DEFAULT_HOST_SYNC_SETTINGS,
    enabled: true,
    listenEnabled: false,
    pairingTicket: ticket,
  });
  await b.sync.waitForReconcile();
  expect(b.sync.getStatus().listening).toBe(false);
  expect(b.sync.getStatus().lastError).not.toBeNull();
});

it("serializes outbound sequence allocation through enqueueWrite + async lock without deadlocking an in-flight async lock holder", async () => {
  const { a, b } = await pair();
  a.add("queued-item", { content: "sync after async lock releases" });

  let releaseLock!: () => void;
  const lockGate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let lockAcquired!: () => void;
  const acquiredPromise = new Promise<void>((resolve) => {
    lockAcquired = resolve;
  });

  // Hold `.store.lock` across an async suspension (simulating `set-mode` RPC)
  const holder = a.service.enqueueWrite(() =>
    a.store.runWithLockAsync(async () => {
      lockAcquired();
      await lockGate;
    }),
  );
  await acquiredPromise;

  const syncPromise = a.sync.syncWithPeerNow(undefined, "manual");
  // Release async lock shortly after sync starts; without enqueueWrite/runWithLockAsync this would stall 15s on Atomics.wait!
  setTimeout(() => releaseLock(), 40);

  const [res] = await Promise.all([syncPromise, holder]);
  expect(res.ok).toBe(true);
  expect(b.details().map((d) => d.title)).toContain("queued-item");
});
