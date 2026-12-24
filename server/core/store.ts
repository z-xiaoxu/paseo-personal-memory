import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  CatalogHostSyncStateSchema,
  MemoryCatalogDetailSchema,
  MemoryConversationPolicySchema,
  MemoryCreateDetailInputSchema,
  MemoryEditDetailInputSchema,
  MemoryScopePolicySchema,
  MemorySettingsSchema,
  MemorySourceRefSchema,
  MemorySyncSnapshotSchema,
  MemoryUsageSchema,
  type CatalogHostSyncState,
  type MemoryCatalogDetail,
  type MemoryCategory,
  type MemoryDetail,
  type MemoryFeedbackValue,
  type MemoryOrigin,
  type MemoryScope,
  type MemorySourceRef,
  type MemoryState,
  type MemoryStatus,
  type MemorySyncDetail,
  type MemorySyncSnapshot,
  type MemorySyncVersion,
  type MemoryUpdateInput,
} from "../../shared/memory-types";
import { MemoryContentCipher } from "./crypto";
import {
  computeMemoryRetentionScore,
  DEFAULT_MEMORY_SETTINGS,
  effectiveMemoryStatus,
  isMemoryScopeVisible,
  memoryLastActiveMs,
  memoryScopeKey,
  normalizeMemoryScope,
  normalizeMemorySettings,
} from "./model";
import {
  ensurePrivateRootDir,
  ensurePrivateSubdir,
  listPrivateSubdirFilesSync,
  memoryIdToFileStem,
  readPrivateFileUtf8Sync,
  removePrivateFileSync,
  resolvePrivateRootDirReadOnly,
  sanitizeFileSegment,
  withStoreLockAsync,
  withStoreLockSync,
  writePrivateFileAtomicSync,
} from "./private-files";
import {
  resolveScopePolicies,
  upsertConversationPolicies,
  upsertScopePolicies,
} from "./policy";
import {
  incomingMemoryVersionWins,
  memorySyncOriginKey,
  mergeMemorySyncPolicies,
  mergeMemorySyncScopePolicies,
  mergeMemorySyncSummaries,
  SUMMARY_INDEX_MARKER,
  summaryUserContent,
} from "./sync";
import {
  buildOutboundHostSyncPayload,
  planHostSyncMerge,
  isDetailShareableAcrossHosts,
  sharedVersion,
  type HostSyncPayloadV3,
} from "./sync-merge";
import { relativeMemoryDocumentPath, summarizeMemoryContent } from "./total-document";

const STORE_VERSION = 4;
const MAX_RECENT_USAGES = 200;
const MAX_RECENT_FINGERPRINTS = 50;
const MAX_ACTIVE_TURN_EPOCHS = 256;

const EncryptedCatalogEnvelopeSchema = z.object({
  version: z.literal(STORE_VERSION),
  hostId: z.string().trim().min(1),
  encryptedCatalog: z.literal(true),
  payload: z.string().min(1),
});

export const ActiveTurnStartSchema = z.object({
  epoch: z.number().int().nonnegative(),
  workspaceId: z.string().nullable(),
});
export type ActiveTurnStartRecord = z.infer<typeof ActiveTurnStartSchema>;

const CatalogSchema = z
  .object({
    version: z.literal(STORE_VERSION),
    hostId: z.string().trim().min(1),
    revisionId: z.string().optional(),
    lastCommittedTxId: z.string().optional(),
    committedSummary: z.string().optional(),
    summaryDigest: z.string().nullable().optional(),
    settings: MemorySettingsSchema,
    details: z.array(MemoryCatalogDetailSchema),
    policies: z.array(MemoryConversationPolicySchema).default([]),
    scopePolicies: z.array(MemoryScopePolicySchema).default([]),
    recentUsages: z.array(MemoryUsageSchema).default([]),
    recentTurnFingerprints: z.array(z.string()).default([]),
    archivedWorkspaces: z.array(z.string()).default([]),
    workspaceArchiveEpochs: z.record(z.string(), z.number().int().nonnegative()).default({}),
    activeTurnEpochs: z
      .record(z.string(), z.union([z.number().int().nonnegative(), ActiveTurnStartSchema]))
      .default({}),
    lastExtractedAt: z.string().nullable().default(null),
    lastExtractionError: z.string().nullable().default(null),
    lastConsolidatedAt: z.string().nullable().default(null),
    scheduleLastRunAt: z.record(z.string(), z.string()).optional(),
    scheduleNextDueAt: z.record(z.string(), z.string()).optional(),
    purgedSyncTombstones: z.record(z.string(), z.string()).optional(),
    hostSyncState: CatalogHostSyncStateSchema.optional(),
  })
  .superRefine((cat, ctx) => {
    const seenIds = new Set<string>();
    const seenStemsLower = new Set<string>();
    for (let i = 0; i < cat.details.length; i += 1) {
      const id = cat.details[i]!.id;
      if (seenIds.has(id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate memory ID "${id}" in catalog.`,
          path: ["details", i, "id"],
        });
      }
      seenIds.add(id);

      const entry = cat.details[i]!;
      const fileLower = (
        entry.contentFile ?? `${memoryIdToFileStem(entry.id)}.md`
      ).toLowerCase();
      if (seenStemsLower.has(fileLower)) {
        ctx.addIssue({
          code: "custom",
          message: `Case-insensitive file stem collision for memory ID "${id}".`,
          path: ["details", i, "id"],
        });
      }
      seenStemsLower.add(fileLower);
    }
  });
type MemoryCatalog = z.infer<typeof CatalogSchema>;

export const MemoryExportSchema = z.object({
  version: z.literal(2),
  exportedAt: z.string(),
  hostId: z.string().trim().min(1),
  summary: z.string(),
  details: z.array(
    MemoryCatalogDetailSchema.extend({
      content: z.string(),
    }),
  ),
  policies: z.array(MemoryConversationPolicySchema).default([]),
  scopePolicies: z.array(MemoryScopePolicySchema).default([]),
});
export type MemoryExportPayload = z.infer<typeof MemoryExportSchema>;

export interface ExtractedMemoryInput {
  id?: string;
  title: string;
  category: MemoryCategory;
  content: string;
  keywords: string[];
  confidence: number;
  importance?: number;
  scope?: MemoryScope;
  origin?: MemoryOrigin;
  validUntil?: string | null;
  sensitive?: boolean;
  hostOnly?: boolean;
  appliesToHostId?: string;
  sourceAgentId: string;
  sourceRef?: MemorySourceRef;
}

export interface ExpectedCompactionSourceVersion {
  updatedAt: string;
  contentDigest: string;
}

export interface CompactionMergeBatchOptions {
  sourceAgentId?: string;
  retirements?: ReadonlyArray<{ id: string; reason?: string }>;
  expectedVersions?: ReadonlyMap<string, ExpectedCompactionSourceVersion>;
  preCommitCheck?: () => boolean;
  signal?: AbortSignal;
}

export interface UpsertExtractedMemoryOutcome {
  detail: MemoryDetail | null;
  changed: boolean;
}

export interface MemoryStoreOptions {
  homeDir: string;
  hostId?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function generateUniqueMemoryId(): string {
  return `mem-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function uniqueSourceRefs(refs: readonly MemorySourceRef[]): MemorySourceRef[] {
  const seen = new Set<string>();
  const result: MemorySourceRef[] = [];
  for (const ref of refs) {
    const key = `${ref.agentId}|${ref.turnId ?? ""}|${ref.messageId ?? ""}|${ref.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result;
}

function normalizeTopic(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, " ");
}

function normalizeContent(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function sanitizeUserSummaryBody(raw: string): string {
  return raw.split(SUMMARY_INDEX_MARKER).join("").trim();
}

function createDefaultCatalog(hostId: string): MemoryCatalog {
  return {
    version: STORE_VERSION,
    hostId,
    settings: { ...DEFAULT_MEMORY_SETTINGS },
    details: [],
    policies: [],
    scopePolicies: [],
    recentUsages: [],
    recentTurnFingerprints: [],
    archivedWorkspaces: [],
    workspaceArchiveEpochs: {},
    activeTurnEpochs: {},
    lastExtractedAt: null,
    lastExtractionError: null,
    lastConsolidatedAt: null,
  };
}

function sleepBriefSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function feedbackToStatus(current: MemoryStatus, feedback: MemoryFeedbackValue): MemoryStatus {
  if (feedback === "outdated") return "expired";
  if (feedback === "incorrect") return "disputed";
  return current;
}

function countStatuses(details: readonly MemoryDetail[]) {
  const counts: Record<MemoryStatus, number> = {
    active: 0,
    superseded: 0,
    expired: 0,
    disputed: 0,
  };
  for (const detail of details) {
    counts[effectiveMemoryStatus(detail)] += 1;
  }
  return counts;
}

const StoreTxJournalSchema = z.object({
  txId: z.string().trim().min(1),
  preCommitCatalogDigest: z.string().nullable(),
  backups: z.array(
    z.object({
      originalPath: z.string().min(1),
      backupPath: z.string().min(1),
      bakEncrypted: z.boolean().optional(),
    }),
  ),
  createdPaths: z.array(z.string()),
  postCommitDeletePaths: z.array(z.string()),
  postCommitDetailWrites: z
    .array(
      z.object({
        targetPath: z.string().min(1),
        payload: z.string(),
        payloadEncrypted: z.boolean(),
      }),
    )
    .default([]),
  postCommitSummaryPayload: z
    .object({
      payload: z.string(),
      payloadEncrypted: z.boolean(),
      targetEncrypted: z.boolean().optional(),
      preSummaryDiskDigest: z.string().nullable().optional(),
      preserveExternalHandEdit: z.boolean().optional(),
    })
    .optional(),
});
type StoreTxJournal = z.infer<typeof StoreTxJournalSchema>;

interface PendingSummaryStage {
  userBody: string;
  finalDiskString: string;
  digest: string;
  targetEncrypted: boolean;
  preSummaryDiskDigest: string | null;
  preserveExternalHandEdit: boolean;
}

function sha256FileOrNull(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export class MemoryStore {
  public readonly rootPath: string;
  public readonly summaryPath: string;
  private readonly detailsDir: string;
  private readonly catalogPath: string;
  private readonly journalPath: string;
  private readonly txStagingDir: string;
  private readonly cipher: MemoryContentCipher;
  private readonly defaultHostId: string;
  private loaded = false;
  private lastStatSignature = "";
  private pendingExtractions = 0;
  private catalog: MemoryCatalog;
  private activeTx: StoreTxJournal | null = null;
  private activeTxEncryptBackups = false;
  private activeTxForceEncryptJournal = false;
  private activeTxCatalogCommitted = false;
  private pendingSummaryInTx: PendingSummaryStage | null = null;
  private readonly pendingDetailWritesInTx = new Map<string, { path: string; content: string }>();
  private txObservedSummaryDiskDigest: string | null = null;
  private transientReadMiss = false;
  private asyncLockQueue: Promise<unknown> = Promise.resolve();

  constructor(options: MemoryStoreOptions) {
    // Pure read-only path resolution: never mkdir or chmod in constructor or read methods!
    this.rootPath = resolvePrivateRootDirReadOnly(options.homeDir);
    this.summaryPath = path.join(this.rootPath, "summary.md");
    this.detailsDir = path.join(this.rootPath, "details");
    this.catalogPath = path.join(this.rootPath, "catalog.json");
    this.journalPath = path.join(this.rootPath, ".tx-journal.json");
    this.txStagingDir = path.join(this.rootPath, ".tx-staging");
    this.cipher = new MemoryContentCipher(this.rootPath);
    this.defaultHostId =
      options.hostId?.trim() ||
      `${sanitizeFileSegment(os.hostname(), "host", 32)}-${randomUUID().slice(0, 6)}`;
    this.catalog = createDefaultCatalog(this.defaultHostId);
  }

  runWithLock<T>(fn: () => T): T {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return fn();
    });
  }

  runWithLockAsync<T>(
    fn: () => Promise<T> | T,
    options?: {
      signal?: AbortSignal;
      skipInitialReload?: boolean;
      preAcquireCheck?: () => Promise<void> | void;
    },
  ): Promise<T> {
    if (options?.signal?.aborted) {
      return Promise.reject(new Error("Operation aborted."));
    }
    const runOnce = () => {
      if (options?.signal?.aborted) {
        return Promise.reject(new Error("Operation aborted."));
      }
      return withStoreLockAsync(
        this.rootPath,
        async () => {
          if (options?.signal?.aborted) {
            throw new Error("Operation aborted.");
          }
          if (!options?.skipInitialReload) {
            this.reloadFromDiskForWrite();
          }
          return await fn();
        },
        { signal: options?.signal, preAcquireCheck: options?.preAcquireCheck },
      );
    };
    const next = this.asyncLockQueue.then(runOnce, runOnce);
    this.asyncLockQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  reloadForWriteUnderActiveLock(): void {
    this.reloadFromDiskForWrite();
  }

  /**
   * Lock-free MVCC snapshot reader: retries automatically (with zero disk writes) if a concurrent
   * writer rotates/unlinks a detail file or atomically replaces `catalog.json` while reading!
   */
  private readConsistentSnapshot<T>(fn: () => T): T {
    if (this.activeTx) {
      return fn();
    }
    let lastResult!: T;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      this.ensureFreshReadOnly();
      const sigBefore = this.lastStatSignature;
      this.transientReadMiss = false;
      lastResult = fn();
      const sigAfter = this.computeStatSignature();
      if (sigAfter !== sigBefore) {
        this.lastStatSignature = "";
        continue;
      }
      if (this.transientReadMiss && attempt < 3) {
        sleepBriefSync(5);
        if (this.computeStatSignature() !== sigBefore || existsSync(this.journalPath)) {
          this.lastStatSignature = "";
          continue;
        }
        break;
      }
      return lastResult;
    }
    this.lastStatSignature = "";
    return lastResult;
  }

  getWorkspaceArchiveState(): {
    archivedWorkspaces: ReadonlySet<string>;
    workspaceArchiveEpochs: Readonly<Record<string, number>>;
  } {
    this.ensureFreshReadOnly();
    return {
      archivedWorkspaces: new Set(this.catalog.archivedWorkspaces),
      workspaceArchiveEpochs: { ...this.catalog.workspaceArchiveEpochs },
    };
  }

  recordWorkspaceArchived(
    workspaceId: string,
    minEpoch?: number,
    options?: { markArchived?: boolean; shouldMarkArchived?: () => boolean },
  ): number {
    const cleanWs = workspaceId.trim();
    if (!cleanWs) return 0;
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return this.runAtomicStoreTransaction(() => {
        const currentEpoch = this.catalog.workspaceArchiveEpochs[cleanWs] ?? 0;
        const nextEpoch =
          minEpoch !== undefined
            ? Math.max(currentEpoch, minEpoch)
            : currentEpoch + 1;
        this.catalog.workspaceArchiveEpochs[cleanWs] = nextEpoch;
        const wantArchived = options?.shouldMarkArchived
          ? options.shouldMarkArchived()
          : options?.markArchived !== false;
        if (wantArchived) {
          if (!this.catalog.archivedWorkspaces.includes(cleanWs)) {
            this.catalog.archivedWorkspaces.push(cleanWs);
          }
        } else if (options?.shouldMarkArchived !== undefined) {
          this.catalog.archivedWorkspaces = this.catalog.archivedWorkspaces.filter(
            (id) => id !== cleanWs,
          );
        }
        this.saveCatalog();
        return nextEpoch;
      });
    });
  }

  recordWorkspaceArchivedAsync(
    workspaceId: string,
    minEpoch?: number,
    options?: {
      markArchived?: boolean;
      shouldMarkArchived?: () => boolean;
      signal?: AbortSignal;
      bumpIfAlreadyReached?: boolean;
    },
  ): Promise<number> {
    const cleanWs = workspaceId.trim();
    if (!cleanWs) return Promise.resolve(0);
    return this.runWithLockAsync(
      () =>
        this.runAtomicStoreTransaction(() => {
          const currentEpoch = this.catalog.workspaceArchiveEpochs[cleanWs] ?? 0;
          const nextEpoch = options?.bumpIfAlreadyReached
            ? Math.max(currentEpoch + 1, minEpoch ?? 0)
            : minEpoch !== undefined
              ? Math.max(currentEpoch, minEpoch)
              : currentEpoch + 1;
          this.catalog.workspaceArchiveEpochs[cleanWs] = nextEpoch;
          const wantArchived = options?.shouldMarkArchived
            ? options.shouldMarkArchived()
            : options?.markArchived !== false;
          if (wantArchived) {
            if (!this.catalog.archivedWorkspaces.includes(cleanWs)) {
              this.catalog.archivedWorkspaces.push(cleanWs);
            }
          } else if (options?.shouldMarkArchived !== undefined) {
            this.catalog.archivedWorkspaces = this.catalog.archivedWorkspaces.filter(
              (id) => id !== cleanWs,
            );
          }
          this.saveCatalog();
          return nextEpoch;
        }),
      { signal: options?.signal },
    );
  }

  recordWorkspaceActiveIfArchived(workspaceId: string): void {
    const cleanWs = workspaceId.trim();
    if (!cleanWs) return;
    this.ensureFreshReadOnly();
    if (!this.catalog.archivedWorkspaces.includes(cleanWs)) {
      return;
    }
    withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      if (!this.catalog.archivedWorkspaces.includes(cleanWs)) return;
      this.runAtomicStoreTransaction(() => {
        this.catalog.archivedWorkspaces = this.catalog.archivedWorkspaces.filter(
          (id) => id !== cleanWs,
        );
        this.saveCatalog();
      });
    });
  }

  async recordWorkspaceActiveIfArchivedAsync(workspaceId: string): Promise<void> {
    const cleanWs = workspaceId.trim();
    if (!cleanWs) return;
    this.ensureFreshReadOnly();
    if (!this.catalog.archivedWorkspaces.includes(cleanWs)) {
      return;
    }
    await this.runWithLockAsync(() => {
      if (!this.catalog.archivedWorkspaces.includes(cleanWs)) return;
      this.runAtomicStoreTransaction(() => {
        this.catalog.archivedWorkspaces = this.catalog.archivedWorkspaces.filter(
          (id) => id !== cleanWs,
        );
        this.saveCatalog();
      });
    });
  }

  getActiveTurnRecord(turnKey: string): ActiveTurnStartRecord | undefined {
    this.ensureFreshReadOnly();
    const raw = this.catalog.activeTurnEpochs[turnKey];
    if (raw === undefined) return undefined;
    if (typeof raw === "number") {
      return { epoch: raw, workspaceId: null };
    }
    return raw;
  }

  getActiveTurnEpoch(turnKey: string): number | undefined {
    return this.getActiveTurnRecord(turnKey)?.epoch;
  }

  private applyActiveTurnEpochUnlocked(
    turnKey: string,
    recordOrEpoch: number | ActiveTurnStartRecord,
  ): void {
    const normalized: ActiveTurnStartRecord =
      typeof recordOrEpoch === "number"
        ? { epoch: Math.max(0, Math.trunc(recordOrEpoch)), workspaceId: null }
        : {
            epoch: Math.max(0, Math.trunc(recordOrEpoch.epoch)),
            workspaceId: recordOrEpoch.workspaceId,
          };
    this.runAtomicStoreTransaction(() => {
      const entries = Object.entries(this.catalog.activeTurnEpochs).filter(
        ([k]) => k !== turnKey,
      );
      entries.push([turnKey, normalized]);
      const trimmed =
        entries.length > MAX_ACTIVE_TURN_EPOCHS
          ? entries.slice(entries.length - MAX_ACTIVE_TURN_EPOCHS)
          : entries;
      this.catalog.activeTurnEpochs = Object.fromEntries(trimmed);
      this.saveCatalog();
    });
  }

  recordActiveTurnEpoch(
    turnKey: string,
    recordOrEpoch: number | ActiveTurnStartRecord,
  ): void {
    if (!turnKey.trim()) return;
    withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      this.applyActiveTurnEpochUnlocked(turnKey, recordOrEpoch);
    });
  }

  async recordActiveTurnEpochAsync(
    turnKey: string,
    recordOrEpoch: number | ActiveTurnStartRecord,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    if (!turnKey.trim()) return;
    await this.runWithLockAsync(
      () => {
        this.applyActiveTurnEpochUnlocked(turnKey, recordOrEpoch);
      },
      { signal: options?.signal },
    );
  }

  consumeActiveTurnEpoch(turnKey: string): void {
    if (!turnKey.trim()) return;
    this.ensureFreshReadOnly();
    if (!(turnKey in this.catalog.activeTurnEpochs)) return;
    withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      if (!(turnKey in this.catalog.activeTurnEpochs)) return;
      this.runAtomicStoreTransaction(() => {
        delete this.catalog.activeTurnEpochs[turnKey];
        this.saveCatalog();
      });
    });
  }

  async consumeActiveTurnEpochAsync(turnKey: string): Promise<void> {
    if (!turnKey.trim()) return;
    this.ensureFreshReadOnly();
    if (!(turnKey in this.catalog.activeTurnEpochs)) return;
    await this.runWithLockAsync(() => {
      if (!(turnKey in this.catalog.activeTurnEpochs)) return;
      this.runAtomicStoreTransaction(() => {
        delete this.catalog.activeTurnEpochs[turnKey];
        this.saveCatalog();
      });
    });
  }

  /**
   * Startup crash healer for interrupted transactions or stray `.tmp` plaintext remnants in an encrypted store.
   * Performs ZERO disk writes on clean or uninitialized stores!
   */
  healInterruptedEncryptedStoreOnStartup(): void {
    if (!existsSync(this.rootPath)) return;
    const hasJournal = existsSync(this.journalPath);
    const hasStrayTmp = this.hasStrayStoreTempFiles();
    if (!hasJournal && !(this.hasEncryptedDataOnDisk() && hasStrayTmp)) {
      return;
    }
    withStoreLockSync(this.rootPath, () => {
      this.recoverInterruptedTransaction();
      this.ensureFreshReadOnly();
      if (this.hasEncryptedDataOnDisk()) {
        this.purgePlaintextArtifactsForEncryption();
        const activeLower = new Set<string>();
        for (const d of this.catalog.details) {
          activeLower.add(this.entryPrimaryPath(d).toLowerCase());
          const readable = this.resolveReadableDetailPath(d.id);
          if (readable) {
            activeLower.add(readable.toLowerCase());
          }
        }
        for (const filePath of listPrivateSubdirFilesSync(this.rootPath, this.detailsDir)) {
          if (!activeLower.has(filePath.toLowerCase())) {
            removePrivateFileSync(this.rootPath, filePath);
          }
        }
      }
    });
  }

  get hostId(): string {
    this.ensureFreshReadOnly();
    return this.catalog.hostId;
  }

  hasEncryptedDataOnDisk(): boolean {
    return this.readConsistentSnapshot(() => {
      if (this.catalog.settings.encryptAtRest) return true;
      if (this.catalog.details.some((d) => d.encrypted)) return true;
      if (existsSync(this.summaryPath)) {
        try {
          const raw = readPrivateFileUtf8Sync(this.rootPath, this.summaryPath);
          if (this.cipher.isEncrypted(raw)) return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            this.transientReadMiss = true;
            return false;
          }
          throw err;
        }
      }
      return false;
    });
  }

  detailPath(id: string): string {
    const entry = this.catalog.details.find((d) => d.id === id);
    if (entry?.contentFile) {
      return path.join(this.detailsDir, path.basename(entry.contentFile));
    }
    return this.defaultDetailPath(id);
  }

  private defaultDetailPath(id: string): string {
    return path.join(this.detailsDir, `${memoryIdToFileStem(id)}.md`);
  }

  private legacyDetailPath(id: string): string {
    return path.join(this.detailsDir, `${sanitizeFileSegment(id, "item", 64)}.md`);
  }

  setPendingExtractions(count: number): void {
    this.pendingExtractions = Math.max(0, count);
  }

  recordExtractionError(message: string | null): void {
    withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      this.catalog.lastExtractionError = message;
      this.saveCatalog();
    });
  }

  async recordExtractionErrorAsync(message: string | null): Promise<void> {
    await this.runWithLockAsync(() => {
      this.catalog.lastExtractionError = message;
      this.saveCatalog();
    });
  }

  hasProcessedTurnFingerprint(fingerprint: string): boolean {
    this.ensureFreshReadOnly();
    return this.catalog.recentTurnFingerprints.includes(fingerprint);
  }

  markTurnFingerprintProcessed(fingerprint: string): void {
    withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      if (this.catalog.recentTurnFingerprints.includes(fingerprint)) return;
      this.catalog.recentTurnFingerprints.unshift(fingerprint);
      if (this.catalog.recentTurnFingerprints.length > MAX_RECENT_FINGERPRINTS) {
        this.catalog.recentTurnFingerprints = this.catalog.recentTurnFingerprints.slice(
          0,
          MAX_RECENT_FINGERPRINTS,
        );
      }
      this.saveCatalog();
    });
  }

  recordUsage(agentId: string, memoryIds: readonly string[]): void {
    const ids = uniqueStrings(memoryIds);
    if (ids.length === 0) return;
    withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      if (!this.catalog.settings.enabled) return;
      this.runAtomicStoreTransaction(() => {
        if (this.recordUsageUnlocked(agentId, ids) > 0) {
          this.saveCatalog();
        }
      });
    });
  }

  async recordUsageAsync(agentId: string, memoryIds: readonly string[]): Promise<void> {
    const ids = uniqueStrings(memoryIds);
    if (ids.length === 0) return;
    await this.runWithLockAsync(() => {
      this.recordUsageUnderActiveLock(agentId, ids);
    });
  }

  recordUsageUnderActiveLock(agentId: string, memoryIds: readonly string[]): number {
    const ids = uniqueStrings(memoryIds);
    if (ids.length === 0 || !this.catalog.settings.enabled) return 0;
    return this.runAtomicStoreTransaction(() => {
      const touched = this.recordUsageUnlocked(agentId, ids);
      if (touched > 0) {
        this.saveCatalog();
      }
      return touched;
    });
  }

  private recordUsageUnlocked(agentId: string, ids: readonly string[]): number {
    const ts = nowIso();
    let touched = 0;
    for (const id of ids) {
      const entry = this.catalog.details.find((item) => item.id === id);
      if (entry && effectiveMemoryStatus(entry) === "active") {
        entry.useCount += 1;
        entry.lastUsedAt = ts;
        entry.lastAccessedAt = ts;
        touched += 1;
      }
    }
    if (touched > 0) {
      this.catalog.recentUsages.unshift({ agentId, timestamp: ts, memoryIds: [...ids] });
      if (this.catalog.recentUsages.length > MAX_RECENT_USAGES) {
        this.catalog.recentUsages = this.catalog.recentUsages.slice(0, MAX_RECENT_USAGES);
      }
    }
    return touched;
  }

  async readScopedDetailAtomicallyAsync(input: {
    id: string;
    scopes: readonly MemoryScope[];
    recordUsageForAgentId?: string;
  }): Promise<MemoryDetail | null> {
    if (!input.recordUsageForAgentId) {
      return this.readScopedDetailAtomically({ id: input.id, scopes: input.scopes });
    }
    return this.runWithLockAsync(() => {
      if (!this.catalog.settings.enabled || input.scopes.length === 0) {
        return null;
      }
      const entry = this.catalog.details.find((item) => item.id === input.id);
      if (!entry) return null;
      if (effectiveMemoryStatus(entry) !== "active") return null;
      if (!isMemoryScopeVisible(entry.scope, input.scopes)) return null;

      const detail = this.materializeDetail(entry);
      if (!detail) return null;
      this.recordUsageUnlocked(input.recordUsageForAgentId!, [detail.id]);
      this.saveCatalog();
      return this.materializeDetail(entry);
    });
  }

  /**
   * Reads a scoped active detail:
   * - When `recordUsageForAgentId` is omitted (`read-only` mode), runs completely lock-free & write-free!
   * - When `recordUsageForAgentId` is set (`on` mode), reloads under lock and records usage atomically.
   */
  readScopedDetailAtomically(input: {
    id: string;
    scopes: readonly MemoryScope[];
    recordUsageForAgentId?: string;
  }): MemoryDetail | null {
    if (!input.recordUsageForAgentId) {
      return this.readConsistentSnapshot(() => {
        if (!this.catalog.settings.enabled || input.scopes.length === 0) {
          return null;
        }
        const entry = this.catalog.details.find((item) => item.id === input.id);
        if (!entry) return null;
        if (effectiveMemoryStatus(entry) !== "active") return null;
        if (!isMemoryScopeVisible(entry.scope, input.scopes)) return null;
        return this.materializeDetail(entry);
      });
    }

    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      if (!this.catalog.settings.enabled || input.scopes.length === 0) {
        return null;
      }
      const entry = this.catalog.details.find((item) => item.id === input.id);
      if (!entry) return null;
      if (effectiveMemoryStatus(entry) !== "active") return null;
      if (!isMemoryScopeVisible(entry.scope, input.scopes)) return null;

      const detail = this.materializeDetail(entry);
      if (!detail) return null;
      this.recordUsageUnlocked(input.recordUsageForAgentId!, [detail.id]);
      this.saveCatalog();
      return this.materializeDetail(entry);
    });
  }

  readUserSummary(): string {
    return this.readConsistentSnapshot(() => this.readSummarySafe());
  }

  getSettings(): MemoryCatalog["settings"] {
    this.ensureFreshReadOnly();
    return { ...this.catalog.settings };
  }

  getCatalogEntry(id: string): MemoryCatalogDetail | null {
    return this.readConsistentSnapshot(() => {
      const found = this.catalog.details.find((item) => item.id === id);
      return found ? { ...found, scope: normalizeMemoryScope(found.scope) } : null;
    });
  }

  getState(): MemoryState {
    return this.readConsistentSnapshot(() => this.buildStateSnapshot());
  }

  private readSummarySafe(): string {
    try {
      return summaryUserContent(this.readSummaryRaw());
    } catch (err) {
      console.error("[personal-memory] Skipping unreadable summary.md:", err);
      return "";
    }
  }

  private buildStateSnapshot(): MemoryState {
    const details = this.catalog.details.flatMap((entry) => {
      const materialized = this.materializeDetail(entry);
      return materialized ? [materialized] : [];
    });
    const summary = this.readSummarySafe();
    const visibleIds = new Set(details.map((d) => d.id));
    const recentUsages = this.catalog.recentUsages
      .map((u) => ({ ...u, memoryIds: u.memoryIds.filter((id) => visibleIds.has(id)) }))
      .filter((u) => u.memoryIds.length > 0);

    return {
      hostId: this.catalog.hostId,
      rootPath: this.rootPath,
      summaryPath: this.summaryPath,
      summary,
      settings: { ...this.catalog.settings },
      details,
      policies: [...this.catalog.policies],
      scopePolicies: [...this.catalog.scopePolicies],
      recentUsages,
      statusCounts: countStatuses(details),
      pendingExtractions: this.pendingExtractions,
      lastExtractedAt: this.catalog.lastExtractedAt,
      lastExtractionError: this.catalog.lastExtractionError,
      lastConsolidatedAt: this.catalog.lastConsolidatedAt,
    };
  }

  getDetailsForScopes(scopes: readonly MemoryScope[]): MemoryDetail[] {
    if (scopes.length === 0) return [];
    return this.readConsistentSnapshot(() =>
      this.catalog.details.flatMap((entry) => {
        if (!isMemoryScopeVisible(entry.scope, scopes)) return [];
        const materialized = this.materializeDetail(entry);
        return materialized ? [materialized] : [];
      }),
    );
  }

  getDetail(id: string): MemoryDetail | null {
    return this.readConsistentSnapshot(() => {
      const entry = this.catalog.details.find((item) => item.id === id);
      if (!entry) return null;
      return this.materializeDetail(entry);
    });
  }

  update(input: MemoryUpdateInput): MemoryState {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return this.runAtomicStoreTransaction(() => {
        const ts = nowIso();

        if (input.settings) {
          const prevEncrypted = this.catalog.settings.encryptAtRest;
          const nextSettings = normalizeMemorySettings({
            ...this.catalog.settings,
            ...input.settings,
          });
          if (prevEncrypted !== nextSettings.encryptAtRest) {
            this.rewrapAllFiles(prevEncrypted, nextSettings.encryptAtRest);
            this.catalog.settings = nextSettings;
          } else {
            this.catalog.settings = nextSettings;
            if (input.settings.encryptAtRest !== undefined) {
              this.refreshSummaryIndex();
            }
          }
        }

        if (input.summary !== undefined) {
          this.writeSummary(input.summary);
        }

        if (input.createDetail) {
          const parsed = MemoryCreateDetailInputSchema.parse(input.createDetail);
          const cleanTitle = parsed.title.trim();
          const cleanContent = parsed.content.trim();
          if (!cleanTitle || !cleanContent) {
            throw new Error("Memory title and content must be non-empty.");
          }
          const scope = normalizeMemoryScope(parsed.scope);
          const id = this.generateNonCollidingId();
          const syncVersion = this.nextHostSyncVersionUnlocked();
          const detail: MemoryCatalogDetail = {
            id,
            title: cleanTitle,
            category: parsed.category,
            keywords: uniqueStrings(parsed.keywords),
            confidence: parsed.confidence,
            sourceAgentIds: [parsed.sourceAgentId.trim()],
            createdAt: ts,
            updatedAt: ts,
            contentUpdatedAt: ts,
            lastAccessedAt: null,
            lastConfirmedAt: null,
            scope,
            origin: parsed.origin,
            status: "active",
            importance: parsed.importance,
            sourceRefs: [{ agentId: parsed.sourceAgentId.trim(), timestamp: ts }],
            validFrom: ts,
            validUntil: parsed.validUntil,
            supersedes: [],
            useCount: 0,
            helpfulCount: 0,
            unhelpfulCount: 0,
            lastUsedAt: null,
            sensitive: parsed.sensitive,
            ...(parsed.hostOnly ? { hostOnly: true } : {}),
            ...(parsed.appliesToHostId ? { appliesToHostId: parsed.appliesToHostId } : {}),
            encrypted: this.catalog.settings.encryptAtRest,
            syncOrigin: { hostId: this.catalog.hostId, memoryId: id },
            syncVersion,
          };
          this.writeDetailContent(id, cleanContent, this.catalog.settings.encryptAtRest);
          this.catalog.details.push(detail);
          const sourceId = parsed.sourceAgentId.trim();
          if (
            sourceId !== "user" &&
            sourceId !== "user-ui" &&
            sourceId !== "workspace-panel" &&
            sourceId !== "manual"
          ) {
            this.catalog.lastExtractedAt = ts;
            this.catalog.lastExtractionError = null;
          }
          if (scope.type === "global") this.refreshSummaryIndex();
        }

        if (input.editDetail) {
          const edit = MemoryEditDetailInputSchema.parse(input.editDetail);
          const entry = this.catalog.details.find((item) => item.id === edit.id);
          if (!entry) {
            throw new Error(`Memory "${edit.id}" does not exist.`);
          }
          const prevWasGlobal = entry.scope.type === "global";
          const prevWasShareableScope =
            entry.scope.type === "global" || entry.scope.type === "project";
          const prevWasSensitive = entry.sensitive;
          const prevWasHostOnly = Boolean(entry.hostOnly);
          const prevSyncOrigin = entry.syncOrigin ?? {
            hostId: this.catalog.hostId,
            memoryId: entry.id,
          };
          if (edit.title !== undefined) {
            const cleanTitle = edit.title.trim();
            if (!cleanTitle) throw new Error("Memory title cannot be empty.");
            entry.title = cleanTitle;
          }
          if (edit.category !== undefined) entry.category = edit.category;
          if (edit.keywords !== undefined) entry.keywords = uniqueStrings(edit.keywords);
          if (edit.scope !== undefined) {
            entry.scope = normalizeMemoryScope(edit.scope);
            if (entry.scope.type !== "project") {
              delete entry.syncProjectKey;
            }
          }
          if (edit.status !== undefined) {
            entry.status = edit.status;
            if (edit.status === "expired") entry.locallyExpired = true;
            else delete entry.locallyExpired;
          }
          if (edit.importance !== undefined) entry.importance = edit.importance;
          if (edit.validUntil !== undefined) entry.validUntil = edit.validUntil;
          if (edit.sensitive !== undefined) entry.sensitive = edit.sensitive;
          if (edit.hostOnly !== undefined) {
            if (edit.hostOnly) {
              entry.hostOnly = true;
            } else {
              delete entry.hostOnly;
            }
          }
          if (edit.appliesToHostId !== undefined) {
            if (edit.appliesToHostId) {
              entry.appliesToHostId = edit.appliesToHostId;
            } else {
              delete entry.appliesToHostId;
            }
          }
          if (edit.content !== undefined) {
            const cleanContent = edit.content.trim();
            if (!cleanContent) throw new Error("Memory content cannot be empty.");
            this.rotateAndWriteDetailContent(
              entry,
              cleanContent,
              this.catalog.settings.encryptAtRest,
            );
          }

          // Privacy / scope retraction: if a previously shareable memory becomes sensitive, host-only, or moves to a private scope,
          // record a cross-host tombstone for its old syncOrigin and assign a fresh local syncOrigin!
          const nowShareableScope =
            entry.scope.type === "global" || entry.scope.type === "project";
          const retractedFromSharing =
            prevWasShareableScope &&
            !prevWasSensitive &&
            !prevWasHostOnly &&
            (entry.sensitive || Boolean(entry.hostOnly) || !nowShareableScope);
          if (retractedFromSharing) {
            this.recordHostSyncDeletionTombstoneUnlocked(prevSyncOrigin, ts);
            entry.syncOrigin = {
              hostId: this.catalog.hostId,
              memoryId: generateUniqueMemoryId(),
            };
            delete entry.syncProjectKey;
          }

          const contentOrTitleChanged =
            edit.title !== undefined || edit.content !== undefined || edit.status === "active";
          const semanticChanged =
            contentOrTitleChanged ||
            edit.category !== undefined ||
            edit.keywords !== undefined ||
            edit.scope !== undefined ||
            (edit.status !== undefined && edit.status !== "expired") ||
            edit.importance !== undefined ||
            edit.validUntil !== undefined ||
            edit.hostOnly !== undefined ||
            edit.appliesToHostId !== undefined;
          entry.updatedAt = ts;
          if (contentOrTitleChanged) {
            entry.contentUpdatedAt = ts;
          }
          if (semanticChanged) {
            entry.syncVersion = this.nextHostSyncVersionUnlocked();
          }
          if (prevWasGlobal || entry.scope.type === "global") {
            this.refreshSummaryIndex();
          }
        }

        if (input.deleteDetailIds && input.deleteDetailIds.length > 0) {
          const toDelete = new Set(input.deleteDetailIds);
          const remaining: MemoryCatalogDetail[] = [];
          const deletedEntries: MemoryCatalogDetail[] = [];
          let deleteTouchedGlobal = false;
          for (const entry of this.catalog.details) {
            if (toDelete.has(entry.id)) {
              if (entry.scope.type === "global") deleteTouchedGlobal = true;
              deletedEntries.push(entry);
            } else {
              remaining.push(entry);
            }
          }
          const stillReferencedStemsLower = new Set(
            remaining.map((entry) => this.effectiveDiskPathForEntry(entry).toLowerCase()),
          );
          for (const entry of deletedEntries) {
            if (
              !entry.hostOnly &&
              !entry.sensitive &&
              (entry.scope.type === "global" || entry.scope.type === "project")
            ) {
              const origin = entry.syncOrigin ?? {
                hostId: this.catalog.hostId,
                memoryId: entry.id,
              };
              this.recordHostSyncDeletionTombstoneUnlocked(origin, ts);
            }
            for (const candidatePath of [
              this.entryPrimaryPath(entry),
              this.defaultDetailPath(entry.id),
              this.legacyDetailPath(entry.id),
            ]) {
              if (!stillReferencedStemsLower.has(candidatePath.toLowerCase())) {
                this.schedulePostCommitDelete(candidatePath);
              }
            }
          }
          this.catalog.details = remaining;
          if (deleteTouchedGlobal) this.refreshSummaryIndex();
        }

        if (input.feedback) {
          const entry = this.catalog.details.find((item) => item.id === input.feedback!.id);
          if (!entry) {
            throw new Error(`Memory "${input.feedback.id}" does not exist.`);
          }
          if (input.feedback.value === "helpful") {
            entry.helpfulCount += 1;
            entry.lastConfirmedAt = ts;
          }
          if (input.feedback.value === "unhelpful") {
            entry.unhelpfulCount += 1;
          }
          const prevStatus = entry.status;
          entry.status = feedbackToStatus(entry.status, input.feedback.value);
          // Accelerate eviction of repeatedly unhelpful automatic memories without touching explicit user memories
          if (
            input.feedback.value === "unhelpful" &&
            entry.origin === "automatic" &&
            entry.status === "active" &&
            entry.unhelpfulCount >= 2 &&
            entry.helpfulCount === 0
          ) {
            entry.status = "disputed";
          }
          if (
            entry.status !== prevStatus ||
            (entry.locallyExpired && input.feedback.value === "outdated")
          ) {
            delete entry.locallyExpired;
            entry.syncVersion = this.nextHostSyncVersionUnlocked();
          }
          entry.updatedAt = ts;
          if (entry.scope.type === "global") this.refreshSummaryIndex();
        }

        if (input.policyUpdates && input.policyUpdates.length > 0) {
          this.catalog.policies = upsertConversationPolicies(
            this.catalog.policies,
            input.policyUpdates,
          );
        }

        if (input.scopePolicyUpdates && input.scopePolicyUpdates.length > 0) {
          this.catalog.scopePolicies = upsertScopePolicies(
            this.catalog.scopePolicies,
            input.scopePolicyUpdates,
          );
        }

        if (input.deleteScopePolicyKeys && input.deleteScopePolicyKeys.length > 0) {
          const toRemove = new Set(input.deleteScopePolicyKeys);
          this.catalog.scopePolicies = this.catalog.scopePolicies.filter(
            (p) => !toRemove.has(memoryScopeKey(p.scope)),
          );
        }

        if (input.consolidate) {
          this.consolidateInternal(ts);
        }

        this.saveCatalog();
        return this.buildStateSnapshot();
      });
    });
  }

  upsertExtractedMemory(input: ExtractedMemoryInput): MemoryDetail | null {
    return this.upsertExtractedMemoryWithStatus(input).detail;
  }

  upsertExtractedMemoryWithStatus(input: ExtractedMemoryInput): UpsertExtractedMemoryOutcome {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return this.runAtomicStoreTransaction(() => {
        const ts = nowIso();
        const title = input.title.trim();
        const content = input.content.trim();
        if (!title || !content) return { detail: null, changed: false };

        const scope = normalizeMemoryScope(input.scope);
        const origin: MemoryOrigin = input.origin ?? "automatic";

        const existingIndex = this.findExistingIndex(input, title, content, scope);
        if (existingIndex >= 0) {
          const current = this.catalog.details[existingIndex]!;
          const currentContent = this.readDetailContent(current.id) ?? "";

          if (current.origin === "explicit" && origin !== "explicit") {
            return { detail: this.materializeDetail(current), changed: false };
          }

          const contentChanged = normalizeContent(currentContent) !== normalizeContent(content);
          const shouldSupersede =
            contentChanged &&
            ["preference", "fact", "decision", "project"].includes(input.category);

          if (shouldSupersede) {
            const prevWasGlobal = current.scope.type === "global";
            current.status = "superseded";
            current.updatedAt = ts;
            current.syncVersion = this.nextHostSyncVersionUnlocked();
            const newId = this.generateNonCollidingId();
            const {
              contentFile: _prevContentFile,
              hostOnly: _prevHostOnly,
              appliesToHostId: _prevAppliesToHostId,
              ...currentBase
            } = current;
            const nextHostOnly = input.hostOnly ?? current.hostOnly;
            const nextAppliesToHostId = input.appliesToHostId?.trim() || current.appliesToHostId;
            const revised: MemoryCatalogDetail = {
              ...currentBase,
              id: newId,
              title,
              category: input.category,
              keywords: uniqueStrings([...current.keywords, ...input.keywords]).slice(0, 12),
              confidence: Math.max(current.confidence, input.confidence),
              sourceAgentIds: uniqueStrings([...current.sourceAgentIds, input.sourceAgentId]),
              createdAt: ts,
              updatedAt: ts,
              contentUpdatedAt: ts,
              lastAccessedAt: null,
              lastConfirmedAt: null,
              scope,
              origin,
              status: "active",
              importance: input.importance ?? current.importance,
              sourceRefs: uniqueSourceRefs([
                ...current.sourceRefs,
                ...(input.sourceRef ? [MemorySourceRefSchema.parse(input.sourceRef)] : []),
              ]),
              validFrom: ts,
              validUntil: input.validUntil === undefined ? current.validUntil : input.validUntil,
              supersedes: [current.id],
              useCount: 0,
              helpfulCount: 0,
              unhelpfulCount: 0,
              lastUsedAt: null,
              sensitive: input.sensitive ?? current.sensitive,
              ...(nextHostOnly ? { hostOnly: true } : {}),
              ...(nextAppliesToHostId ? { appliesToHostId: nextAppliesToHostId } : {}),
              encrypted: this.catalog.settings.encryptAtRest,
              syncOrigin: { hostId: this.catalog.hostId, memoryId: newId },
              syncVersion: this.nextHostSyncVersionUnlocked(),
            };
            this.writeNewDetailContent(newId, content, this.catalog.settings.encryptAtRest);
            this.catalog.details.push(revised);
            this.catalog.lastExtractedAt = ts;
            this.catalog.lastExtractionError = null;
            if (prevWasGlobal || scope.type === "global") this.refreshSummaryIndex();
            this.saveCatalog();
            return { detail: this.materializeDetail(revised), changed: true };
          }

          // Idempotent duplicate save when normalized content is identical:
          // merge lightweight metadata without rotating content files or extending recency/TTL!
          if (!contentChanged) {
            const nextKeywords = uniqueStrings([...current.keywords, ...input.keywords]).slice(0, 12);
            const nextSourceAgents = uniqueStrings([...current.sourceAgentIds, input.sourceAgentId]);
            const nextSourceRefs = input.sourceRef
              ? uniqueSourceRefs([...current.sourceRefs, MemorySourceRefSchema.parse(input.sourceRef)])
              : current.sourceRefs;
            const nextOrigin: MemoryOrigin =
              current.origin === "explicit" || origin === "explicit" ? "explicit" : "automatic";
            const nextConfidence = Math.max(current.confidence, input.confidence);
            const nextImportance =
              input.importance !== undefined
                ? Math.max(current.importance, input.importance)
                : current.importance;
            const nextValidUntil =
              input.validUntil !== undefined ? input.validUntil : current.validUntil;
            const nextSensitive =
              input.sensitive !== undefined ? current.sensitive || input.sensitive : current.sensitive;
            const nextHostOnly =
              input.hostOnly !== undefined ? Boolean(input.hostOnly) : Boolean(current.hostOnly);

            const metadataChanged =
              nextKeywords.length !== current.keywords.length ||
              nextSourceAgents.length !== current.sourceAgentIds.length ||
              nextSourceRefs.length !== current.sourceRefs.length ||
              nextOrigin !== current.origin ||
              nextConfidence !== current.confidence ||
              nextImportance !== current.importance ||
              nextValidUntil !== current.validUntil ||
              nextSensitive !== current.sensitive ||
              nextHostOnly !== Boolean(current.hostOnly);

            if (!metadataChanged) {
              return { detail: this.materializeDetail(current), changed: false };
            }

            const prevWasShared =
              !current.hostOnly &&
              !current.sensitive &&
              (current.scope.type === "global" || current.scope.type === "project");
            const prevSyncOrigin = current.syncOrigin ?? {
              hostId: this.catalog.hostId,
              memoryId: current.id,
            };

            current.keywords = nextKeywords;
            current.sourceAgentIds = nextSourceAgents;
            current.sourceRefs = nextSourceRefs;
            current.origin = nextOrigin;
            current.confidence = nextConfidence;
            current.importance = nextImportance;
            current.validUntil = nextValidUntil;
            current.sensitive = nextSensitive;
            if (nextHostOnly) {
              current.hostOnly = true;
            } else {
              delete current.hostOnly;
            }
            if (prevWasShared && (nextHostOnly || nextSensitive)) {
              this.recordHostSyncDeletionTombstoneUnlocked(prevSyncOrigin, ts);
              current.syncOrigin = {
                hostId: this.catalog.hostId,
                memoryId: generateUniqueMemoryId(),
              };
              delete current.syncProjectKey;
            }
            current.syncVersion = this.nextHostSyncVersionUnlocked();
            // Preserve `contentUpdatedAt` so duplicate saves never reset TTL/recency
            if (!current.contentUpdatedAt) {
              current.contentUpdatedAt = current.createdAt;
            }
            current.updatedAt = ts;
            this.saveCatalog();
            return { detail: this.materializeDetail(current), changed: true };
          }

          const prevWasGlobal = current.scope.type === "global";
          current.title = title;
          current.category = input.category;
          current.keywords = uniqueStrings([...current.keywords, ...input.keywords]).slice(0, 12);
          current.confidence = Math.max(current.confidence, input.confidence);
          current.sourceAgentIds = uniqueStrings([
            ...current.sourceAgentIds,
            input.sourceAgentId,
          ]);
          current.updatedAt = ts;
          current.contentUpdatedAt = ts;
          current.syncVersion = this.nextHostSyncVersionUnlocked();
          current.scope = scope;
          current.origin = origin;
          current.status = "active";
          current.importance = input.importance ?? current.importance;
          if (input.sourceRef) {
            current.sourceRefs = uniqueSourceRefs([
              ...current.sourceRefs,
              MemorySourceRefSchema.parse(input.sourceRef),
            ]);
          }
          if (input.validUntil !== undefined) current.validUntil = input.validUntil;
          if (input.sensitive !== undefined) current.sensitive = input.sensitive;
          if (input.hostOnly !== undefined) {
            const prevWasShared =
              !current.hostOnly &&
              !current.sensitive &&
              (prevWasGlobal || current.scope.type === "project");
            const prevSyncOrigin = current.syncOrigin ?? {
              hostId: this.catalog.hostId,
              memoryId: current.id,
            };
            if (input.hostOnly) {
              current.hostOnly = true;
              if (prevWasShared) {
                this.recordHostSyncDeletionTombstoneUnlocked(prevSyncOrigin, ts);
                current.syncOrigin = {
                  hostId: this.catalog.hostId,
                  memoryId: generateUniqueMemoryId(),
                };
                delete current.syncProjectKey;
              }
            } else {
              delete current.hostOnly;
            }
          }
          this.rotateAndWriteDetailContent(
            current,
            content,
            this.catalog.settings.encryptAtRest,
          );
          this.catalog.lastExtractedAt = ts;
          this.catalog.lastExtractionError = null;
          if (prevWasGlobal || scope.type === "global") this.refreshSummaryIndex();
          this.saveCatalog();
          return { detail: this.materializeDetail(current), changed: true };
        }

        const id = this.generateNonCollidingId();
        const created: MemoryCatalogDetail = {
          id,
          title,
          category: input.category,
          keywords: uniqueStrings(input.keywords).slice(0, 12),
          confidence: input.confidence,
          sourceAgentIds: [input.sourceAgentId],
          createdAt: ts,
          updatedAt: ts,
          contentUpdatedAt: ts,
          lastAccessedAt: null,
          lastConfirmedAt: null,
          scope,
          origin,
          status: "active",
          importance: input.importance ?? 0.5,
          sourceRefs: input.sourceRef ? [MemorySourceRefSchema.parse(input.sourceRef)] : [],
          validFrom: ts,
          validUntil: input.validUntil ?? null,
          supersedes: [],
          useCount: 0,
          helpfulCount: 0,
          unhelpfulCount: 0,
          lastUsedAt: null,
          sensitive: input.sensitive ?? false,
          ...(input.hostOnly ? { hostOnly: true } : {}),
          ...(input.appliesToHostId?.trim()
            ? { appliesToHostId: input.appliesToHostId.trim() }
            : {}),
          encrypted: this.catalog.settings.encryptAtRest,
          syncOrigin: { hostId: this.catalog.hostId, memoryId: id },
          syncVersion: this.nextHostSyncVersionUnlocked(),
        };
        this.writeDetailContent(id, content, this.catalog.settings.encryptAtRest);
        this.catalog.details.push(created);
        this.catalog.lastExtractedAt = ts;
        this.catalog.lastExtractionError = null;
        if (scope.type === "global") this.refreshSummaryIndex();
        this.saveCatalog();
        return { detail: this.materializeDetail(created), changed: true };
      });
    });
  }

  getScheduleLastRunAt(): Record<string, string> {
    this.ensureFreshReadOnly();
    return { ...(this.catalog.scheduleLastRunAt ?? {}) };
  }

  getScheduleNextDueAt(): Record<string, string> {
    this.ensureFreshReadOnly();
    return { ...(this.catalog.scheduleNextDueAt ?? {}) };
  }

  async recordScheduleNextDueAtAsync(
    updates: Readonly<Record<string, string | null>>,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const entries = Object.entries(updates).filter(([id]) => id.trim().length > 0);
    if (entries.length === 0 || options?.signal?.aborted) return;
    this.ensureFreshReadOnly();
    if (!this.catalog.settings.enabled) return;
    try {
      await this.runWithLockAsync(
        () => {
          if (options?.signal?.aborted) return;
          this.reloadForWriteUnderActiveLock();
          if (!this.catalog.settings.enabled) return;
          this.runAtomicStoreTransaction(() => {
            const nextMap: Record<string, string> = { ...(this.catalog.scheduleNextDueAt ?? {}) };
            let changed = false;
            for (const [rawId, iso] of entries) {
              const cleanId = rawId.trim();
              if (iso === null) {
                if (cleanId in nextMap) {
                  delete nextMap[cleanId];
                  changed = true;
                }
              } else if (nextMap[cleanId] !== iso) {
                nextMap[cleanId] = iso;
                changed = true;
              }
            }
            if (!changed) return;
            const list = Object.entries(nextMap);
            this.catalog.scheduleNextDueAt =
              list.length > 64
                ? Object.fromEntries(list.slice(list.length - 64))
                : nextMap;
            this.saveCatalog();
          });
        },
        {
          signal: options?.signal,
          skipInitialReload: true,
          preAcquireCheck: () => {
            this.ensureFreshReadOnly();
            if (!this.catalog.settings.enabled) {
              throw new Error("__STORE_DISABLED__");
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof Error && err.message === "__STORE_DISABLED__") {
        return;
      }
      throw err;
    }
  }

  async recordScheduleRunAsync(
    scheduleId: string,
    iso: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const cleanId = scheduleId.trim();
    if (!cleanId || options?.signal?.aborted) return;
    this.ensureFreshReadOnly();
    if (!this.catalog.settings.enabled) return;
    try {
      await this.runWithLockAsync(
        () => {
          if (options?.signal?.aborted) return;
          this.reloadForWriteUnderActiveLock();
          if (!this.catalog.settings.enabled) return;
          this.runAtomicStoreTransaction(() => {
            const nextMap = { ...(this.catalog.scheduleLastRunAt ?? {}), [cleanId]: iso };
            const entries = Object.entries(nextMap);
            this.catalog.scheduleLastRunAt =
              entries.length > 64
                ? Object.fromEntries(entries.slice(entries.length - 64))
                : nextMap;
            if (this.catalog.scheduleNextDueAt && cleanId in this.catalog.scheduleNextDueAt) {
              const nextDue = { ...this.catalog.scheduleNextDueAt };
              delete nextDue[cleanId];
              this.catalog.scheduleNextDueAt = nextDue;
            }
            this.saveCatalog();
          });
        },
        {
          signal: options?.signal,
          skipInitialReload: true,
          preAcquireCheck: () => {
            this.ensureFreshReadOnly();
            if (!this.catalog.settings.enabled) {
              throw new Error("__STORE_DISABLED__");
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof Error && err.message === "__STORE_DISABLED__") {
        return;
      }
      throw err;
    }
  }

  consolidate(now = Date.now()): {
    expiredCount: number;
    evictedCount: number;
    purgedCount: number;
  } {
    this.ensureFreshReadOnly();
    if (!this.catalog.settings.enabled) {
      return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
    }
    try {
      return withStoreLockSync(
        this.rootPath,
        () => {
          this.reloadFromDiskForWrite();
          if (!this.catalog.settings.enabled) {
            return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
          }
          return this.runAtomicStoreTransaction(() => {
            const res = this.consolidateInternal(new Date(now).toISOString(), now);
            this.saveCatalog();
            return res;
          });
        },
        {
          preAcquireCheck: () => {
            this.ensureFreshReadOnly();
            if (!this.catalog.settings.enabled) {
              throw new Error("__STORE_DISABLED__");
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof Error && err.message === "__STORE_DISABLED__") {
        return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
      }
      throw err;
    }
  }

  async consolidateAsync(
    now = Date.now(),
    options?: { signal?: AbortSignal },
  ): Promise<{
    expiredCount: number;
    evictedCount: number;
    purgedCount: number;
  }> {
    if (options?.signal?.aborted) {
      return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
    }
    this.ensureFreshReadOnly();
    if (!this.catalog.settings.enabled) {
      return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
    }
    try {
      return await this.runWithLockAsync(
        () => {
          if (options?.signal?.aborted) {
            return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
          }
          this.reloadForWriteUnderActiveLock();
          if (!this.catalog.settings.enabled) {
            return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
          }
          return this.runAtomicStoreTransaction(() => {
            const res = this.consolidateInternal(new Date(now).toISOString(), now);
            this.saveCatalog();
            return res;
          });
        },
        {
          signal: options?.signal,
          skipInitialReload: true,
          preAcquireCheck: () => {
            this.ensureFreshReadOnly();
            if (!this.catalog.settings.enabled) {
              throw new Error("__STORE_DISABLED__");
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof Error && err.message === "__STORE_DISABLED__") {
        return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
      }
      throw err;
    }
  }

  private applyCompactedMergeBatchUnlocked(
    scope: MemoryScope,
    merges: ReadonlyArray<{
      sourceIds: readonly string[];
      title: string;
      category: MemoryCategory;
      content: string;
      keywords: readonly string[];
      importance: number;
    }>,
    options?: CompactionMergeBatchOptions,
  ): { mergedGroups: number; supersededCount: number; retiredCount: number } {
    if (
      options?.signal?.aborted ||
      !this.catalog.settings.enabled ||
      (options?.preCommitCheck && !options.preCommitCheck())
    ) {
      return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
    }
    const checkNormalizedScope = normalizeMemoryScope(scope);
    const scopeAllowedInLock =
      resolveScopePolicies({
        availableScopes: [checkNormalizedScope],
        policies: this.catalog.scopePolicies,
      }).scopes.length > 0;
    if (!scopeAllowedInLock) {
      return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
    }

    const sourceAgentId = options?.sourceAgentId ?? "scheduled-compactor";
    return this.runAtomicStoreTransaction(() => {
      const normalizedScope = normalizeMemoryScope(scope);
      const targetScopeKey = memoryScopeKey(normalizedScope);
      const ts = nowIso();
      let mergedGroups = 0;
      let supersededCount = 0;
      let retiredCount = 0;
      let touchedGlobal = false;
      const consumedIds = new Set<string>();

      for (const group of merges) {
        const cleanTitle = group.title.trim();
        const cleanContent = group.content.trim();
        if (!cleanTitle || !cleanContent) continue;

        const requestedSourceIds = uniqueStrings(group.sourceIds);
        if (
          requestedSourceIds.length < 2 ||
          requestedSourceIds.some((id) => consumedIds.has(id))
        ) {
          continue;
        }

        const sourceEntries: MemoryCatalogDetail[] = [];
        let groupValid = true;
        for (const id of requestedSourceIds) {
          const entry = this.catalog.details.find((d) => d.id === id);
          if (
            !entry ||
            effectiveMemoryStatus(entry) !== "active" ||
            memoryScopeKey(entry.scope) !== targetScopeKey
          ) {
            groupValid = false;
            break;
          }
          if (options?.expectedVersions) {
            const expected = options.expectedVersions.get(id);
            if (!expected || entry.updatedAt !== expected.updatedAt) {
              groupValid = false;
              break;
            }
            const currentBody = this.readDetailContent(entry.id) ?? "";
            const currentDigest = createHash("sha256")
              .update(currentBody, "utf8")
              .digest("hex");
            if (currentDigest !== expected.contentDigest) {
              groupValid = false;
              break;
            }
          }
          sourceEntries.push(entry);
        }
        if (!groupValid || sourceEntries.length !== requestedSourceIds.length) {
          continue;
        }

        // Preserve validUntil semantics: never mix temporary (`validUntil !== null`) and permanent (`validUntil === null`) entries!
        const nonNullDeadlines = sourceEntries
          .map((s) => s.validUntil)
          .filter((v): v is string => typeof v === "string" && v.length > 0);
        if (nonNullDeadlines.length > 0 && nonNullDeadlines.length !== sourceEntries.length) {
          continue;
        }
        const mergedValidUntil =
          nonNullDeadlines.length > 0
            ? [...nonNullDeadlines].sort(
                (a, b) => new Date(a).getTime() - new Date(b).getTime(),
              )[0]!
            : null;

        let totalUseCount = 0;
        let totalHelpful = 0;
        let totalUnhelpful = 0;
        let maxConfidence = 0.85;
        let allExplicit = sourceEntries.length > 0;
        let lastUsedAtMax: string | null = null;
        const allAgents: string[] = [];
        const allRefs: MemorySourceRef[] = [];
        const allKeywords: string[] = [...group.keywords];
        if (new Set(sourceEntries.map((s) => Boolean(s.hostOnly))).size > 1) continue;
        if (new Set(sourceEntries.map((s) => s.appliesToHostId ?? "")).size > 1) continue;
        if (new Set(sourceEntries.map((s) => s.syncProjectKey)).size > 1) continue;
        const isHostOnly = Boolean(sourceEntries[0]?.hostOnly);
        const inheritedAppliesToHostId = sourceEntries[0]?.appliesToHostId;
        if (inheritedAppliesToHostId && inheritedAppliesToHostId !== this.catalog.hostId) {
          continue;
        }
        // Hosts assign different local IDs. Derive the shared identity from the same source
        // revisions before changing their versions. The normal version order picks one summary.
        const revisions = sourceEntries
          .map((s) => {
            const origin = s.syncOrigin ?? { hostId: this.catalog.hostId, memoryId: s.id };
            const version = sharedVersion(s, this.catalog.hostId);
            return JSON.stringify([
              origin.hostId,
              origin.memoryId,
              version.counter,
              version.replicaId,
            ]);
          })
          .sort();
        const mergeOrigin = {
          hostId: "compaction-v1",
          memoryId: createHash("sha256").update(JSON.stringify(revisions)).digest("hex"),
        };

        for (const src of sourceEntries) {
          src.status = "superseded";
          src.updatedAt = ts;
          src.syncVersion = this.nextHostSyncVersionUnlocked();
          consumedIds.add(src.id);
          supersededCount += 1;
          if (src.scope.type === "global") touchedGlobal = true;

          totalUseCount += src.useCount;
          totalHelpful += src.helpfulCount;
          totalUnhelpful += src.unhelpfulCount;
          maxConfidence = Math.max(maxConfidence, src.confidence);
          if (src.origin !== "explicit") allExplicit = false;
          if (src.lastUsedAt && (!lastUsedAtMax || src.lastUsedAt > lastUsedAtMax)) {
            lastUsedAtMax = src.lastUsedAt;
          }
          allAgents.push(...src.sourceAgentIds);
          allRefs.push(...src.sourceRefs);
          allKeywords.push(...src.keywords);
        }

        const newId = this.generateNonCollidingId();
        const inheritedProjectKey =
          normalizedScope.type === "project" ? sourceEntries[0]?.syncProjectKey : undefined;
        const mergedEntry: MemoryCatalogDetail = {
          id: newId,
          title: cleanTitle,
          category: group.category,
          keywords: uniqueStrings(allKeywords).slice(0, 12),
          confidence: maxConfidence,
          sourceAgentIds: uniqueStrings([...allAgents, sourceAgentId]),
          createdAt: ts,
          updatedAt: ts,
          contentUpdatedAt: ts,
          lastAccessedAt: lastUsedAtMax,
          scope: normalizedScope,
          origin: allExplicit ? "explicit" : "automatic",
          status: "active",
          importance: Math.max(0, Math.min(1, group.importance)),
          sourceRefs: uniqueSourceRefs([...allRefs, { agentId: sourceAgentId, timestamp: ts }]),
          validFrom: ts,
          validUntil: mergedValidUntil,
          supersedes: sourceEntries.map((s) => s.id),
          useCount: totalUseCount,
          helpfulCount: totalHelpful,
          unhelpfulCount: totalUnhelpful,
          lastUsedAt: lastUsedAtMax,
          sensitive: sourceEntries.some((s) => s.sensitive),
          ...(isHostOnly ? { hostOnly: true } : {}),
          ...(inheritedAppliesToHostId ? { appliesToHostId: inheritedAppliesToHostId } : {}),
          encrypted: this.catalog.settings.encryptAtRest,
          syncOrigin: isHostOnly ? { hostId: this.catalog.hostId, memoryId: newId } : mergeOrigin,
          syncVersion: this.nextHostSyncVersionUnlocked(),
          ...(inheritedProjectKey ? { syncProjectKey: inheritedProjectKey } : {}),
        };
        this.writeNewDetailContent(newId, cleanContent, this.catalog.settings.encryptAtRest);
        this.catalog.details.push(mergedEntry);
        if (normalizedScope.type === "global") touchedGlobal = true;
        mergedGroups += 1;
      }

      for (const retirement of options?.retirements ?? []) {
        const id = retirement.id.trim();
        if (!id || consumedIds.has(id)) continue;
        const entry = this.catalog.details.find((d) => d.id === id);
        if (
          !entry ||
          effectiveMemoryStatus(entry) !== "active" ||
          memoryScopeKey(entry.scope) !== targetScopeKey ||
          entry.origin !== "automatic" ||
          (entry.appliesToHostId && entry.appliesToHostId !== this.catalog.hostId)
        ) {
          continue;
        }
        if (options?.expectedVersions) {
          const expected = options.expectedVersions.get(id);
          if (!expected || entry.updatedAt !== expected.updatedAt) {
            continue;
          }
          const currentBody = this.readDetailContent(entry.id) ?? "";
          const currentDigest = createHash("sha256")
            .update(currentBody, "utf8")
            .digest("hex");
          if (currentDigest !== expected.contentDigest) {
            continue;
          }
        }
        entry.status = "expired";
        delete entry.locallyExpired;
        entry.updatedAt = ts;
        entry.syncVersion = this.nextHostSyncVersionUnlocked();
        consumedIds.add(entry.id);
        retiredCount += 1;
        if (entry.scope.type === "global") touchedGlobal = true;
      }

      if (mergedGroups > 0 || retiredCount > 0) {
        if (touchedGlobal) {
          this.refreshSummaryIndex();
        }
        this.saveCatalog();
      }
      return { mergedGroups, supersededCount, retiredCount };
    });
  }

  applyCompactedMergeBatch(
    scope: MemoryScope,
    merges: ReadonlyArray<{
      sourceIds: readonly string[];
      title: string;
      category: MemoryCategory;
      content: string;
      keywords: readonly string[];
      importance: number;
    }>,
    sourceAgentIdOrOptions?: string | CompactionMergeBatchOptions,
  ): { mergedGroups: number; supersededCount: number; retiredCount: number } {
    this.ensureFreshReadOnly();
    if (!this.catalog.settings.enabled) {
      return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
    }
    const opts: CompactionMergeBatchOptions =
      typeof sourceAgentIdOrOptions === "string"
        ? { sourceAgentId: sourceAgentIdOrOptions }
        : (sourceAgentIdOrOptions ?? {});
    try {
      return withStoreLockSync(
        this.rootPath,
        () => {
          this.reloadFromDiskForWrite();
          return this.applyCompactedMergeBatchUnlocked(scope, merges, opts);
        },
        {
          preAcquireCheck: () => {
            this.ensureFreshReadOnly();
            if (!this.catalog.settings.enabled) {
              throw new Error("__STORE_DISABLED__");
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof Error && err.message === "__STORE_DISABLED__") {
        return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
      }
      throw err;
    }
  }

  async applyCompactedMergeBatchAsync(
    scope: MemoryScope,
    merges: ReadonlyArray<{
      sourceIds: readonly string[];
      title: string;
      category: MemoryCategory;
      content: string;
      keywords: readonly string[];
      importance: number;
    }>,
    sourceAgentIdOrOptions?: string | CompactionMergeBatchOptions,
  ): Promise<{ mergedGroups: number; supersededCount: number; retiredCount: number }> {
    const opts: CompactionMergeBatchOptions =
      typeof sourceAgentIdOrOptions === "string"
        ? { sourceAgentId: sourceAgentIdOrOptions }
        : (sourceAgentIdOrOptions ?? {});
    if (opts.signal?.aborted) {
      return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
    }
    this.ensureFreshReadOnly();
    if (!this.catalog.settings.enabled) {
      return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
    }
    try {
      return await this.runWithLockAsync(
        () => {
          if (opts.signal?.aborted) {
            return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
          }
          this.reloadForWriteUnderActiveLock();
          return this.applyCompactedMergeBatchUnlocked(scope, merges, opts);
        },
        {
          signal: opts.signal,
          skipInitialReload: true,
          preAcquireCheck: () => {
            this.ensureFreshReadOnly();
            if (!this.catalog.settings.enabled) {
              throw new Error("__STORE_DISABLED__");
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof Error && err.message === "__STORE_DISABLED__") {
        return { mergedGroups: 0, supersededCount: 0, retiredCount: 0 };
      }
      throw err;
    }
  }

  exportPlaintext(): MemoryExportPayload {
    return this.readConsistentSnapshot(() => {
      const details = this.catalog.details.flatMap((entry) => {
        const materialized = this.materializeDetail(entry);
        if (!materialized) return [];
        const { contentFile: _ignoredContentFile, ...entryWithoutContentFile } = entry;
        return [
          {
            ...entryWithoutContentFile,
            encrypted: false,
            content: materialized.content,
          },
        ];
      });
      return {
        version: 2,
        exportedAt: nowIso(),
        hostId: this.catalog.hostId,
        summary: this.readSummarySafe(),
        details,
        policies: [...this.catalog.policies],
        scopePolicies: [...this.catalog.scopePolicies],
      };
    });
  }

  importPlaintext(rawPayload: unknown, mode: "merge" | "replace" = "merge"): MemoryState {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      const payload = MemoryExportSchema.parse(rawPayload);

      if (mode === "merge") {
        const snapshot: MemorySyncSnapshot = {
          version: 2,
          sourceHostId: payload.hostId,
          capturedAt: payload.exportedAt,
          summary: payload.summary,
          details: payload.details.map((item) => ({
            ...item,
            scope: normalizeMemoryScope(item.scope),
            syncOrigin: item.syncOrigin ?? { hostId: payload.hostId, memoryId: item.id },
          })),
          policies: payload.policies,
          scopePolicies: payload.scopePolicies,
        };
        return this.mergeSyncSnapshot(snapshot);
      }

      return this.runAtomicStoreTransaction(() => {
        const prevEntries = [...this.catalog.details];
        const prevPathsLower = new Set(
          prevEntries.flatMap((d) => [
            this.entryPrimaryPath(d).toLowerCase(),
            this.defaultDetailPath(d.id).toLowerCase(),
            this.legacyDetailPath(d.id).toLowerCase(),
          ]),
        );

        const idRemap = new Map<string, string>();
        const seenIdsLower = new Set<string>();
        const seenPathsLower = new Set<string>();

        for (const item of payload.details) {
          const candidatePathLower = this.defaultDetailPath(item.id).toLowerCase();
          const collidesWithPrev = prevPathsLower.has(candidatePathLower);
          const collidesInBatch =
            seenIdsLower.has(item.id.toLowerCase()) || seenPathsLower.has(candidatePathLower);
          let localId = collidesWithPrev || collidesInBatch ? generateUniqueMemoryId() : item.id;
          while (
            seenIdsLower.has(localId.toLowerCase()) ||
            seenPathsLower.has(this.defaultDetailPath(localId).toLowerCase()) ||
            prevPathsLower.has(this.defaultDetailPath(localId).toLowerCase())
          ) {
            localId = generateUniqueMemoryId();
          }
          idRemap.set(item.id, localId);
          seenIdsLower.add(localId.toLowerCase());
          seenPathsLower.add(this.defaultDetailPath(localId).toLowerCase());
        }

        const nextDetails: MemoryCatalogDetail[] = [];
        for (const item of payload.details) {
          const normalizedScope = normalizeMemoryScope(item.scope);
          const localId = idRemap.get(item.id)!;

          this.writeNewDetailContent(localId, item.content, this.catalog.settings.encryptAtRest);

          const remappedSupersedes = uniqueStrings(
            item.supersedes.map((oldId) => idRemap.get(oldId) ?? oldId),
          );

          nextDetails.push({
            id: localId,
            title: item.title.trim(),
            category: item.category,
            keywords: uniqueStrings(item.keywords),
            confidence: item.confidence,
            sourceAgentIds: uniqueStrings(item.sourceAgentIds),
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            lastAccessedAt: item.lastAccessedAt,
            scope: normalizedScope,
            origin: item.origin,
            status: item.status,
            importance: item.importance,
            sourceRefs: uniqueSourceRefs(item.sourceRefs),
            validFrom: item.validFrom,
            validUntil: item.validUntil,
            supersedes: remappedSupersedes,
            useCount: item.useCount,
            helpfulCount: item.helpfulCount,
            unhelpfulCount: item.unhelpfulCount,
            lastUsedAt: item.lastUsedAt,
            sensitive: item.sensitive,
            ...(item.hostOnly ? { hostOnly: true } : {}),
            ...(item.appliesToHostId ? { appliesToHostId: item.appliesToHostId } : {}),
            encrypted: this.catalog.settings.encryptAtRest,
            syncOrigin: item.syncOrigin ?? { hostId: payload.hostId, memoryId: item.id },
          });
        }

        const nextCatalog: MemoryCatalog = CatalogSchema.parse({
          ...this.catalog,
          details: nextDetails,
          policies: payload.policies,
          scopePolicies: payload.scopePolicies.map((p) => ({
            ...p,
            scope: normalizeMemoryScope(p.scope),
          })),
          recentUsages: [],
        });

        this.catalog = nextCatalog;
        this.writeSummary(payload.summary);

        const activePathsLower = new Set(
          this.catalog.details.map((d) => this.entryPrimaryPath(d).toLowerCase()),
        );
        for (const oldEntry of prevEntries) {
          for (const candidatePath of [
            this.entryPrimaryPath(oldEntry),
            this.defaultDetailPath(oldEntry.id),
            this.legacyDetailPath(oldEntry.id),
          ]) {
            if (!activePathsLower.has(candidatePath.toLowerCase())) {
              this.schedulePostCommitDelete(candidatePath);
            }
          }
        }

        this.saveCatalog();
        return this.buildStateSnapshot();
      });
    });
  }

  private ensureHostSyncStateUnlocked(): CatalogHostSyncState {
    if (!this.catalog.hostSyncState) {
      this.catalog.hostSyncState = {
        replicaId: randomUUID(),
        clock: 0,
        outboundSeq: 0,
        peerMaxInboundSeq: {},
        deletionTombstones: {},
        localSuppressedVersions: {},
        retirements: {},
      };
    }
    return this.catalog.hostSyncState;
  }

  private nextHostSyncVersionUnlocked(): MemorySyncVersion {
    const hs = this.ensureHostSyncStateUnlocked();
    hs.clock = Math.max(1, hs.clock) + 1;
    return {
      counter: hs.clock,
      replicaId: hs.replicaId,
    };
  }

  private recordHostSyncDeletionTombstoneUnlocked(
    origin: { hostId: string; memoryId: string },
    deletedAt: string,
  ): void {
    const hs = this.ensureHostSyncStateUnlocked();
    const key = memorySyncOriginKey(origin);
    hs.deletionTombstones[key] = {
      syncOrigin: origin,
      deletedAt,
      deletedBy: hs.replicaId,
    };
    delete hs.localSuppressedVersions[key];
    delete hs.retirements[key];
  }

  getHostSyncReplicaId(): string {
    this.ensureFreshReadOnly();
    return this.catalog.hostSyncState?.replicaId ?? this.catalog.hostId;
  }

  ensureHostSyncReplicaId(): string {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      if (this.catalog.hostSyncState?.replicaId) {
        return this.catalog.hostSyncState.replicaId;
      }
      return this.runAtomicStoreTransaction(() => {
        const hs = this.ensureHostSyncStateUnlocked();
        this.saveCatalog();
        return hs.replicaId;
      });
    });
  }

  allocateHostSyncOutboundSeq(): { replicaId: string; sequence: number } {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return this.runAtomicStoreTransaction(() => {
        const hs = this.ensureHostSyncStateUnlocked();
        hs.outboundSeq += 1;
        this.saveCatalog();
        return { replicaId: hs.replicaId, sequence: hs.outboundSeq };
      });
    });
  }

  buildHostSyncOutboundPayload(projectKeyById: ReadonlyMap<string, string>): {
    replicaId: string;
    payload: HostSyncPayloadV3;
    skippedLocalProjectMemories: number;
    excludedSensitiveCount: number;
  } {
    return this.readConsistentSnapshot(() => {
      const hs = this.catalog.hostSyncState;
      const replicaId = hs?.replicaId ?? this.catalog.hostId;
      const details = this.catalog.details.flatMap((entry) => {
        const materialized = this.materializeDetail(entry);
        return materialized ? [materialized] : [];
      });
      const built = buildOutboundHostSyncPayload({
        replicaId,
        hostId: this.catalog.hostId,
        details,
        deletionTombstones: hs?.deletionTombstones ?? {},
        retirements: hs?.retirements ?? {},
        projectKeyById,
        capturedAt: nowIso(),
      });
      return {
        replicaId,
        payload: built.payload,
        skippedLocalProjectMemories: built.skippedLocalProjectMemories,
        excludedSensitiveCount: built.excludedSensitiveCount,
      };
    });
  }

  applyHostSyncIncomingPayload(input: {
    senderReplicaId: string;
    sequence: number;
    incoming: HostSyncPayloadV3;
    projectIdsByKey: ReadonlyMap<string, readonly string[]>;
    projectKeyById: ReadonlyMap<string, string>;
    checkInboundReplay: boolean;
  }): {
    importedCount: number;
    updatedCount: number;
    deletedCount: number;
    skippedUnmatchedProjects: number;
    skippedAmbiguousProjects: number;
    excludedSensitiveCount: number;
    changed: boolean;
    state: MemoryState;
    skippedLocalProjectMemories: number;
    outboundPayload: HostSyncPayloadV3;
    localReplicaId: string;
  } {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return this.runAtomicStoreTransaction(() => {
        const hs = this.ensureHostSyncStateUnlocked();
        if (input.senderReplicaId === hs.replicaId) {
          throw new Error("Refused self-sync: peer has the same replicaId as this host.");
        }

        if (input.checkInboundReplay) {
          const prevSeq = hs.peerMaxInboundSeq[input.senderReplicaId] ?? 0;
          if (input.sequence <= prevSeq) {
            throw new Error(
              `Replay rejected for peer "${input.senderReplicaId}": sequence ${input.sequence} <= ${prevSeq}.`,
            );
          }
          hs.peerMaxInboundSeq[input.senderReplicaId] = input.sequence;
        }

        const materializedLocal = this.catalog.details.flatMap((entry) => {
          const m = this.materializeDetail(entry);
          return m ? [m] : [];
        });

        const plan = planHostSyncMerge({
          localReplicaId: hs.replicaId,
          localHostId: this.catalog.hostId,
          localClock: hs.clock,
          localDetails: materializedLocal,
          localDeletionTombstones: hs.deletionTombstones,
          localSuppressedVersions: hs.localSuppressedVersions,
          localRetirements: hs.retirements,
          incoming: input.incoming,
          projectIdsByKey: input.projectIdsByKey,
        });

        hs.clock = plan.nextClock;
        hs.deletionTombstones = plan.nextDeletionTombstones;
        hs.localSuppressedVersions = plan.nextSuppressedVersions;
        hs.retirements = plan.nextRetirements;

        let touchedGlobal = false;
        let mutated = false;

        // 1. Delete local entries hit by cross-host tombstones
        if (plan.deleteLocalIds.length > 0) {
          const toDelete = new Set(plan.deleteLocalIds);
          const remaining: MemoryCatalogDetail[] = [];
          const removed: MemoryCatalogDetail[] = [];
          for (const entry of this.catalog.details) {
            if (toDelete.has(entry.id)) {
              if (entry.scope.type === "global") touchedGlobal = true;
              removed.push(entry);
            } else {
              remaining.push(entry);
            }
          }
          const stillReferencedLower = new Set(
            remaining.map((entry) => this.effectiveDiskPathForEntry(entry).toLowerCase()),
          );
          for (const entry of removed) {
            for (const candidatePath of [
              this.entryPrimaryPath(entry),
              this.defaultDetailPath(entry.id),
              this.legacyDetailPath(entry.id),
            ]) {
              if (!stillReferencedLower.has(candidatePath.toLowerCase())) {
                this.schedulePostCommitDelete(candidatePath);
              }
            }
          }
          this.catalog.details = remaining;
          mutated = true;
        }

        for (const { id, record } of plan.retire) {
          const target = this.catalog.details.find((d) => d.id === id)!;
          target.status = "superseded";
          delete target.locallyExpired;
          target.syncVersion = record.version;
          target.updatedAt = record.updatedAt;
          if (target.scope.type === "global") touchedGlobal = true;
          mutated = true;
        }

        // 2. Apply updates to existing entries
        for (const upd of plan.updates) {
          const target = this.catalog.details.find((d) => d.id === upd.localId);
          if (!target) continue;
          const prevWasGlobal = target.scope.type === "global";
          target.useCount = upd.mergedUseCount;
          target.helpfulCount = upd.mergedHelpfulCount;
          target.unhelpfulCount = upd.mergedUnhelpfulCount;
          target.lastConfirmedAt = upd.mergedLastConfirmedAt;
          target.syncVersion = upd.mergedVersion;
          if (upd.syncProjectKey) {
            target.syncProjectKey = upd.syncProjectKey;
          }
          if (upd.incomingWinsContent) {
            target.title = upd.detail.title;
            target.category = upd.detail.category;
            target.keywords = uniqueStrings(upd.detail.keywords).slice(0, 12);
            target.origin = upd.detail.origin;
            target.status = upd.detail.status;
            delete target.locallyExpired;
            target.importance = upd.detail.importance;
            target.confidence = upd.detail.confidence;
            target.updatedAt = upd.detail.updatedAt;
            target.contentUpdatedAt = upd.detail.contentUpdatedAt;
            target.validFrom = upd.detail.validFrom;
            target.validUntil = upd.detail.validUntil;
            target.scope = upd.scope;
            if (upd.detail.appliesToHostId) {
              target.appliesToHostId = upd.detail.appliesToHostId;
            } else {
              delete target.appliesToHostId;
            }
            this.rotateAndWriteDetailContent(
              target,
              upd.detail.content,
              this.catalog.settings.encryptAtRest,
            );
          }
          if (prevWasGlobal || target.scope.type === "global") touchedGlobal = true;
          mutated = true;
        }

        // 3. Create newly synced entries
        for (const cr of plan.creates) {
          const localId = this.generateNonCollidingId();
          const created: MemoryCatalogDetail = {
            id: localId,
            title: cr.detail.title,
            category: cr.detail.category,
            keywords: uniqueStrings(cr.detail.keywords).slice(0, 12),
            confidence: cr.detail.confidence,
            sourceAgentIds: [`host-sync:${input.senderReplicaId.slice(0, 8)}`],
            createdAt: cr.detail.createdAt,
            updatedAt: cr.detail.updatedAt,
            contentUpdatedAt: cr.detail.contentUpdatedAt,
            lastAccessedAt: null,
            lastConfirmedAt: cr.detail.lastConfirmedAt,
            scope: cr.scope,
            origin: cr.detail.origin,
            status: cr.detail.status,
            importance: cr.detail.importance,
            sourceRefs: [],
            validFrom: cr.detail.validFrom,
            validUntil: cr.detail.validUntil,
            supersedes: [],
            useCount: cr.detail.useCount,
            helpfulCount: cr.detail.helpfulCount,
            unhelpfulCount: cr.detail.unhelpfulCount,
            lastUsedAt: null,
            sensitive: false,
            ...(cr.detail.appliesToHostId ? { appliesToHostId: cr.detail.appliesToHostId } : {}),
            encrypted: this.catalog.settings.encryptAtRest,
            syncOrigin: cr.syncOrigin,
            syncVersion: cr.version,
            ...(cr.syncProjectKey ? { syncProjectKey: cr.syncProjectKey } : {}),
          };
          this.writeNewDetailContent(
            localId,
            cr.detail.content,
            this.catalog.settings.encryptAtRest,
          );
          this.catalog.details.push(created);
          if (cr.scope.type === "global") touchedGlobal = true;
          mutated = true;
        }

        if (touchedGlobal) {
          this.refreshSummaryIndex();
        }
        this.saveCatalog();

        const nextState = this.buildStateSnapshot();
        const outboundBuilt = buildOutboundHostSyncPayload({
          replicaId: hs.replicaId,
          hostId: this.catalog.hostId,
          details: nextState.details,
          deletionTombstones: hs.deletionTombstones,
          retirements: hs.retirements,
          projectKeyById: input.projectKeyById,
          capturedAt: nowIso(),
        });

        return {
          importedCount: plan.creates.length,
          updatedCount: plan.updates.length + plan.retire.length,
          deletedCount: plan.deleteLocalIds.length,
          skippedUnmatchedProjects: plan.skippedUnmatchedProjects,
          skippedAmbiguousProjects: plan.skippedAmbiguousProjects,
          excludedSensitiveCount:
            plan.excludedSensitiveCount + outboundBuilt.excludedSensitiveCount,
          changed: mutated,
          state: nextState,
          skippedLocalProjectMemories: outboundBuilt.skippedLocalProjectMemories,
          outboundPayload: outboundBuilt.payload,
          localReplicaId: hs.replicaId,
        };
      });
    });
  }

  getSyncSnapshot(): MemorySyncSnapshot {
    return this.readConsistentSnapshot(() => {
      const details: MemorySyncDetail[] = this.catalog.details.flatMap((entry) => {
        if (entry.hostOnly) return [];
        const materialized = this.materializeDetail(entry);
        if (!materialized) return [];
        const { contentFile: _ignoredContentFile, ...entryWithoutContentFile } = entry;
        return [
          {
            ...entryWithoutContentFile,
            scope: normalizeMemoryScope(entry.scope),
            content: materialized.content,
            syncOrigin: entry.syncOrigin ?? { hostId: this.catalog.hostId, memoryId: entry.id },
          },
        ];
      });
      return MemorySyncSnapshotSchema.parse({
        version: 2,
        sourceHostId: this.catalog.hostId,
        capturedAt: nowIso(),
        summary: this.readSummarySafe(),
        details,
        policies: [...this.catalog.policies],
        scopePolicies: [...this.catalog.scopePolicies],
      });
    });
  }

  mergeSyncSnapshot(rawSnapshot: MemorySyncSnapshot): MemoryState {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return this.runAtomicStoreTransaction(() => {
        const snapshot = MemorySyncSnapshotSchema.parse(rawSnapshot);

        const localSummary = this.readSummarySafe();
        this.writeSummary(mergeMemorySyncSummaries(localSummary, snapshot.summary));

      this.catalog.policies = mergeMemorySyncPolicies(this.catalog.policies, snapshot.policies);
      this.catalog.scopePolicies = mergeMemorySyncScopePolicies(
        this.catalog.scopePolicies,
        snapshot.scopePolicies,
      );

      const byOrigin = new Map<string, number>();
      for (let i = 0; i < this.catalog.details.length; i += 1) {
        const entry = this.catalog.details[i]!;
        const origin = entry.syncOrigin ?? { hostId: this.catalog.hostId, memoryId: entry.id };
        entry.syncOrigin = origin;
        byOrigin.set(memorySyncOriginKey(origin), i);
      }

      const mergeIdRemap = new Map<string, string>();
      const reservedIdsLower = new Set(this.catalog.details.map((d) => d.id.toLowerCase()));
      const reservedPathsLower = new Set(
        this.catalog.details.flatMap((d) => [
          this.entryPrimaryPath(d).toLowerCase(),
          this.defaultDetailPath(d.id).toLowerCase(),
          this.legacyDetailPath(d.id).toLowerCase(),
        ]),
      );
      for (const incoming of snapshot.details) {
        const originKey = memorySyncOriginKey(incoming.syncOrigin);
        const existingIndex = byOrigin.get(originKey);
        if (existingIndex !== undefined) {
          mergeIdRemap.set(incoming.id, this.catalog.details[existingIndex]!.id);
          continue;
        }
        const incomingPathLower = this.detailPath(incoming.id).toLowerCase();
        const collision =
          reservedIdsLower.has(incoming.id.toLowerCase()) ||
          reservedPathsLower.has(incomingPathLower);
        let localId = collision ? generateUniqueMemoryId() : incoming.id;
        while (
          reservedIdsLower.has(localId.toLowerCase()) ||
          reservedPathsLower.has(this.detailPath(localId).toLowerCase())
        ) {
          localId = generateUniqueMemoryId();
        }
        mergeIdRemap.set(incoming.id, localId);
        reservedIdsLower.add(localId.toLowerCase());
        reservedPathsLower.add(this.detailPath(localId).toLowerCase());
      }

      for (const incoming of snapshot.details) {
        const originKey = memorySyncOriginKey(incoming.syncOrigin);
        const normalizedScope = normalizeMemoryScope(incoming.scope);
        const existingIndex = byOrigin.get(originKey);
        const remappedSupersedes = uniqueStrings(
          incoming.supersedes.map((oldId) => mergeIdRemap.get(oldId) ?? oldId),
        );

        if (existingIndex === undefined) {
          const tombstoneAt = this.catalog.purgedSyncTombstones?.[originKey];
          if (tombstoneAt && incoming.updatedAt <= tombstoneAt) {
            continue;
          }
          if (tombstoneAt && this.catalog.purgedSyncTombstones) {
            delete this.catalog.purgedSyncTombstones[originKey];
          }
          const localId = mergeIdRemap.get(incoming.id) ?? incoming.id;
          const nextEntry: MemoryCatalogDetail = {
            id: localId,
            title: incoming.title.trim(),
            category: incoming.category,
            keywords: uniqueStrings(incoming.keywords),
            confidence: incoming.confidence,
            sourceAgentIds: uniqueStrings(incoming.sourceAgentIds),
            createdAt: incoming.createdAt,
            updatedAt: incoming.updatedAt,
            lastAccessedAt: incoming.lastAccessedAt,
            scope: normalizedScope,
            origin: incoming.origin,
            status: incoming.status,
            importance: incoming.importance,
            sourceRefs: uniqueSourceRefs(incoming.sourceRefs),
            validFrom: incoming.validFrom,
            validUntil: incoming.validUntil,
            supersedes: remappedSupersedes,
            useCount: incoming.useCount,
            helpfulCount: incoming.helpfulCount,
            unhelpfulCount: incoming.unhelpfulCount,
            lastUsedAt: incoming.lastUsedAt,
            sensitive: incoming.sensitive,
            ...(incoming.hostOnly ? { hostOnly: true } : {}),
            ...(incoming.appliesToHostId ? { appliesToHostId: incoming.appliesToHostId } : {}),
            encrypted: this.catalog.settings.encryptAtRest,
            syncOrigin: incoming.syncOrigin,
          };
          this.writeDetailContent(localId, incoming.content, this.catalog.settings.encryptAtRest, {
            skipLegacyCleanup: true,
          });
          this.catalog.details.push(nextEntry);
          byOrigin.set(originKey, this.catalog.details.length - 1);
          continue;
        }

        const current = this.catalog.details[existingIndex]!;
        if (current.hostOnly) {
          continue;
        }
        const currentContent = this.readDetailContent(current.id) ?? "";
        const incomingWins = incomingMemoryVersionWins(
          {
            updatedAt: current.updatedAt,
            title: current.title,
            content: currentContent,
            status: current.status,
          },
          {
            updatedAt: incoming.updatedAt,
            title: incoming.title,
            content: incoming.content,
            status: incoming.status,
          },
        );

        const mergedKeywords = uniqueStrings([...current.keywords, ...incoming.keywords]);
        const mergedSourceRefs = uniqueSourceRefs([...current.sourceRefs, ...incoming.sourceRefs]);
        const mergedAgents = uniqueStrings([...current.sourceAgentIds, ...incoming.sourceAgentIds]);
        const mergedSupersedes = uniqueStrings([...current.supersedes, ...remappedSupersedes]);

        if (incomingWins) {
          current.title = incoming.title.trim();
          current.category = incoming.category;
          current.updatedAt = incoming.updatedAt;
          current.scope = normalizedScope;
          current.origin = incoming.origin;
          current.status = incoming.status;
          current.importance = incoming.importance;
          current.validFrom = incoming.validFrom;
          current.validUntil = incoming.validUntil;
          current.sensitive = incoming.sensitive;
          if (incoming.hostOnly) current.hostOnly = true;
          if (incoming.appliesToHostId) {
            current.appliesToHostId = incoming.appliesToHostId;
          } else {
            delete current.appliesToHostId;
          }
          this.rotateAndWriteDetailContent(
            current,
            incoming.content,
            this.catalog.settings.encryptAtRest,
          );
        } else {
          if (incoming.hostOnly) current.hostOnly = true;
          current.encrypted = this.catalog.settings.encryptAtRest;
        }
        current.keywords = mergedKeywords;
        current.sourceRefs = mergedSourceRefs;
        current.sourceAgentIds = mergedAgents;
        current.supersedes = mergedSupersedes;
        current.confidence = Math.max(current.confidence, incoming.confidence);
        current.useCount = Math.max(current.useCount, incoming.useCount);
        current.helpfulCount = Math.max(current.helpfulCount, incoming.helpfulCount);
        current.unhelpfulCount = Math.max(current.unhelpfulCount, incoming.unhelpfulCount);
      }

        this.refreshSummaryIndex();
        this.saveCatalog();
        return this.buildStateSnapshot();
      });
    });
  }

  clear(): MemoryState {
    return withStoreLockSync(this.rootPath, () => {
      this.reloadFromDiskForWrite();
      return this.runAtomicStoreTransaction(() => {
        for (const entry of this.catalog.details) {
          this.schedulePostCommitDelete(this.entryPrimaryPath(entry));
          this.schedulePostCommitDelete(this.defaultDetailPath(entry.id));
          this.schedulePostCommitDelete(this.legacyDetailPath(entry.id));
        }
        this.writeSummary("");
        this.catalog.details = [];
        this.catalog.recentUsages = [];
        this.catalog.lastExtractedAt = null;
        this.catalog.lastExtractionError = null;
        this.saveCatalog();
        return this.buildStateSnapshot();
      });
    });
  }

  private generateNonCollidingId(): string {
    const usedIdsLower = new Set(this.catalog.details.map((d) => d.id.toLowerCase()));
    const usedPathsLower = new Set(
      this.catalog.details.flatMap((d) => [
        this.entryPrimaryPath(d).toLowerCase(),
        this.defaultDetailPath(d.id).toLowerCase(),
      ]),
    );
    while (true) {
      const candidate = generateUniqueMemoryId();
      const candidateDefaultLower = this.defaultDetailPath(candidate).toLowerCase();
      if (
        !usedIdsLower.has(candidate.toLowerCase()) &&
        !usedPathsLower.has(candidateDefaultLower)
      ) {
        return candidate;
      }
    }
  }

  private consolidateInternal(
    ts: string,
    nowMs = Date.now(),
  ): { expiredCount: number; evictedCount: number; purgedCount: number } {
    const settings = normalizeMemorySettings(this.catalog.settings);
    if (!settings.enabled) {
      return { expiredCount: 0, evictedCount: 0, purgedCount: 0 };
    }
    const retentionDays = settings.retentionDays;
    const maxActiveMemories = settings.maxActiveMemories;
    const inactiveGraceDays = settings.inactiveGraceDays;

    let expiredCount = 0;
    let evictedCount = 0;
    let purgedCount = 0;
    let touchedGlobal = false;

    // 1. Idle TTL & explicit validUntil expiration (using max(updatedAt, lastUsedAt, lastAccessedAt) so queried memories stay alive!)
    for (const entry of this.catalog.details) {
      if (entry.status !== "active") continue;
      if (entry.validUntil) {
        const untilMs = new Date(entry.validUntil).getTime();
        if (Number.isFinite(untilMs) && untilMs <= nowMs) {
          entry.status = "expired";
          entry.updatedAt = ts;
          entry.syncVersion = this.nextHostSyncVersionUnlocked();
          expiredCount += 1;
          if (entry.scope.type === "global") touchedGlobal = true;
          continue;
        }
      }
      if (retentionDays > 0 && entry.origin === "automatic") {
        const effectiveRetentionDays =
          entry.scope.type === "workspace"
            ? Math.min(retentionDays, Math.max(7, Math.floor(retentionDays / 6)))
            : retentionDays;
        const lastActiveMs = memoryLastActiveMs(entry);
        if (lastActiveMs > 0 && nowMs - lastActiveMs >= effectiveRetentionDays * 86_400_000) {
          entry.status = "expired";
          entry.locallyExpired = true;
          entry.updatedAt = ts;
          expiredCount += 1;
          if (entry.scope.type === "global") touchedGlobal = true;
        }
      }
    }

    // 1.5. Deterministic exact-content deduplication within the same scope (never mutate another host's bound entries)
    const activeByScopeDigest = new Map<string, MemoryCatalogDetail[]>();
    for (const entry of this.catalog.details) {
      if (entry.status !== "active") continue;
      if (entry.appliesToHostId && entry.appliesToHostId !== this.catalog.hostId) continue;
      const body = this.readDetailContent(entry.id);
      if (body === null) continue;
      const normalizedBody = normalizeContent(body);
      if (!normalizedBody) continue;
      const digest = createHash("sha256").update(normalizedBody, "utf8").digest("hex");
      // Never fold private keywords or a different project binding into a shareable record.
      const shareable = isDetailShareableAcrossHosts({ ...entry, content: body });
      const key = JSON.stringify([
        memoryScopeKey(entry.scope),
        entry.syncProjectKey,
        entry.validUntil,
        Boolean(entry.hostOnly),
        entry.appliesToHostId ?? "",
        shareable,
        digest,
      ]);
      const bucket = activeByScopeDigest.get(key);
      if (bucket) {
        bucket.push(entry);
      } else {
        activeByScopeDigest.set(key, [entry]);
      }
    }
    for (const bucket of activeByScopeDigest.values()) {
      if (bucket.length < 2) continue;
      // Independently computed LRU scores can pick opposite winners and revive both copies.
      // Choose the same origin on both hosts, then roll up priority and usage below.
      const stableKey = (entry: MemoryCatalogDetail) =>
        memorySyncOriginKey(entry.syncOrigin ?? { hostId: this.catalog.hostId, memoryId: entry.id });
      bucket.sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
        const left = stableKey(a);
        const right = stableKey(b);
        return left === right ? 0 : left < right ? -1 : 1;
      });
      const keeper = bucket[0]!;
      let mergedAnyDup = false;
      for (let i = 1; i < bucket.length; i += 1) {
        const dup = bucket[i]!;
        dup.status = "superseded";
        dup.updatedAt = ts;
        dup.syncVersion = this.nextHostSyncVersionUnlocked();
        keeper.keywords = uniqueStrings([...keeper.keywords, ...dup.keywords]).slice(0, 12);
        keeper.sourceAgentIds = uniqueStrings([...keeper.sourceAgentIds, ...dup.sourceAgentIds]);
        keeper.importance = Math.max(keeper.importance, dup.importance);
        keeper.confidence = Math.max(keeper.confidence, dup.confidence);
        keeper.useCount += dup.useCount;
        keeper.helpfulCount += dup.helpfulCount;
        keeper.unhelpfulCount += dup.unhelpfulCount;
        if (dup.origin === "explicit") keeper.origin = "explicit";
        if (dup.scope.type === "global") touchedGlobal = true;
        mergedAnyDup = true;
      }
      if (mergedAnyDup) {
        keeper.syncVersion = this.nextHostSyncVersionUnlocked();
      }
    }

    // 2. Multi-dimensional Weighted-LRU capacity eviction when active memories exceed `maxActiveMemories`
    const activeEntries = this.catalog.details.filter((entry) => entry.status === "active");
    if (activeEntries.length > maxActiveMemories) {
      const excess = activeEntries.length - maxActiveMemories;
      const scored = activeEntries.map((entry) => ({
        entry,
        score: computeMemoryRetentionScore(entry, nowMs),
        lastActive: memoryLastActiveMs(entry),
      }));
      scored.sort((a, b) => a.score - b.score || a.lastActive - b.lastActive);
      for (let i = 0; i < excess && i < scored.length; i += 1) {
        const victim = scored[i]!.entry;
        victim.status = "expired";
        victim.locallyExpired = true;
        victim.updatedAt = ts;
        evictedCount += 1;
        if (victim.scope.type === "global") touchedGlobal = true;
      }
    }

    // 3. Physical Disk Garbage Collection: strictly honor `inactiveGraceDays` (never bypass a configured >0 grace period!)
    const inactiveEntries = this.catalog.details
      .filter((entry) => entry.status !== "active")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const purgeIds = new Set<string>();
    for (let idx = 0; idx < inactiveEntries.length; idx += 1) {
      const entry = inactiveEntries[idx]!;
      const updatedMs = new Date(entry.updatedAt).getTime();
      const ageMs = Number.isFinite(updatedMs) ? nowMs - updatedMs : Infinity;
      const pastGrace =
        inactiveGraceDays === 0 ? true : ageMs >= inactiveGraceDays * 86_400_000;
      if (pastGrace) {
        purgeIds.add(entry.id);
      }
    }

    if (purgeIds.size > 0) {
      const remaining: MemoryCatalogDetail[] = [];
      const purgedEntries: MemoryCatalogDetail[] = [];
      const nextTombstones: Record<string, string> = {
        ...(this.catalog.purgedSyncTombstones ?? {}),
      };
      for (const entry of this.catalog.details) {
        if (purgeIds.has(entry.id)) {
          if (entry.scope.type === "global") touchedGlobal = true;
          purgedEntries.push(entry);
          const origin = entry.syncOrigin ?? {
            hostId: this.catalog.hostId,
            memoryId: entry.id,
          };
          const originKey = memorySyncOriginKey(origin);
          const cutoffIso = entry.updatedAt > ts ? entry.updatedAt : ts;
          const prevTomb = nextTombstones[originKey];
          if (!prevTomb || cutoffIso > prevTomb) {
            nextTombstones[originKey] = cutoffIso;
          }
          // Record local GC suppression WITHOUT creating a cross-host deletion tombstone
          // so local LRU/TTL eviction never deletes memories on larger peer hosts!
          const hostSync = this.ensureHostSyncStateUnlocked();
          const version = sharedVersion(entry, this.catalog.hostId);
          hostSync.localSuppressedVersions[originKey] = version;
          if (
            (entry.status === "superseded" ||
              (entry.status === "expired" && !entry.locallyExpired)) &&
            entry.syncVersion &&
            (entry.scope.type === "global" || entry.scope.type === "project") &&
            !hostSync.deletionTombstones[originKey] &&
            !entry.sensitive &&
            !entry.hostOnly
          ) {
            hostSync.retirements[originKey] = {
              syncOrigin: origin,
              version,
              updatedAt: entry.updatedAt,
            };
          }
        } else {
          remaining.push(entry);
        }
      }
      this.catalog.purgedSyncTombstones = nextTombstones;
      const stillReferencedLower = new Set(
        remaining.map((entry) => this.effectiveDiskPathForEntry(entry).toLowerCase()),
      );
      let cancelledDeferredWrite = false;
      for (const entry of purgedEntries) {
        const stagedWrite = this.pendingDetailWritesInTx.get(entry.id);
        if (stagedWrite) {
          this.pendingDetailWritesInTx.delete(entry.id);
          if (this.activeTx) {
            const stagedLower = stagedWrite.path.toLowerCase();
            this.activeTx.postCommitDetailWrites =
              this.activeTx.postCommitDetailWrites.filter(
                (w) => w.targetPath.toLowerCase() !== stagedLower,
              );
            this.activeTx.createdPaths = this.activeTx.createdPaths.filter(
              (p) => p.toLowerCase() !== stagedLower,
            );
            cancelledDeferredWrite = true;
          }
        }
        for (const candidatePath of [
          this.entryPrimaryPath(entry),
          this.defaultDetailPath(entry.id),
          this.legacyDetailPath(entry.id),
        ]) {
          if (!stillReferencedLower.has(candidatePath.toLowerCase())) {
            this.schedulePostCommitDelete(candidatePath);
          }
        }
      }
      if (cancelledDeferredWrite) {
        this.flushTxJournal();
      }
      this.catalog.details = remaining;
      purgedCount = purgedEntries.length;
    }

    this.catalog.lastConsolidatedAt = ts;
    if (expiredCount > 0 || evictedCount > 0 || purgedCount > 0 || touchedGlobal) {
      this.refreshSummaryIndex();
    }
    return { expiredCount, evictedCount, purgedCount };
  }

  private findExistingIndex(
    input: ExtractedMemoryInput,
    title: string,
    content: string,
    scope: MemoryScope,
  ): number {
    const targetKey = memoryScopeKey(scope);
    const incomingAppliesTo = input.appliesToHostId?.trim() ?? "";
    const shareable = isDetailShareableAcrossHosts({
      title,
      content,
      keywords: input.keywords,
      sensitive: input.sensitive ?? false,
      hostOnly: input.hostOnly,
    });
    const matchesPrivacy = (entry: MemoryCatalogDetail, body = this.readDetailContent(entry.id)) =>
      body !== null &&
      Boolean(input.hostOnly) === Boolean(entry.hostOnly) &&
      (entry.appliesToHostId ?? "") === incomingAppliesTo &&
      shareable === isDetailShareableAcrossHosts({ ...entry, content: body });
    if (input.id) {
      const idx = this.catalog.details.findIndex(
        (entry) =>
          entry.id === input.id &&
          effectiveMemoryStatus(entry) === "active" &&
          memoryScopeKey(entry.scope) === targetKey &&
          matchesPrivacy(entry),
      );
      if (idx >= 0) return idx;
    }

    const normalizedIncoming = normalizeContent(content);
    const incomingDigest = normalizedIncoming
      ? createHash("sha256").update(normalizedIncoming, "utf8").digest("hex")
      : "";
    if (incomingDigest) {
      const sameContentIdx = this.catalog.details.findIndex((entry) => {
        if (effectiveMemoryStatus(entry) !== "active") return false;
        if (memoryScopeKey(entry.scope) !== targetKey) return false;
        const existingBody = this.readDetailContent(entry.id);
        if (existingBody === null) return false;
        const existingNorm = normalizeContent(existingBody);
        if (!existingNorm) return false;
        return (
          createHash("sha256").update(existingNorm, "utf8").digest("hex") === incomingDigest &&
          matchesPrivacy(entry, existingBody)
        );
      });
      if (sameContentIdx >= 0) return sameContentIdx;
    }

    return this.catalog.details.findIndex(
      (entry) =>
        effectiveMemoryStatus(entry) === "active" &&
        entry.category === input.category &&
        memoryScopeKey(entry.scope) === targetKey &&
        normalizeTopic(entry.title) === normalizeTopic(title) &&
        matchesPrivacy(entry),
    );
  }

  private entryPrimaryPath(entry: MemoryCatalogDetail): string {
    if (entry.contentFile) {
      return path.join(this.detailsDir, path.basename(entry.contentFile));
    }
    return this.defaultDetailPath(entry.id);
  }

  private effectiveDiskPathForEntry(entry: MemoryCatalogDetail): string {
    const primary = this.entryPrimaryPath(entry);
    if (entry.contentFile || existsSync(primary)) {
      return primary;
    }
    return this.legacyDetailPath(entry.id);
  }

  private materializeDetail(
    entry: MemoryCatalogDetail,
    options?: { throwOnCorrupt?: boolean },
  ): MemoryDetail | null {
    const stagedInTx = this.activeTx ? this.pendingDetailWritesInTx.get(entry.id) : undefined;
    if (stagedInTx) {
      const { contentFile: _ignoredContentFile, ...publicEntry } = entry;
      return {
        ...publicEntry,
        scope: normalizeMemoryScope(entry.scope),
        path: stagedInTx.path,
        charCount: stagedInTx.content.length,
        content: stagedInTx.content,
      };
    }
    const filePath = this.resolveReadableDetailPath(entry.id);
    if (!filePath) return null;
    try {
      const content = this.cipher.decode(
        readPrivateFileUtf8Sync(this.rootPath, filePath),
        entry.encrypted,
      );
      const { contentFile: _ignoredContentFile, ...publicEntry } = entry;
      return {
        ...publicEntry,
        scope: normalizeMemoryScope(entry.scope),
        path: filePath,
        charCount: content.length,
        content,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.transientReadMiss = true;
        if (options?.throwOnCorrupt) {
          throw err;
        }
        return null;
      }
      if (options?.throwOnCorrupt) {
        throw err;
      }
      console.error(`[personal-memory] Skipping unreadable detail "${entry.id}":`, err);
      return null;
    }
  }

  private resolveReadableDetailPath(id: string): string | null {
    const stagedInTx = this.activeTx ? this.pendingDetailWritesInTx.get(id) : undefined;
    if (stagedInTx) return stagedInTx.path;
    const entry = this.catalog.details.find((d) => d.id === id);
    const primary = entry ? this.entryPrimaryPath(entry) : this.defaultDetailPath(id);
    if (existsSync(primary)) return primary;
    const legacy = this.legacyDetailPath(id);
    if (legacy !== primary && existsSync(legacy)) {
      const claimedByAnother = this.catalog.details.some(
        (d) =>
          d.id !== id &&
          (this.entryPrimaryPath(d).toLowerCase() === legacy.toLowerCase() ||
            this.defaultDetailPath(d.id).toLowerCase() === legacy.toLowerCase() ||
            this.legacyDetailPath(d.id).toLowerCase() === legacy.toLowerCase()),
      );
      if (!claimedByAnother) {
        return legacy;
      }
    }
    this.transientReadMiss = true;
    return null;
  }

  private readDetailContent(id: string, expectedEncrypted?: boolean): string | null {
    const stagedInTx = this.activeTx ? this.pendingDetailWritesInTx.get(id) : undefined;
    if (stagedInTx) return stagedInTx.content;
    const filePath = this.resolveReadableDetailPath(id);
    if (!filePath) return null;
    const entry =
      expectedEncrypted === undefined
        ? this.catalog.details.find((d) => d.id === id)
        : undefined;
    return this.cipher.decode(
      readPrivateFileUtf8Sync(this.rootPath, filePath),
      expectedEncrypted ?? entry?.encrypted,
    );
  }

  private recordBeforeWriteInTx(targetPath: string): void {
    if (!this.activeTx) return;
    const lower = targetPath.toLowerCase();
    const alreadyBackedUp = this.activeTx.backups.some(
      (b) => b.originalPath.toLowerCase() === lower,
    );
    const alreadyCreated = this.activeTx.createdPaths.some((p) => p.toLowerCase() === lower);
    if (alreadyBackedUp || alreadyCreated) return;

    if (existsSync(targetPath)) {
      ensurePrivateSubdir(this.rootPath, this.txStagingDir);
      const backupPath = path.join(this.txStagingDir, `${randomUUID()}.bak`);
      const shouldEncryptBackup =
        this.catalog.settings.encryptAtRest || this.activeTxEncryptBackups;
      const rawUtf8 = readPrivateFileUtf8Sync(this.rootPath, targetPath);
      const backupPayload = shouldEncryptBackup
        ? this.cipher.encode(rawUtf8, true)
        : rawUtf8;
      writePrivateFileAtomicSync(backupPath, backupPayload, this.rootPath);
      this.activeTx.backups.push({
        originalPath: targetPath,
        backupPath,
        bakEncrypted: shouldEncryptBackup,
      });
    } else {
      this.activeTx.createdPaths.push(targetPath);
    }
    this.flushTxJournal();
  }

  /**
   * Used when enabling `encryptAtRest`: backs up a plaintext file as AES-256-GCM ciphertext in `.tx-staging/`
   * and immediately removes the plaintext file BEFORE `saveCatalog()` commits, so zero plaintext remains on disk
   * even if the process exits immediately after `saveCatalog()`!
   */
  private recordEncryptedBackupAndEagerRemoveInTx(targetPath: string): void {
    if (!existsSync(targetPath)) return;
    if (this.activeTx) {
      const prevForce = this.activeTxEncryptBackups;
      this.activeTxEncryptBackups = true;
      try {
        this.recordBeforeWriteInTx(targetPath);
      } finally {
        this.activeTxEncryptBackups = prevForce;
      }
    }
    removePrivateFileSync(this.rootPath, targetPath);
  }

  private schedulePostCommitDelete(targetPath: string): void {
    if (!existsSync(targetPath)) return;
    if (!this.activeTx) {
      removePrivateFileSync(this.rootPath, targetPath);
      return;
    }
    const lower = targetPath.toLowerCase();
    if (!this.activeTx.postCommitDeletePaths.some((p) => p.toLowerCase() === lower)) {
      this.activeTx.postCommitDeletePaths.push(targetPath);
      this.flushTxJournal();
    }
  }

  private flushTxJournal(): void {
    if (!this.activeTx) return;
    writePrivateFileAtomicSync(
      this.journalPath,
      `${JSON.stringify(this.activeTx, null, 2)}\n`,
      this.rootPath,
    );
  }

  private cleanupTxStagingDir(): void {
    if (!existsSync(this.txStagingDir)) return;
    try {
      for (const name of readdirSync(this.txStagingDir)) {
        removePrivateFileSync(this.rootPath, path.join(this.txStagingDir, name));
      }
      rmSync(this.txStagingDir, { recursive: true, force: true });
    } catch {
      // Ignore non-fatal staging dir cleanup error.
    }
  }

  private publishSummaryRespectingHandEdits(options: {
    targetDiskString: string;
    targetEncrypted: boolean;
    preSummaryDiskDigest: string | null | undefined;
    allowAdoptHandEdit: boolean;
  }): void {
    let stringToWrite = options.targetDiskString;
    if (
      !options.targetEncrypted &&
      options.allowAdoptHandEdit &&
      options.preSummaryDiskDigest !== undefined
    ) {
      const currentDiskDigest = sha256FileOrNull(this.summaryPath);
      if (currentDiskDigest !== null && currentDiskDigest !== options.preSummaryDiskDigest) {
        try {
          const rawDisk = readPrivateFileUtf8Sync(this.rootPath, this.summaryPath);
          if (!this.cipher.isEncrypted(rawDisk)) {
            const handEditedBody = sanitizeUserSummaryBody(
              summaryUserContent(this.cipher.decode(rawDisk, false)),
            );
            const markerIdx = options.targetDiskString.indexOf(SUMMARY_INDEX_MARKER);
            const indexTail =
              markerIdx >= 0
                ? options.targetDiskString
                    .slice(markerIdx + SUMMARY_INDEX_MARKER.length)
                    .trim()
                : "";
            stringToWrite =
              [handEditedBody, ...(indexTail ? [SUMMARY_INDEX_MARKER, indexTail] : [])]
                .filter(Boolean)
                .join("\n\n") + "\n";
            this.catalog.committedSummary = handEditedBody;
            this.catalog.summaryDigest = createHash("sha256")
              .update(stringToWrite, "utf8")
              .digest("hex");
          }
        } catch {
          // Fall back to targetDiskString if summary.md cannot be read.
        }
      }
    }
    writePrivateFileAtomicSync(this.summaryPath, stringToWrite, this.rootPath);
  }

  private recoverInterruptedTransaction(): void {
    if (!existsSync(this.journalPath)) {
      this.cleanupTxStagingDir();
      return;
    }
    const journal = StoreTxJournalSchema.parse(
      JSON.parse(readPrivateFileUtf8Sync(this.rootPath, this.journalPath)),
    );
    const currentDigest = sha256FileOrNull(this.catalogPath);
    if (currentDigest === journal.preCommitCatalogDigest) {
      // Catalog never committed -> fail-closed rollback of created files, temp files, and encrypted/plaintext backups!
      for (const created of journal.createdPaths) {
        removePrivateFileSync(this.rootPath, created);
      }
      for (let i = journal.backups.length - 1; i >= 0; i -= 1) {
        const item = journal.backups[i]!;
        if (!existsSync(item.backupPath)) {
          throw new Error(
            `Transaction rollback failed: missing staging backup "${item.backupPath}" for "${item.originalPath}".`,
          );
        }
        const rawBak = readPrivateFileUtf8Sync(this.rootPath, item.backupPath);
        const restoredContent = item.bakEncrypted
          ? this.cipher.decode(rawBak, true)
          : rawBak;
        writePrivateFileAtomicSync(item.originalPath, restoredContent, this.rootPath);
      }
      this.purgeTempFilesInStore();
    } else {
      // Digest changed -> strictly verify that `catalog.json` exists, parses cleanly, AND matches `journal.txId` before deleting anything!
      if (!existsSync(this.catalogPath)) {
        throw new Error(
          "Transaction recovery failed: catalog.json is missing after pre-commit digest mismatch.",
        );
      }
      const committedCatalog = this.parseCatalogFromDiskText(
        readPrivateFileUtf8Sync(this.rootPath, this.catalogPath),
      );
      if (
        !committedCatalog.lastCommittedTxId ||
        committedCatalog.lastCommittedTxId !== journal.txId
      ) {
        throw new Error(
          `Transaction recovery failed: catalog lastCommittedTxId "${committedCatalog.lastCommittedTxId ?? ""}" does not match journal txId "${journal.txId}".`,
        );
      }
      const writtenLower = new Set<string>();
      for (const detailWrite of journal.postCommitDetailWrites) {
        const contentToWrite = detailWrite.payloadEncrypted
          ? this.cipher.decode(detailWrite.payload, true)
          : detailWrite.payload;
        writePrivateFileAtomicSync(detailWrite.targetPath, contentToWrite, this.rootPath);
        writtenLower.add(detailWrite.targetPath.toLowerCase());
      }
      if (journal.postCommitSummaryPayload) {
        const summaryDiskContent = journal.postCommitSummaryPayload.payloadEncrypted
          ? this.cipher.decode(journal.postCommitSummaryPayload.payload, true)
          : journal.postCommitSummaryPayload.payload;
        const targetEncrypted =
          journal.postCommitSummaryPayload.targetEncrypted ??
          committedCatalog.settings.encryptAtRest;
        this.publishSummaryRespectingHandEdits({
          targetDiskString: summaryDiskContent,
          targetEncrypted,
          preSummaryDiskDigest: journal.postCommitSummaryPayload.preSummaryDiskDigest,
          allowAdoptHandEdit: true,
        });
      }
      for (const delPath of journal.postCommitDeletePaths) {
        if (!writtenLower.has(delPath.toLowerCase())) {
          removePrivateFileSync(this.rootPath, delPath);
        }
      }
      this.purgeTempFilesInStore();
    }
    removePrivateFileSync(this.rootPath, this.journalPath);
    this.cleanupTxStagingDir();
  }

  private runAtomicStoreTransaction<T>(fn: () => T): T {
    if (this.activeTx) {
      return fn();
    }
    const prevCatalogSnapshot: MemoryCatalog = structuredClone(this.catalog);
    const nextTx: StoreTxJournal = {
      txId: randomUUID(),
      preCommitCatalogDigest: sha256FileOrNull(this.catalogPath),
      backups: [],
      createdPaths: [],
      postCommitDeletePaths: [],
      postCommitDetailWrites: [],
    };

    try {
      this.activeTx = nextTx;
      this.activeTxCatalogCommitted = false;
      this.activeTxForceEncryptJournal = false;
      this.pendingSummaryInTx = null;
      this.pendingDetailWritesInTx.clear();
      this.flushTxJournal();

      const result = fn();
      const postDetailWrites = Array.from(this.pendingDetailWritesInTx.values());
      const postSummary = this.pendingSummaryInTx as PendingSummaryStage | null;
      const postDeletes = [...this.activeTx.postCommitDeletePaths];
      this.activeTx = null;
      this.activeTxEncryptBackups = false;
      this.activeTxForceEncryptJournal = false;
      this.pendingSummaryInTx = null;
      this.pendingDetailWritesInTx.clear();

      const writtenLower = new Set<string>();
      for (const item of postDetailWrites) {
        writePrivateFileAtomicSync(item.path, item.content, this.rootPath);
        writtenLower.add(item.path.toLowerCase());
      }
      if (postSummary) {
        this.publishSummaryRespectingHandEdits({
          targetDiskString: postSummary.finalDiskString,
          targetEncrypted: postSummary.targetEncrypted,
          preSummaryDiskDigest: postSummary.preSummaryDiskDigest,
          allowAdoptHandEdit: postSummary.preserveExternalHandEdit,
        });
      }
      for (const delPath of postDeletes) {
        if (!writtenLower.has(delPath.toLowerCase())) {
          removePrivateFileSync(this.rootPath, delPath);
        }
      }
      removePrivateFileSync(this.rootPath, this.journalPath);
      this.cleanupTxStagingDir();
      this.activeTxCatalogCommitted = false;
      return result;
    } catch (err) {
      const wasCommitted = this.activeTxCatalogCommitted;
      this.activeTx = null;
      this.activeTxEncryptBackups = false;
      this.activeTxForceEncryptJournal = false;
      this.activeTxCatalogCommitted = false;
      this.pendingSummaryInTx = null;
      this.pendingDetailWritesInTx.clear();
      // Always invalidate stat signature so subsequent reads NEVER serve stale in-memory state!
      this.loaded = false;
      this.lastStatSignature = "";
      if (!wasCommitted) {
        this.catalog = prevCatalogSnapshot;
      }
      try {
        this.recoverInterruptedTransaction();
      } catch (recoveryErr) {
        console.error(
          "[personal-memory] Transaction rollback failed (preserving .tx-journal.json fail-closed):",
          recoveryErr,
        );
      }
      this.loaded = false;
      this.lastStatSignature = "";
      throw err;
    } finally {
      this.activeTx = null;
      this.activeTxEncryptBackups = false;
      this.activeTxForceEncryptJournal = false;
      this.activeTxCatalogCommitted = false;
      this.pendingSummaryInTx = null;
      this.pendingDetailWritesInTx.clear();
    }
  }

  private writeNewDetailContent(id: string, content: string, encrypted: boolean): void {
    const primary = this.defaultDetailPath(id);
    this.recordBeforeWriteInTx(primary);
    writePrivateFileAtomicSync(
      primary,
      this.cipher.encode(content, encrypted),
      this.rootPath,
    );
  }

  private writeDetailContent(
    id: string,
    content: string,
    encrypted: boolean,
    options?: { skipLegacyCleanup?: boolean },
  ): void {
    const primary = this.detailPath(id);
    this.recordBeforeWriteInTx(primary);
    writePrivateFileAtomicSync(
      primary,
      this.cipher.encode(content, encrypted),
      this.rootPath,
    );
    if (!options?.skipLegacyCleanup) {
      const legacy = this.legacyDetailPath(id);
      if (legacy !== primary && existsSync(legacy)) {
        const othersSharingLegacy = this.catalog.details.some(
          (d) =>
            d.id !== id &&
            this.effectiveDiskPathForEntry(d).toLowerCase() === legacy.toLowerCase(),
        );
        if (!othersSharingLegacy) {
          this.schedulePostCommitDelete(legacy);
        }
      }
    }
  }

  /**
   * Copy-on-write content rotation: writes updated content to a brand-new revision filename and schedules
   * the previous file for post-commit removal so concurrent lock-free readers NEVER read new content under old scope!
   */
  private rotateAndWriteDetailContent(
    entry: MemoryCatalogDetail,
    content: string,
    encrypted: boolean,
    options?: { eagerEncryptAndUnlinkOld?: boolean },
  ): void {
    const oldPrimary = this.entryPrimaryPath(entry);
    const oldDefault = this.defaultDetailPath(entry.id);
    const oldLegacy = this.legacyDetailPath(entry.id);

    const nextFileName = `${memoryIdToFileStem(entry.id)}--r${randomUUID().replace(/-/g, "").slice(0, 10)}.md`;
    const nextPath = path.join(this.detailsDir, nextFileName);

    this.recordBeforeWriteInTx(nextPath);
    writePrivateFileAtomicSync(
      nextPath,
      this.cipher.encode(content, encrypted),
      this.rootPath,
    );

    entry.contentFile = nextFileName;
    entry.encrypted = encrypted;

    const retireOldPath = (candidate: string) => {
      if (candidate.toLowerCase() === nextPath.toLowerCase() || !existsSync(candidate)) {
        return;
      }
      const claimedByAnother = this.catalog.details.some(
        (d) =>
          d.id !== entry.id &&
          this.effectiveDiskPathForEntry(d).toLowerCase() === candidate.toLowerCase(),
      );
      if (claimedByAnother) return;
      if (options?.eagerEncryptAndUnlinkOld) {
        this.recordEncryptedBackupAndEagerRemoveInTx(candidate);
      } else {
        this.schedulePostCommitDelete(candidate);
      }
    };

    retireOldPath(oldPrimary);
    if (oldDefault !== oldPrimary) retireOldPath(oldDefault);
    if (oldLegacy !== oldPrimary && oldLegacy !== oldDefault) retireOldPath(oldLegacy);
  }

  /**
   * Used exclusively when downgrading `encryptAtRest: true -> false`:
   * Stages the new plaintext detail revision encrypted in `.tx-journal.json` (and in memory for `this.activeTx`)
   * WITHOUT writing any plaintext `.md` or `.tmp` file to disk until AFTER `saveCatalog()` commits `encryptAtRest: false`!
   */
  private stagePostCommitPlaintextDetailRotation(
    entry: MemoryCatalogDetail,
    plaintextContent: string,
  ): void {
    if (!this.activeTx) {
      this.rotateAndWriteDetailContent(entry, plaintextContent, false);
      return;
    }
    const oldPrimary = this.entryPrimaryPath(entry);
    const oldDefault = this.defaultDetailPath(entry.id);
    const oldLegacy = this.legacyDetailPath(entry.id);

    const nextFileName = `${memoryIdToFileStem(entry.id)}--r${randomUUID().replace(/-/g, "").slice(0, 10)}.md`;
    const nextPath = path.join(this.detailsDir, nextFileName);

    entry.contentFile = nextFileName;
    entry.encrypted = false;
    this.pendingDetailWritesInTx.set(entry.id, { path: nextPath, content: plaintextContent });
    this.activeTx.postCommitDetailWrites.push({
      targetPath: nextPath,
      payload: this.cipher.encode(plaintextContent, true),
      payloadEncrypted: true,
    });

    const retireOldEncryptedPath = (candidate: string) => {
      if (candidate.toLowerCase() === nextPath.toLowerCase() || !existsSync(candidate)) {
        return;
      }
      const claimedByAnother = this.catalog.details.some(
        (d) =>
          d.id !== entry.id &&
          this.effectiveDiskPathForEntry(d).toLowerCase() === candidate.toLowerCase(),
      );
      if (!claimedByAnother) {
        this.schedulePostCommitDelete(candidate);
      }
    };

    retireOldEncryptedPath(oldPrimary);
    if (oldDefault !== oldPrimary) retireOldEncryptedPath(oldDefault);
    if (oldLegacy !== oldPrimary && oldLegacy !== oldDefault) retireOldEncryptedPath(oldLegacy);
    this.flushTxJournal();
  }

  private legacySummaryPath(): string {
    return path.join(this.rootPath, "users", "default", "summary.md");
  }

  private readSummaryRaw(expectedEncrypted = this.catalog.settings.encryptAtRest): string {
    if (this.pendingSummaryInTx) {
      return this.pendingSummaryInTx.userBody;
    }
    if (this.activeTx && this.catalog.committedSummary !== undefined) {
      return this.catalog.committedSummary;
    }

    // Outside active transactions (`!existsSync(journalPath)`), honor direct hand-edits to plaintext `summary.md` on disk!
    // During an active transaction (`existsSync(journalPath)`), encrypted reads, or post-commit crash window, serve `committedSummary`
    // directly from the atomic `catalog.json` snapshot so readers NEVER observe empty or uncommitted summaries!
    const journalActive = existsSync(this.journalPath);
    if (!expectedEncrypted && !journalActive && existsSync(this.summaryPath)) {
      try {
        const rawDisk = readPrivateFileUtf8Sync(this.rootPath, this.summaryPath);
        return this.cipher.decode(rawDisk, false);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (this.catalog.committedSummary !== undefined) {
            return this.catalog.committedSummary;
          }
          this.transientReadMiss = true;
          return "";
        }
        throw err;
      }
    }

    if (this.catalog.committedSummary !== undefined) {
      return this.catalog.committedSummary;
    }

    if (existsSync(this.summaryPath)) {
      try {
        const rawDisk = readPrivateFileUtf8Sync(this.rootPath, this.summaryPath);
        if (!expectedEncrypted && this.cipher.isEncrypted(rawDisk) && journalActive) {
          this.transientReadMiss = true;
          return "";
        }
        return this.cipher.decode(rawDisk, expectedEncrypted ? undefined : false);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.transientReadMiss = true;
          return "";
        }
        throw err;
      }
    }
    const legacyPath = this.legacySummaryPath();
    if (existsSync(legacyPath)) {
      try {
        return this.cipher.decode(
          readPrivateFileUtf8Sync(this.rootPath, legacyPath),
          expectedEncrypted ? undefined : false,
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.transientReadMiss = true;
          return "";
        }
        throw err;
      }
    }
    return "";
  }

  private writeSummary(
    userEditableContent: string,
    encryptedOverride?: boolean,
    options?: {
      eagerEncryptAndUnlinkPlaintext?: boolean;
      isIndexRefreshOnly?: boolean;
    },
  ): void {
    const useEncrypted = encryptedOverride ?? this.catalog.settings.encryptAtRest;
    const explicitSummaryAlreadyInTx =
      this.pendingSummaryInTx !== null && !this.pendingSummaryInTx.preserveExternalHandEdit;
    let effectiveContent = userEditableContent;
    if (
      !explicitSummaryAlreadyInTx &&
      (options?.eagerEncryptAndUnlinkPlaintext || options?.isIndexRefreshOnly) &&
      this.txObservedSummaryDiskDigest !== undefined
    ) {
      const currentSummaryDigest = sha256FileOrNull(this.summaryPath);
      if (
        currentSummaryDigest !== null &&
        currentSummaryDigest !== this.txObservedSummaryDiskDigest
      ) {
        try {
          const rawLatest = readPrivateFileUtf8Sync(this.rootPath, this.summaryPath);
          if (!this.cipher.isEncrypted(rawLatest)) {
            effectiveContent = summaryUserContent(this.cipher.decode(rawLatest, false));
          }
        } catch {
          // Keep effectiveContent if summary.md disappeared concurrently.
        }
      }
    }
    const body = sanitizeUserSummaryBody(effectiveContent);
    const combined = useEncrypted
      ? `${body}\n`
      : [body, SUMMARY_INDEX_MARKER, this.buildGlobalSummaryIndexBlock()]
          .filter(Boolean)
          .join("\n\n") + "\n";

    const finalDiskString = this.cipher.encode(combined, useEncrypted);
    const digest = createHash("sha256").update(finalDiskString, "utf8").digest("hex");
    this.catalog.committedSummary = body;
    this.catalog.summaryDigest = digest;

    const legacyPath = this.legacySummaryPath();
    if (options?.eagerEncryptAndUnlinkPlaintext || !this.activeTx) {
      const prevForce = this.activeTxEncryptBackups;
      if (useEncrypted) {
        this.activeTxEncryptBackups = true;
      }
      try {
        this.recordBeforeWriteInTx(this.summaryPath);
      } finally {
        this.activeTxEncryptBackups = prevForce;
      }
      writePrivateFileAtomicSync(this.summaryPath, finalDiskString, this.rootPath);
      this.pendingSummaryInTx = null;
      if (existsSync(legacyPath)) {
        if (useEncrypted) {
          this.recordEncryptedBackupAndEagerRemoveInTx(legacyPath);
        } else {
          this.schedulePostCommitDelete(legacyPath);
        }
      }
      return;
    }

    // MVCC post-commit publication for both plaintext and encrypted updates:
    // `committedSummary` commits atomically inside `catalog.json`, and `summary.md` updates post-commit!
    const preDigest = this.txObservedSummaryDiskDigest;
    const preserveExternalHandEdit =
      Boolean(options?.isIndexRefreshOnly) && !explicitSummaryAlreadyInTx;
    this.pendingSummaryInTx = {
      userBody: body,
      finalDiskString,
      digest,
      targetEncrypted: useEncrypted,
      preSummaryDiskDigest: preDigest,
      preserveExternalHandEdit,
    };
    const encryptJournalPayload = useEncrypted || this.activeTxForceEncryptJournal;
    const journalSummaryPayload = encryptJournalPayload
      ? this.cipher.encode(finalDiskString, true)
      : finalDiskString;
    this.activeTx.postCommitSummaryPayload = {
      payload: journalSummaryPayload,
      payloadEncrypted: encryptJournalPayload,
      targetEncrypted: useEncrypted,
      preSummaryDiskDigest: preDigest,
      preserveExternalHandEdit,
    };
    this.flushTxJournal();
    if (existsSync(legacyPath)) {
      if (useEncrypted) {
        this.recordEncryptedBackupAndEagerRemoveInTx(legacyPath);
      } else {
        this.schedulePostCommitDelete(legacyPath);
      }
    }
  }

  private refreshSummaryIndex(): void {
    this.writeSummary(summaryUserContent(this.readSummaryRaw()), undefined, {
      isIndexRefreshOnly: true,
    });
  }

  private buildGlobalSummaryIndexBlock(): string {
    const globalDetails = this.catalog.details
      .filter((entry) => entry.scope.type === "global" && effectiveMemoryStatus(entry) === "active")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    if (globalDetails.length === 0) {
      return "_No active global detail memories._";
    }

    const lines = ["## Global Detail Index", ""];
    for (const entry of globalDetails) {
      const materialized = this.materializeDetail(entry);
      if (!materialized) continue;
      const rel = relativeMemoryDocumentPath({
        totalDocumentPath: this.summaryPath,
        memoryRoot: this.rootPath,
        childPath: materialized.path,
      });
      if (!rel) continue;
      const hostParts = [
        entry.category,
        ...(entry.appliesToHostId ? [`host: ${entry.appliesToHostId}`] : []),
        ...(entry.hostOnly ? ["host-only"] : []),
      ];
      lines.push(`- **${entry.title}** (${hostParts.join(", ")}) -> \`${rel}\``);
    }
    return lines.join("\n");
  }

  private hasStrayStoreTempFiles(): boolean {
    for (const filePath of listPrivateSubdirFilesSync(this.rootPath, this.detailsDir)) {
      if (filePath.endsWith(".tmp")) return true;
    }
    for (const filePath of listPrivateSubdirFilesSync(this.rootPath, this.rootPath)) {
      const base = path.basename(filePath);
      if (
        base.endsWith(".tmp") &&
        !base.startsWith(".store.lock") &&
        !base.startsWith(".store.reclaimed") &&
        !base.startsWith(".tx-journal.json")
      ) {
        return true;
      }
    }
    const indexDir = path.join(this.rootPath, "agent-indexes");
    for (const filePath of listPrivateSubdirFilesSync(this.rootPath, indexDir)) {
      if (filePath.endsWith(".tmp")) return true;
    }
    return false;
  }

  private purgeTempFilesInStore(): void {
    for (const filePath of listPrivateSubdirFilesSync(this.rootPath, this.detailsDir)) {
      if (filePath.endsWith(".tmp")) {
        removePrivateFileSync(this.rootPath, filePath);
      }
    }
    for (const filePath of listPrivateSubdirFilesSync(this.rootPath, this.rootPath)) {
      const base = path.basename(filePath);
      if (
        base.endsWith(".tmp") &&
        !base.startsWith(".store.lock") &&
        !base.startsWith(".store.reclaimed") &&
        !base.startsWith(".tx-journal.json")
      ) {
        removePrivateFileSync(this.rootPath, filePath);
      }
    }
    const indexDir = path.join(this.rootPath, "agent-indexes");
    for (const filePath of listPrivateSubdirFilesSync(this.rootPath, indexDir)) {
      if (filePath.endsWith(".tmp")) {
        removePrivateFileSync(this.rootPath, filePath);
      }
    }
    const legacyUsersDir = path.join(this.rootPath, "users");
    const legacyDefaultDir = path.join(legacyUsersDir, "default");
    for (const dir of [legacyDefaultDir, legacyUsersDir]) {
      for (const filePath of listPrivateSubdirFilesSync(this.rootPath, dir)) {
        if (filePath.endsWith(".tmp")) {
          removePrivateFileSync(this.rootPath, filePath);
        }
      }
    }
  }

  private purgePlaintextArtifactsForEncryption(): void {
    const indexDir = path.join(this.rootPath, "agent-indexes");
    for (const filePath of listPrivateSubdirFilesSync(this.rootPath, indexDir)) {
      removePrivateFileSync(this.rootPath, filePath);
    }
    this.purgeTempFilesInStore();
  }

  private pruneEmptyLegacyUsersDirs(): void {
    const legacyUsersDir = path.join(this.rootPath, "users");
    const legacyDefaultDir = path.join(legacyUsersDir, "default");
    for (const dir of [legacyDefaultDir, legacyUsersDir]) {
      try {
        if (existsSync(dir) && readdirSync(dir).length === 0) {
          rmdirSync(dir);
        }
      } catch {
        // Non-fatal empty legacy dir cleanup.
      }
    }
  }

  private rewrapAllFiles(wasEncrypted: boolean, nextEncrypted: boolean): void {
    // Phase 1: Strictly verify that EVERY catalog entry has a readable detail file and decodes cleanly BEFORE touching disk!
    const currentSummary = summaryUserContent(this.readSummaryRaw(wasEncrypted));
    const decodedBodies = new Map<string, string>();
    for (const entry of this.catalog.details) {
      const filePath = this.resolveReadableDetailPath(entry.id);
      if (!filePath) {
        throw new Error(
          `Cannot change encryption state because detail file for "${entry.id}" is missing or ambiguous.`,
        );
      }
      const content = this.cipher.decode(
        readPrivateFileUtf8Sync(this.rootPath, filePath),
        entry.encrypted,
      );
      decodedBodies.set(entry.id, content);
    }

    // Phase 2:
    // - Enabling encryption (`!wasEncrypted && nextEncrypted`): write ciphertext files, encrypt backups, and eagerly wipe plaintext BEFORE `saveCatalog()`!
    // - Disabling encryption (`wasEncrypted && !nextEncrypted`): stage encrypted post-commit writes in `.tx-journal.json` so ZERO plaintext `.md` or `.tmp` files exist on disk BEFORE `saveCatalog()` commits `encryptAtRest: false`!
    if (nextEncrypted) {
      this.activeTxEncryptBackups = true;
      this.purgePlaintextArtifactsForEncryption();
    } else if (wasEncrypted) {
      this.activeTxForceEncryptJournal = true;
    }
    for (const entry of this.catalog.details) {
      const content = decodedBodies.get(entry.id)!;
      if (wasEncrypted && !nextEncrypted) {
        this.stagePostCommitPlaintextDetailRotation(entry, content);
      } else {
        this.rotateAndWriteDetailContent(entry, content, nextEncrypted, {
          eagerEncryptAndUnlinkOld: nextEncrypted,
        });
      }
    }
    if (nextEncrypted) {
      // Sweep any remaining unreferenced detail files (e.g. shared legacy stems such as `release-note.md`) before catalog commit!
      const activePrimaryLower = new Set(
        this.catalog.details.map((d) => this.entryPrimaryPath(d).toLowerCase()),
      );
      for (const filePath of listPrivateSubdirFilesSync(this.rootPath, this.detailsDir)) {
        if (!activePrimaryLower.has(filePath.toLowerCase())) {
          this.recordEncryptedBackupAndEagerRemoveInTx(filePath);
        }
      }
    }
    this.writeSummary(currentSummary, nextEncrypted, {
      eagerEncryptAndUnlinkPlaintext: nextEncrypted && !wasEncrypted,
    });
    if (nextEncrypted) {
      this.pruneEmptyLegacyUsersDirs();
    }
  }

  private computeStatSignature(): string {
    if (!existsSync(this.catalogPath)) return "";
    try {
      const st = statSync(this.catalogPath);
      return `${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw err;
    }
  }

  private parseCatalogFromDiskText(rawText: string): MemoryCatalog {
    const outerJson = JSON.parse(rawText) as Record<string, unknown>;
    if (outerJson.encryptedCatalog === true) {
      const env = EncryptedCatalogEnvelopeSchema.parse(outerJson);
      const decryptedJson = JSON.parse(this.cipher.decode(env.payload, true)) as unknown;
      return CatalogSchema.parse(decryptedJson);
    }
    if (outerJson.version === 3) {
      if (!Array.isArray(outerJson.details)) {
        throw new Error("Corrupted v3 catalog: details must be an array.");
      }
      return CatalogSchema.parse({
        version: STORE_VERSION,
        hostId: outerJson.hostId ?? this.defaultHostId,
        settings: normalizeMemorySettings(
          outerJson.settings as Partial<MemoryCatalog["settings"]>,
        ),
        details: outerJson.details,
        policies: outerJson.policies ?? [],
        scopePolicies: outerJson.scopePolicies ?? [],
        recentUsages: outerJson.recentUsages ?? [],
        lastExtractedAt: outerJson.lastExtractedAt ?? null,
        lastExtractionError: outerJson.lastExtractionError ?? null,
        lastConsolidatedAt: outerJson.lastConsolidatedAt ?? null,
      });
    }
    return CatalogSchema.parse(outerJson);
  }

  /**
   * Pure read-only refresh: ZERO `.store.lock`, ZERO `mkdir`, ZERO `chmod`, ZERO disk writes!
   */
  private ensureFreshReadOnly(): void {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!existsSync(this.catalogPath)) {
        if (!this.loaded || this.lastStatSignature !== "") {
          this.catalog = createDefaultCatalog(this.defaultHostId);
          this.loaded = true;
          this.lastStatSignature = "";
        }
        return;
      }
      const sig = this.computeStatSignature();
      if (!sig) continue;
      if (!this.loaded || sig !== this.lastStatSignature) {
        try {
          const rawText = readPrivateFileUtf8Sync(this.rootPath, this.catalogPath);
          const sigAfterRead = this.computeStatSignature();
          if (sigAfterRead !== sig) {
            if (attempt < 4) {
              continue;
            }
            // Never cache `rawText` under a newer signature (`sigAfterRead`), or subsequent reads would stay stale!
            this.catalog = this.parseCatalogFromDiskText(rawText);
            this.loaded = true;
            this.lastStatSignature = "";
            return;
          }
          this.catalog = this.parseCatalogFromDiskText(rawText);
          this.loaded = true;
          this.lastStatSignature = sig;
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT" && attempt < 4) {
            continue;
          }
          throw err;
        }
      }
      return;
    }
  }

  /**
   * Write-path refresh (called strictly under `withStoreLockSync`): recovers any interrupted journal,
   * ensures private directories exist, and loads the latest catalog before mutating.
   */
  private reloadFromDiskForWrite(): void {
    ensurePrivateRootDir(this.rootPath);
    ensurePrivateSubdir(this.rootPath, this.detailsDir);
    this.recoverInterruptedTransaction();
    this.txObservedSummaryDiskDigest = sha256FileOrNull(this.summaryPath);

    if (!existsSync(this.catalogPath)) {
      if (!this.loaded || this.lastStatSignature !== "") {
        const preExistingSummary = this.readSummarySafe();
        this.catalog = createDefaultCatalog(this.defaultHostId);
        this.loaded = true;
        this.runAtomicStoreTransaction(() => {
          this.writeSummary(preExistingSummary, undefined, { isIndexRefreshOnly: true });
          this.saveCatalog();
        });
      }
      this.txObservedSummaryDiskDigest = sha256FileOrNull(this.summaryPath);
      return;
    }

    const rawText = readPrivateFileUtf8Sync(this.rootPath, this.catalogPath);
    const outerJson = JSON.parse(rawText) as Record<string, unknown>;
    const parsed = this.parseCatalogFromDiskText(rawText);
    this.catalog = parsed;
    this.loaded = true;

    if (outerJson.version === 3) {
      this.runAtomicStoreTransaction(() => {
        this.writeSummary(this.readSummarySafe(), undefined, { isIndexRefreshOnly: true });
        this.saveCatalog();
      });
      this.txObservedSummaryDiskDigest = sha256FileOrNull(this.summaryPath);
      return;
    }

    // Before any new `.tx-journal.json` is opened, detect if a user hand-edited plaintext `summary.md` on disk and sync `committedSummary`!
    if (!this.catalog.settings.encryptAtRest && existsSync(this.summaryPath)) {
      const rawSummaryDisk = readPrivateFileUtf8Sync(this.rootPath, this.summaryPath);
      const diskDigest = createHash("sha256").update(rawSummaryDisk, "utf8").digest("hex");
      this.txObservedSummaryDiskDigest = diskDigest;
      if (!this.catalog.summaryDigest || diskDigest !== this.catalog.summaryDigest) {
        this.catalog.committedSummary = summaryUserContent(
          this.cipher.decode(rawSummaryDisk, false),
        );
        this.catalog.summaryDigest = diskDigest;
      }
    } else if (this.catalog.committedSummary === undefined && existsSync(this.summaryPath)) {
      const rawSummaryDisk = readPrivateFileUtf8Sync(this.rootPath, this.summaryPath);
      const diskDigest = createHash("sha256").update(rawSummaryDisk, "utf8").digest("hex");
      this.txObservedSummaryDiskDigest = diskDigest;
      this.catalog.committedSummary = summaryUserContent(
        this.cipher.decode(rawSummaryDisk, this.catalog.settings.encryptAtRest ? undefined : false),
      );
      this.catalog.summaryDigest = diskDigest;
    }

    if (this.catalog.settings.encryptAtRest && existsSync(this.legacySummaryPath())) {
      removePrivateFileSync(this.rootPath, this.legacySummaryPath());
    }
    this.lastStatSignature = this.computeStatSignature();
  }

  private saveCatalog(): void {
    this.catalog.revisionId = randomUUID();
    if (this.activeTx?.txId) {
      this.catalog.lastCommittedTxId = this.activeTx.txId;
    }
    const validated = CatalogSchema.parse(this.catalog);
    const serialized = JSON.stringify(validated, null, 2);
    const wirePayload = validated.settings.encryptAtRest
      ? JSON.stringify(
          {
            version: STORE_VERSION,
            hostId: validated.hostId,
            encryptedCatalog: true,
            payload: this.cipher.encode(serialized, true),
          },
          null,
          2,
        )
      : serialized;

    writePrivateFileAtomicSync(this.catalogPath, `${wirePayload}\n`, this.rootPath);
    if (this.activeTx) {
      this.activeTxCatalogCommitted = true;
    }
    this.lastStatSignature = this.computeStatSignature();
  }
}
