import type { HostSyncRunStats, HostSyncStatus } from "../../shared/contracts";
import { DEFAULT_HOST_SYNC_SETTINGS, type HostSyncSettings } from "../../shared/settings";
import {
  decryptHostSyncEnvelope,
  encryptHostSyncEnvelope,
  HostSyncKeyStore,
  type EncryptedHostSyncEnvelope,
} from "../core/sync-crypto";
import {
  buildProjectKeyRegistry,
  HostSyncPayloadV3Schema,
  type ProjectKeyRegistry,
} from "../core/sync-merge";
import type { PaseoApi } from "../paseo-types";
import type { MemoryService } from "./memory-service";
import {
  detectSuggestedListenHosts,
  HostSyncHttpError,
  HostSyncHttpServer,
  parseHostSyncPeerUrl,
  sendHostSyncExchange,
  validateHostSyncListenHost,
} from "./sync-exchange";

const MAX_TIMEOUT_MS = 2_147_000_000;
const HOST_SYNC_SCHEDULE_RECORD_KEY = "__host_sync__";

export interface HostSyncServiceOptions {
  service: MemoryService;
  homeDir: string;
  getPaseo: () => PaseoApi | undefined;
}

function isNetworkUnavailableError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
  if (
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    code === "ECONNRESET"
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /timed out|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ECONNRESET/i.test(msg);
}

function formatSyncSummary(stats: HostSyncRunStats): string {
  const parts = [
    `imported ${stats.importedCount}`,
    `updated ${stats.updatedCount}`,
    `deleted ${stats.deletedCount}`,
  ];
  if (stats.skippedUnmatchedProjects > 0) {
    parts.push(`${stats.skippedUnmatchedProjects} unmatched project(s)`);
  }
  if (stats.skippedAmbiguousProjects > 0) {
    parts.push(`${stats.skippedAmbiguousProjects} ambiguous project(s)`);
  }
  if (stats.excludedSensitiveCount > 0) {
    parts.push(`${stats.excludedSensitiveCount} sensitive excluded`);
  }
  return `Sync complete: ${parts.join(", ")}.`;
}

export class HostSyncService {
  private readonly service: MemoryService;
  private readonly keyStore: HostSyncKeyStore;
  private readonly getPaseo: () => PaseoApi | undefined;
  private readonly httpServer: HostSyncHttpServer;

  private config: HostSyncSettings = { ...DEFAULT_HOST_SYNC_SETTINGS };
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private nextDueAtMs: number | null = null;
  private stopped = false;
  private syncInFlight = false;
  private activeAbort: AbortController | null = null;

  private listenError: string | null = null;
  private lastSyncAt: string | null = null;
  private lastSummary: string | null = null;
  private lastError: string | null = null;
  private lastStats: HostSyncRunStats | null = null;
  private lifecycleChain: Promise<void> = Promise.resolve();

  constructor(options: HostSyncServiceOptions) {
    this.service = options.service;
    this.keyStore = new HostSyncKeyStore(options.homeDir);
    this.getPaseo = options.getPaseo;
    this.httpServer = new HostSyncHttpServer((env) => this.handleInboundExchange(env));

    const persisted = this.service.store.getScheduleLastRunAt()[HOST_SYNC_SCHEDULE_RECORD_KEY];
    if (persisted) {
      this.lastSyncAt = persisted;
    }
  }

  applySettings(nextConfig: HostSyncSettings): void {
    if (this.stopped) return;
    this.config = { ...nextConfig };
    this.lifecycleChain = this.lifecycleChain
      .then(() => this.reconcileListenerAndTimer())
      .catch((err) => {
        console.error("[personal-memory] Failed to reconcile host sync settings:", err);
      });
  }

  async waitForReconcile(): Promise<void> {
    await this.lifecycleChain;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    this.activeAbort?.abort();
    this.activeAbort = null;
    await this.httpServer.stop();
  }

  getStatus(): HostSyncStatus {
    const replicaId = this.service.store.getHostSyncReplicaId();
    return {
      enabled: this.config.enabled,
      replicaId,
      keyConfigured: this.keyStore.hasKey(),
      listening: this.httpServer.isListening(),
      listenAddress: this.httpServer.getAddress(),
      listenError: this.listenError,
      running: this.syncInFlight,
      lastSyncAt: this.lastSyncAt,
      lastSummary: this.lastSummary,
      lastError: this.lastError,
      lastStats: this.lastStats,
      nextScheduledAt:
        this.nextDueAtMs !== null ? new Date(this.nextDueAtMs).toISOString() : null,
      suggestedListenHosts: detectSuggestedListenHosts(),
    };
  }

  generatePairingKey(): { pairingKey: string; status: HostSyncStatus } {
    this.service.store.ensureHostSyncReplicaId();
    const pairingKey = this.keyStore.generateAndPersist();
    this.lastError = null;
    this.lifecycleChain = this.lifecycleChain
      .then(() => this.reconcileListenerAndTimer())
      .catch(() => undefined);
    return { pairingKey, status: this.getStatus() };
  }

  setPairingKey(pairingKey: string): { ok: boolean; status: HostSyncStatus } {
    this.service.store.ensureHostSyncReplicaId();
    this.keyStore.writePairingKey(pairingKey);
    this.lastError = null;
    this.lifecycleChain = this.lifecycleChain
      .then(() => this.reconcileListenerAndTimer())
      .catch(() => undefined);
    return { ok: true, status: this.getStatus() };
  }

  private clearTimer(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.nextDueAtMs = null;
  }

  private armTimer(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (
      this.stopped ||
      !this.config.enabled ||
      !this.config.autoSyncEnabled ||
      !this.config.peerUrl.trim()
    ) {
      this.nextDueAtMs = null;
      return;
    }

    const intervalMs = Math.max(1, this.config.intervalHours) * 3_600_000;
    const now = Date.now();
    const lastMs = this.lastSyncAt ? Date.parse(this.lastSyncAt) : NaN;
    const dueMs =
      Number.isFinite(lastMs) && lastMs > 0
        ? Math.max(now + 15_000, lastMs + intervalMs)
        : now + intervalMs;

    this.nextDueAtMs = dueMs;
    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, dueMs - now));
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.onTimerWake();
    }, delayMs);
    this.wakeTimer.unref?.();
  }

  private async onTimerWake(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    if (this.nextDueAtMs !== null && this.nextDueAtMs > now + 500) {
      this.armTimer();
      return;
    }
    try {
      await this.syncWithPeerNow(undefined, "timer");
    } catch (err) {
      console.error("[personal-memory] Scheduled host sync failed:", err);
    } finally {
      if (!this.stopped) {
        const intervalMs = Math.max(1, this.config.intervalHours) * 3_600_000;
        this.nextDueAtMs = Date.now() + intervalMs;
        this.armTimer();
      }
    }
  }

  private async reconcileListenerAndTimer(): Promise<void> {
    if (this.stopped) return;
    const shouldListen = this.config.enabled && this.config.listenEnabled;
    if (!shouldListen) {
      this.listenError = null;
      await this.httpServer.stop();
    } else {
      try {
        validateHostSyncListenHost(this.config.listenHost);
        this.service.store.ensureHostSyncReplicaId();
        await this.httpServer.start(this.config.listenHost, this.config.listenPort);
        this.listenError = null;
      } catch (err) {
        this.listenError = err instanceof Error ? err.message : String(err);
        await this.httpServer.stop();
      }
    }
    this.armTimer();
  }

  private async resolveLocalProjectRegistry(overridePaseo?: PaseoApi): Promise<ProjectKeyRegistry> {
    const paseo = overridePaseo ?? this.getPaseo();
    if (!paseo?.projects?.list) {
      return buildProjectKeyRegistry([]);
    }
    try {
      const res = await paseo.projects.list();
      const projects = (res?.projects ?? []) as ReadonlyArray<{
        projectId: string;
        projectKey?: string | null;
      }>;
      return buildProjectKeyRegistry(projects);
    } catch {
      return buildProjectKeyRegistry([]);
    }
  }

  private async handleInboundExchange(
    envelope: EncryptedHostSyncEnvelope,
  ): Promise<EncryptedHostSyncEnvelope> {
    if (!this.config.enabled || !this.config.listenEnabled) {
      throw new HostSyncHttpError(403, "Host sync listener is disabled.");
    }
    if (!this.service.store.getSettings().enabled) {
      throw new HostSyncHttpError(403, "Shared memory is globally disabled on this host.");
    }

    const sharedKey = this.keyStore.readKeyBuffer();
    if (!sharedKey) {
      throw new HostSyncHttpError(503, "Host sync pairing key is not configured on this host.");
    }

    const decrypted = decryptHostSyncEnvelope({
      sharedKey,
      expectedDirection: "request",
      rawEnvelope: envelope,
    });
    const incomingPayload = HostSyncPayloadV3Schema.parse(decrypted.payload);
    if (incomingPayload.replicaId !== decrypted.senderReplicaId) {
      throw new HostSyncHttpError(401, "Sender replicaId mismatch between envelope and payload.");
    }

    const registry = await this.resolveLocalProjectRegistry();

    const mergeResult = await this.service.enqueueWrite(async () =>
      this.service.store.applyHostSyncIncomingPayload({
        senderReplicaId: decrypted.senderReplicaId,
        sequence: decrypted.sequence,
        incoming: incomingPayload,
        projectIdsByKey: registry.projectIdsByKey,
        projectKeyById: registry.projectKeyById,
        checkInboundReplay: true,
      }),
    );

    if (mergeResult.changed) {
      this.service.notifyExternalStateChanged(mergeResult.state);
    }

    const stats: HostSyncRunStats = {
      importedCount: mergeResult.importedCount,
      updatedCount: mergeResult.updatedCount,
      deletedCount: mergeResult.deletedCount,
      skippedUnmatchedProjects: mergeResult.skippedUnmatchedProjects,
      skippedAmbiguousProjects: mergeResult.skippedAmbiguousProjects,
      excludedSensitiveCount: mergeResult.excludedSensitiveCount,
      peerReplicaId: decrypted.senderReplicaId,
    };
    const ts = new Date().toISOString();
    this.lastSyncAt = ts;
    this.lastStats = stats;
    this.lastSummary = formatSyncSummary(stats);
    this.lastError = null;
    void this.service.store
      .recordScheduleRunAsync(HOST_SYNC_SCHEDULE_RECORD_KEY, ts)
      .catch(() => undefined);

    return encryptHostSyncEnvelope({
      sharedKey,
      direction: "response",
      senderReplicaId: mergeResult.localReplicaId,
      sequence: decrypted.sequence,
      payload: mergeResult.outboundPayload,
    });
  }

  async syncWithPeerNow(
    overridePaseo?: PaseoApi,
    trigger: "manual" | "timer" = "manual",
  ): Promise<{ ok: boolean; summary: string; status: HostSyncStatus }> {
    if (this.stopped) {
      return { ok: false, summary: "Host sync service is stopped.", status: this.getStatus() };
    }
    if (!this.config.enabled) {
      return { ok: false, summary: "Cross-host sync is disabled in settings.", status: this.getStatus() };
    }
    if (!this.service.store.getSettings().enabled) {
      return {
        ok: false,
        summary: "Shared memory is globally disabled; skipped host sync.",
        status: this.getStatus(),
      };
    }
    if (this.syncInFlight) {
      return {
        ok: false,
        summary: "Another cross-host sync is already in progress.",
        status: this.getStatus(),
      };
    }

    const peerUrl = this.config.peerUrl.trim();
    if (!peerUrl) {
      const msg = "Peer sync URL is not configured.";
      if (trigger === "manual") this.lastError = msg;
      return { ok: false, summary: msg, status: this.getStatus() };
    }
    try {
      parseHostSyncPeerUrl(peerUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      return { ok: false, summary: msg, status: this.getStatus() };
    }

    const sharedKey = this.keyStore.readKeyBuffer();
    if (!sharedKey) {
      const msg = "Pairing key is not configured. Generate or import a pairing key first.";
      this.lastError = msg;
      return { ok: false, summary: msg, status: this.getStatus() };
    }

    this.syncInFlight = true;
    const controller = new AbortController();
    this.activeAbort = controller;

    try {
      const registry = await this.resolveLocalProjectRegistry(overridePaseo);
      // 1. Allocate persistent monotonic outbound sequence & build outbound snapshot OUTSIDE network wait
      const { replicaId, sequence } = this.service.store.allocateHostSyncOutboundSeq();
      const outbound = this.service.store.buildHostSyncOutboundPayload(registry.projectKeyById);

      const requestEnvelope = encryptHostSyncEnvelope({
        sharedKey,
        direction: "request",
        senderReplicaId: replicaId,
        sequence,
        payload: outbound.payload,
      });

      // 2. Network exchange happens completely OUTSIDE MemoryStore write locks
      const responseEnvelope = await sendHostSyncExchange({
        peerUrl,
        envelope: requestEnvelope,
        signal: controller.signal,
      });

      const decrypted = decryptHostSyncEnvelope({
        sharedKey,
        expectedDirection: "response",
        expectedSequence: sequence,
        rawEnvelope: responseEnvelope,
      });
      const incomingPayload = HostSyncPayloadV3Schema.parse(decrypted.payload);
      if (incomingPayload.replicaId !== decrypted.senderReplicaId) {
        throw new Error("Peer response replicaId mismatch between envelope and payload.");
      }

      // 3. Re-read live project registry & commit merge atomically inside write queue
      const liveRegistry = await this.resolveLocalProjectRegistry(overridePaseo);
      const mergeResult = await this.service.enqueueWrite(async () =>
        this.service.store.applyHostSyncIncomingPayload({
          senderReplicaId: decrypted.senderReplicaId,
          sequence,
          incoming: incomingPayload,
          projectIdsByKey: liveRegistry.projectIdsByKey,
          projectKeyById: liveRegistry.projectKeyById,
          checkInboundReplay: false,
        }),
      );

      if (mergeResult.changed) {
        this.service.notifyExternalStateChanged(mergeResult.state);
      }

      const stats: HostSyncRunStats = {
        importedCount: mergeResult.importedCount,
        updatedCount: mergeResult.updatedCount,
        deletedCount: mergeResult.deletedCount,
        skippedUnmatchedProjects: mergeResult.skippedUnmatchedProjects,
        skippedAmbiguousProjects: mergeResult.skippedAmbiguousProjects,
        excludedSensitiveCount:
          Math.max(outbound.excludedSensitiveCount, mergeResult.excludedSensitiveCount),
        peerReplicaId: decrypted.senderReplicaId,
      };
      const ts = new Date().toISOString();
      const summary = formatSyncSummary(stats);
      this.lastSyncAt = ts;
      this.lastStats = stats;
      this.lastSummary = summary;
      this.lastError = null;
      await this.service.store.recordScheduleRunAsync(HOST_SYNC_SCHEDULE_RECORD_KEY, ts);
      return { ok: true, summary, status: this.getStatus() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (trigger === "timer" && isNetworkUnavailableError(err)) {
        // Peer offline during scheduled run: record softly without noisy error alerts
        const offlineNote = "Peer offline or unreachable; skipped scheduled sync.";
        this.lastSummary = offlineNote;
        this.lastError = null;
        return { ok: true, summary: offlineNote, status: this.getStatus() };
      }
      this.lastError = msg;
      return { ok: false, summary: msg, status: this.getStatus() };
    } finally {
      this.syncInFlight = false;
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }
}
