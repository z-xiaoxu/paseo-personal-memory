import { createHash } from "node:crypto";
import { MemoryAgentIndex } from "../core/agent-index";
import { evaluateMemoryExtractionCandidate } from "../core/extraction-policy";
import {
  effectiveMemoryStatus,
  isMemoryScopeVisible,
  memoryScopeKey,
  normalizeMemoryScope,
  normalizeMemorySettings,
} from "../core/model";
import {
  canStoreExtractedMemory,
  isExplicitMemoryRequest,
  parseMemoryCommand,
  resolveConversationPolicy,
  resolveScopePolicies,
  selectMemoryScope,
} from "../core/policy";
import {
  matchMemoriesForForget,
  retrieveRelevantMemoryMatches,
  type MemoryRetrievalMatch,
} from "../core/retrieval";
import {
  containsSensitivePersonalData,
  validateMemoryFieldsSafety,
} from "../core/safety";
import {
  MemoryStore,
  type ExpectedCompactionSourceVersion,
} from "../core/store";
import type {
  MemoryCategory,
  MemoryDetail,
  MemoryFeedbackValue,
  MemoryMode,
  MemoryScope,
  MemorySourceRef,
  MemoryState,
  MemorySyncSnapshot,
  MemoryUpdateInput,
} from "../../shared/memory-types";
import {
  HeuristicMemoryExtractor,
  type MemoryExtractor,
  type TurnExtractionRuntimeContext,
} from "./extractor";

const MAX_PENDING_EXTRACTIONS = 50;
const CONSOLIDATE_EVERY_EXTRACTIONS = 10;

export const SUMMARY_MEMORY_ID = "summary";

export interface AgentContextInput {
  agentId: string;
  projectId?: string;
  assistantId?: string;
  workspaceId?: string;
  isSubagent?: boolean;
  modeOverride?: MemoryMode;
}

export interface ResolvedAgentMemoryContext {
  mode: MemoryMode;
  scopes: MemoryScope[];
  extractionInstructions: string[];
}

export interface PrepareTurnResult {
  handledCommand: boolean;
  commandError?: boolean;
  commandReply?: string;
  prompt: string;
  indexPath: string;
  systemPrompt: string;
  context: ResolvedAgentMemoryContext;
}

export interface CompletedTurnInput {
  agent: AgentContextInput;
  prompt: string;
  answer: string;
  turnId?: string;
  turnEpochKey?: string;
  expectedWorkspaceId?: string | null;
  messageId?: string;
  timestamp?: string;
  signal?: AbortSignal;
  expectedArchiveEpoch?: number;
  runtimeContext?: TurnExtractionRuntimeContext;
}

export interface TurnExtractionResult {
  stored: number;
  titles: string[];
  skippedReason?: string;
}

export interface MemoryServiceOptions {
  store: MemoryStore;
  extractor?: MemoryExtractor;
  onChanged?: (state: MemoryState) => void;
  resolveLiveAgentMode?: (agentId: string) => Promise<MemoryMode | undefined>;
}

export interface MemoryCatalogDetailSummary {
  id: string;
  title: string;
}

export class MemoryService {
  public readonly store: MemoryStore;
  public readonly agentIndex: MemoryAgentIndex;
  private extractor: MemoryExtractor;
  private readonly onChanged: (state: MemoryState) => void;
  private resolveLiveAgentMode?: (agentId: string) => Promise<MemoryMode | undefined>;
  private resolveLiveAgentPlacement?: (
    agentId: string,
  ) => Promise<{ mode?: MemoryMode; workspaceId: string | null }>;
  private readonly sessionModes = new Map<string, MemoryMode>();
  private readonly trackedContexts = new Map<string, AgentContextInput>();
  private readonly archivedWorkspaces = new Set<string>();
  private readonly workspaceArchiveEpochs = new Map<string, number>();
  private readonly workspaceStateSeq = new Map<
    string,
    { seq: number; archived: boolean; epoch?: number }
  >();
  private readonly queuedTurnKeys = new Set<string>();
  private writeQueue: Promise<unknown> = Promise.resolve();
  private extractionQueue: Promise<void> = Promise.resolve();
  private pendingExtractions = 0;
  private completedExtractionsSinceConsolidation = 0;

  constructor(options: MemoryServiceOptions) {
    this.store = options.store;
    this.agentIndex = new MemoryAgentIndex(options.store.rootPath);
    this.extractor = options.extractor ?? new HeuristicMemoryExtractor();
    this.onChanged = options.onChanged ?? (() => undefined);
    this.resolveLiveAgentMode = options.resolveLiveAgentMode;

    try {
      this.store.healInterruptedEncryptedStoreOnStartup();
      if (this.store.hasEncryptedDataOnDisk()) {
        this.agentIndex.purgeLegacyPlaintextIndexes();
      }
    } catch (err) {
      console.error("[personal-memory] Deferred startup index check due to unreadable store:", err);
    }
  }

  setLiveAgentModeResolver(
    resolver: (agentId: string) => Promise<MemoryMode | undefined>,
  ): void {
    this.resolveLiveAgentMode = resolver;
  }

  setLiveAgentPlacementResolver(
    resolver: (agentId: string) => Promise<{ mode?: MemoryMode; workspaceId: string | null }>,
  ): void {
    this.resolveLiveAgentPlacement = resolver;
    this.resolveLiveAgentMode = async (agentId) => (await resolver(agentId)).mode;
  }

  /** Serializes mutating operations within the plugin daemon process. */
  enqueueWrite<T>(task: () => T | Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  setExtractor(extractor: MemoryExtractor): void {
    this.extractor = extractor;
  }

  getWorkspaceArchiveEpoch(workspaceId: string | null | undefined): number {
    if (!workspaceId?.trim()) return 0;
    const cleanWs = workspaceId.trim();
    const inMem = this.workspaceArchiveEpochs.get(cleanWs) ?? 0;
    try {
      const persisted =
        this.store.getWorkspaceArchiveState().workspaceArchiveEpochs[cleanWs] ?? 0;
      const merged = Math.max(inMem, persisted);
      if (merged > inMem) {
        this.workspaceArchiveEpochs.set(cleanWs, merged);
      }
      return merged;
    } catch {
      return inMem;
    }
  }

  /**
   * Immediately marks a workspace archived and advances & persists its archive epoch synchronously
   * BEFORE waiting on `writeQueue`, blocking any concurrent/in-flight extractions AND surviving immediate hot-reload!
   */
  beginWorkspaceArchive(
    workspaceId: string,
    options?: { persistNow?: boolean },
  ): number {
    const cleanWs = workspaceId.trim();
    const seq = (this.workspaceStateSeq.get(cleanWs)?.seq ?? 0) + 1;
    this.workspaceStateSeq.set(cleanWs, { seq, archived: true });
    this.archivedWorkspaces.add(cleanWs);
    let nextEpoch = this.getWorkspaceArchiveEpoch(cleanWs) + 1;
    this.workspaceArchiveEpochs.set(cleanWs, nextEpoch);
    const shouldMarkArchived = () => {
      const cur = this.workspaceStateSeq.get(cleanWs);
      return cur ? cur.seq === seq && cur.archived : this.archivedWorkspaces.has(cleanWs);
    };
    if (options?.persistNow !== false) {
      try {
        nextEpoch = this.store.recordWorkspaceArchived(cleanWs, nextEpoch, {
          shouldMarkArchived,
        });
        this.workspaceArchiveEpochs.set(
          cleanWs,
          Math.max(this.workspaceArchiveEpochs.get(cleanWs) ?? 0, nextEpoch),
        );
      } catch (err) {
        console.error("[personal-memory] Failed to persist workspace archive epoch synchronously:", err);
      }
    }
    for (const [agentId, ctx] of this.trackedContexts.entries()) {
      if (ctx.workspaceId === workspaceId || ctx.workspaceId === cleanWs) {
        this.agentIndex.removeAllForAgent(ctx.agentId, ctx.projectId, ctx.workspaceId);
        this.trackedContexts.delete(agentId);
        this.sessionModes.delete(agentId);
      }
    }
    return nextEpoch;
  }

  async beginWorkspaceArchiveAsync(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<{
    epoch: number;
    preArchiveMemoryIds: ReadonlySet<string>;
    shouldMarkArchived: () => boolean;
  }> {
    const cleanWs = workspaceId.trim();
    const seq = (this.workspaceStateSeq.get(cleanWs)?.seq ?? 0) + 1;
    this.workspaceStateSeq.set(cleanWs, { seq, archived: true });
    this.archivedWorkspaces.add(cleanWs);
    const tentativeEpoch = this.getWorkspaceArchiveEpoch(cleanWs) + 1;
    this.workspaceArchiveEpochs.set(cleanWs, tentativeEpoch);

    for (const [agentId, ctx] of this.trackedContexts.entries()) {
      if (ctx.workspaceId === workspaceId || ctx.workspaceId === cleanWs) {
        this.agentIndex.removeAllForAgent(ctx.agentId, ctx.projectId, ctx.workspaceId);
        this.trackedContexts.delete(agentId);
        this.sessionModes.delete(agentId);
      }
    }

    const shouldMarkArchived = () => {
      const cur = this.workspaceStateSeq.get(cleanWs);
      return cur ? cur.seq === seq && cur.archived : false;
    };

    const { durableEpoch, preArchiveMemoryIds } = await this.store.runWithLockAsync(
      () => {
        const wsKey = memoryScopeKey({ type: "workspace", id: cleanWs });
        const preIds = new Set(
          this.store
            .getState()
            .details.filter(
              (d) =>
                effectiveMemoryStatus(d) === "active" &&
                memoryScopeKey(d.scope) === wsKey,
            )
            .map((d) => d.id),
        );
        const diskEpoch =
          this.store.getWorkspaceArchiveState().workspaceArchiveEpochs[cleanWs] ?? 0;
        const targetEpoch = Math.max(diskEpoch + 1, tentativeEpoch);
        const savedEpoch = this.store.recordWorkspaceArchived(cleanWs, targetEpoch, {
          shouldMarkArchived,
        });
        return { durableEpoch: savedEpoch, preArchiveMemoryIds: preIds };
      },
      { signal },
    );

    this.workspaceArchiveEpochs.set(
      cleanWs,
      Math.max(this.workspaceArchiveEpochs.get(cleanWs) ?? 0, durableEpoch),
    );
    if (!shouldMarkArchived()) {
      this.archivedWorkspaces.delete(cleanWs);
    }
    return {
      epoch: durableEpoch,
      preArchiveMemoryIds,
      shouldMarkArchived,
    };
  }

  persistWorkspaceArchiveEpoch(workspaceId: string): number {
    const cleanWs = workspaceId.trim();
    if (!cleanWs) return 0;
    const minEpoch = this.getWorkspaceArchiveEpoch(cleanWs);
    const saved = this.store.recordWorkspaceArchived(cleanWs, Math.max(1, minEpoch), {
      shouldMarkArchived: () => this.isWorkspaceArchived(cleanWs),
    });
    this.workspaceArchiveEpochs.set(cleanWs, saved);
    return saved;
  }

  async persistWorkspaceArchiveEpochAsync(
    workspaceId: string,
    minEpoch?: number,
    options?: {
      markArchived?: boolean;
      shouldMarkArchived?: () => boolean;
      signal?: AbortSignal;
    },
  ): Promise<number> {
    const cleanWs = workspaceId.trim();
    if (!cleanWs) return 0;
    const targetEpoch = Math.max(1, minEpoch ?? this.getWorkspaceArchiveEpoch(cleanWs));
    const checkArchived =
      options?.shouldMarkArchived ??
      (() => (options?.markArchived === false ? false : this.isWorkspaceArchived(cleanWs)));
    const saved = await this.store.recordWorkspaceArchivedAsync(cleanWs, targetEpoch, {
      shouldMarkArchived: checkArchived,
      signal: options?.signal,
    });
    this.workspaceArchiveEpochs.set(
      cleanWs,
      Math.max(this.getWorkspaceArchiveEpoch(cleanWs), saved),
    );
    if (!checkArchived()) {
      this.archivedWorkspaces.delete(cleanWs);
    }
    return saved;
  }

  markWorkspaceActive(workspaceId: string | null | undefined): void {
    const cleanWs = workspaceId?.trim();
    if (!cleanWs) return;
    const seq = (this.workspaceStateSeq.get(cleanWs)?.seq ?? 0) + 1;
    const currentEpoch = this.getWorkspaceArchiveEpoch(cleanWs);
    this.workspaceStateSeq.set(cleanWs, { seq, archived: false, epoch: currentEpoch });
    this.archivedWorkspaces.delete(cleanWs);
    try {
      this.store.recordWorkspaceActiveIfArchived(cleanWs);
    } catch {
      // Ignore read-only / corrupted store during workspace activation.
    }
  }

  async markWorkspaceActiveAsync(workspaceId: string | null | undefined): Promise<void> {
    const cleanWs = workspaceId?.trim();
    if (!cleanWs) return;
    const seq = (this.workspaceStateSeq.get(cleanWs)?.seq ?? 0) + 1;
    const currentEpoch = this.getWorkspaceArchiveEpoch(cleanWs);
    this.workspaceStateSeq.set(cleanWs, { seq, archived: false, epoch: currentEpoch });
    this.archivedWorkspaces.delete(cleanWs);
    try {
      await this.store.recordWorkspaceActiveIfArchivedAsync(cleanWs);
    } catch {
      // Ignore read-only / corrupted store during workspace activation.
    }
  }

  isWorkspaceArchived(workspaceId: string | null | undefined): boolean {
    const cleanWs = workspaceId?.trim();
    if (!cleanWs) return false;
    const memState = this.workspaceStateSeq.get(cleanWs);
    if (memState?.archived) {
      return true;
    }
    if (!memState && this.archivedWorkspaces.has(cleanWs)) {
      return true;
    }
    try {
      const diskState = this.store.getWorkspaceArchiveState();
      if (diskState.archivedWorkspaces.has(cleanWs)) {
        const diskEpoch = diskState.workspaceArchiveEpochs[cleanWs] ?? 0;
        if (!memState || diskEpoch > (memState.epoch ?? 0)) {
          this.archivedWorkspaces.add(cleanWs);
          return true;
        }
      }
    } catch {
      // Fall back to in-memory state when store is unreadable.
    }
    return false;
  }

  applyLiveAgentModeChange(agent: AgentContextInput, mode: MemoryMode): void {
    const existing = this.trackedContexts.get(agent.agentId);
    const mergedProjectId = agent.projectId ?? existing?.projectId;
    const mergedWorkspaceId = agent.workspaceId ?? existing?.workspaceId;
    const updatedCtx: AgentContextInput = {
      ...agent,
      projectId: mergedProjectId,
      workspaceId: mergedWorkspaceId,
      modeOverride: mode,
    };
    this.trackedContexts.set(agent.agentId, updatedCtx);
    if (mode === "on") {
      try {
        const curState = this.store.getState();
        const staleDisabledConvPolicy = curState.policies.find(
          (p) =>
            p.target.type === "conversation" &&
            p.target.id === agent.agentId &&
            !p.enabled,
        );
        if (staleDisabledConvPolicy) {
          this.update({
            policyUpdates: [{ ...staleDisabledConvPolicy, enabled: true }],
          });
        }
      } catch {
        // Non-fatal if store is uninitialized.
      }
    }
    this.setSessionMode(agent.agentId, mode);
    if (mode === "off") {
      this.agentIndex.removeAllForAgent(agent.agentId, mergedProjectId, mergedWorkspaceId);
    }
  }

  async applyLiveAgentModeChangeAsync(
    agent: AgentContextInput,
    mode: MemoryMode,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const existing = this.trackedContexts.get(agent.agentId);
    const mergedProjectId = agent.projectId ?? existing?.projectId;
    const mergedWorkspaceId = agent.workspaceId ?? existing?.workspaceId;
    const updatedCtx: AgentContextInput = {
      ...agent,
      projectId: mergedProjectId,
      workspaceId: mergedWorkspaceId,
      modeOverride: mode,
    };
    this.trackedContexts.set(agent.agentId, updatedCtx);
    if (mode === "on") {
      try {
        const curState = this.store.getState();
        const staleDisabledConvPolicy = curState.policies.find(
          (p) =>
            p.target.type === "conversation" &&
            p.target.id === agent.agentId &&
            !p.enabled,
        );
        if (staleDisabledConvPolicy) {
          await this.store.runWithLockAsync(
            () => this.update({ policyUpdates: [{ ...staleDisabledConvPolicy, enabled: true }] }),
            { signal: options?.signal },
          );
        }
      } catch {
        // Non-fatal if store is uninitialized.
      }
    }
    await this.setSessionModeAsync(agent.agentId, mode, options);
    if (mode === "off") {
      this.agentIndex.removeAllForAgent(agent.agentId, mergedProjectId, mergedWorkspaceId);
    }
  }

  syncAgentModeFromMetadata(
    agentId: string,
    metadataMode: MemoryMode | undefined,
    options?: { touchDiskIndexes?: boolean },
  ): void {
    if (metadataMode === undefined) {
      this.sessionModes.delete(agentId);
    } else {
      this.sessionModes.set(agentId, metadataMode);
    }
    const existing = this.trackedContexts.get(agentId);
    if (existing && existing.modeOverride !== metadataMode) {
      const updatedCtx: AgentContextInput = { ...existing, modeOverride: metadataMode };
      this.trackedContexts.set(agentId, updatedCtx);
      if (options?.touchDiskIndexes !== false) {
        if (metadataMode === "off") {
          this.agentIndex.removeAllForAgent(
            updatedCtx.agentId,
            updatedCtx.projectId,
            updatedCtx.workspaceId,
          );
        } else {
          this.refreshAgentIndex(updatedCtx);
        }
      }
    } else if (metadataMode === "off" && options?.touchDiskIndexes !== false) {
      this.agentIndex.removeAllForAgent(
        agentId,
        existing?.projectId,
        existing?.workspaceId,
      );
    }
  }

  async syncAgentModeFromMetadataAsync(
    agentId: string,
    metadataMode: MemoryMode | undefined,
    options?: { touchDiskIndexes?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    if (metadataMode === undefined) {
      this.sessionModes.delete(agentId);
    } else {
      this.sessionModes.set(agentId, metadataMode);
    }
    const existing = this.trackedContexts.get(agentId);
    if (existing && existing.modeOverride !== metadataMode) {
      const updatedCtx: AgentContextInput = { ...existing, modeOverride: metadataMode };
      this.trackedContexts.set(agentId, updatedCtx);
      if (options?.touchDiskIndexes !== false) {
        if (metadataMode === "off") {
          this.agentIndex.removeAllForAgent(
            updatedCtx.agentId,
            updatedCtx.projectId,
            updatedCtx.workspaceId,
          );
        } else {
          await this.refreshAgentIndexAsync(updatedCtx, undefined, {
            signal: options?.signal,
          });
        }
      }
    } else if (metadataMode === "off" && options?.touchDiskIndexes !== false) {
      this.agentIndex.removeAllForAgent(
        agentId,
        existing?.projectId,
        existing?.workspaceId,
      );
    }
  }

  setSessionMode(agentId: string, mode: MemoryMode | null): void {
    if (mode === null) {
      this.sessionModes.delete(agentId);
    } else {
      this.sessionModes.set(agentId, mode);
    }
    const tracked = this.trackedContexts.get(agentId);
    if (tracked) {
      const nextCtx = { ...tracked, modeOverride: mode ?? undefined };
      this.trackedContexts.set(agentId, nextCtx);
      if (mode === "off") {
        this.agentIndex.removeAllForAgent(
          nextCtx.agentId,
          nextCtx.projectId,
          nextCtx.workspaceId,
        );
      } else {
        this.refreshAgentIndex(nextCtx);
      }
    } else if (mode === "off") {
      this.agentIndex.removeAllForAgent(agentId);
    }
  }

  async setSessionModeAsync(
    agentId: string,
    mode: MemoryMode | null,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    if (mode === null) {
      this.sessionModes.delete(agentId);
    } else {
      this.sessionModes.set(agentId, mode);
    }
    const tracked = this.trackedContexts.get(agentId);
    if (tracked) {
      const nextCtx = { ...tracked, modeOverride: mode ?? undefined };
      this.trackedContexts.set(agentId, nextCtx);
      if (mode === "off") {
        this.agentIndex.removeAllForAgent(
          nextCtx.agentId,
          nextCtx.projectId,
          nextCtx.workspaceId,
        );
      } else {
        await this.refreshAgentIndexAsync(nextCtx, undefined, {
          signal: options?.signal,
        });
      }
    } else if (mode === "off") {
      this.agentIndex.removeAllForAgent(agentId);
    }
  }

  removeTrackedAgent(agentId: string): void {
    const tracked = this.trackedContexts.get(agentId);
    this.agentIndex.removeAllForAgent(agentId, tracked?.projectId, tracked?.workspaceId);
    if (tracked) {
      this.trackedContexts.delete(agentId);
    }
    this.sessionModes.delete(agentId);
  }

  getState(): MemoryState {
    return this.store.getState();
  }

  update(input: MemoryUpdateInput): MemoryState {
    if (input.createDetail) {
      const safety = validateMemoryFieldsSafety({
        title: input.createDetail.title,
        content: input.createDetail.content,
        keywords: input.createDetail.keywords,
      });
      if (!safety.ok) {
        throw new Error(`Rejected: ${safety.field} matches secret/credential pattern.`);
      }
    }
    if (input.editDetail) {
      const safety = validateMemoryFieldsSafety({
        title: input.editDetail.title,
        content: input.editDetail.content,
        keywords: input.editDetail.keywords,
      });
      if (!safety.ok) {
        throw new Error(`Rejected: ${safety.field} matches secret/credential pattern.`);
      }
    }
    if (input.summary !== undefined) {
      const safety = validateMemoryFieldsSafety({ content: input.summary });
      if (!safety.ok) {
        throw new Error("Rejected: summary matches secret/credential pattern.");
      }
    }

    const state = this.store.update(input);
    for (const policy of input.policyUpdates ?? []) {
      if (policy.target.type === "conversation") {
        this.sessionModes.delete(policy.target.id);
      }
    }

    if (state.settings.encryptAtRest) {
      const activePaths = new Set(
        Array.from(this.trackedContexts.values()).map((c) =>
          this.agentIndex.pathForAgent(c.agentId, c.projectId, c.workspaceId),
        ),
      );
      this.agentIndex.purgeLegacyPlaintextIndexes(activePaths);
    }

    this.refreshTrackedIndexes(state);
    this.onChanged(state);
    return state;
  }

  consolidate(now = Date.now()): {
    expiredCount: number;
    evictedCount: number;
    purgedCount: number;
    prunedIndexesCount: number;
    state: MemoryState;
  } {
    const preState = this.store.getState();
    if (!preState.settings.enabled) {
      return {
        expiredCount: 0,
        evictedCount: 0,
        purgedCount: 0,
        prunedIndexesCount: 0,
        state: preState,
      };
    }
    const res = this.store.consolidate(now);
    const state = this.store.getState();
    if (!state.settings.enabled) {
      return {
        expiredCount: 0,
        evictedCount: 0,
        purgedCount: 0,
        prunedIndexesCount: 0,
        state,
      };
    }
    const activePaths = new Set(
      Array.from(this.trackedContexts.values()).map((c) =>
        this.agentIndex.pathForAgent(c.agentId, c.projectId, c.workspaceId),
      ),
    );
    const prunedIndexesCount = state.settings.encryptAtRest
      ? 0
      : this.agentIndex.pruneStaleIndexes(activePaths, undefined, now);
    this.refreshTrackedIndexes(state);
    this.onChanged(state);
    return {
      expiredCount: res.expiredCount,
      evictedCount: res.evictedCount,
      purgedCount: res.purgedCount,
      prunedIndexesCount,
      state,
    };
  }

  async consolidateAsync(
    now = Date.now(),
    options?: { signal?: AbortSignal },
  ): Promise<{
    expiredCount: number;
    evictedCount: number;
    purgedCount: number;
    prunedIndexesCount: number;
    state: MemoryState;
  }> {
    if (options?.signal?.aborted) {
      return {
        expiredCount: 0,
        evictedCount: 0,
        purgedCount: 0,
        prunedIndexesCount: 0,
        state: this.store.getState(),
      };
    }
    const preState = this.store.getState();
    if (!preState.settings.enabled) {
      return {
        expiredCount: 0,
        evictedCount: 0,
        purgedCount: 0,
        prunedIndexesCount: 0,
        state: preState,
      };
    }
    const res = await this.store.consolidateAsync(now, options);
    const state = this.store.getState();
    if (options?.signal?.aborted || !state.settings.enabled) {
      return {
        expiredCount: res.expiredCount,
        evictedCount: res.evictedCount,
        purgedCount: res.purgedCount,
        prunedIndexesCount: 0,
        state,
      };
    }
    const activePaths = new Set(
      Array.from(this.trackedContexts.values()).map((c) =>
        this.agentIndex.pathForAgent(c.agentId, c.projectId, c.workspaceId),
      ),
    );
    const prunedIndexesCount = state.settings.encryptAtRest
      ? 0
      : this.agentIndex.pruneStaleIndexes(activePaths, undefined, now);
    this.refreshTrackedIndexes(state);
    this.onChanged(state);
    return {
      expiredCount: res.expiredCount,
      evictedCount: res.evictedCount,
      purgedCount: res.purgedCount,
      prunedIndexesCount,
      state,
    };
  }

  async applyScheduledCompaction(
    scope: MemoryScope,
    merges: ReadonlyArray<{
      sourceIds: readonly string[];
      title: string;
      category: MemoryCategory;
      content: string;
      keywords: readonly string[];
      importance: number;
    }>,
    options?: {
      retirements?: ReadonlyArray<{ id: string; reason?: string }>;
      expectedVersions?: ReadonlyMap<string, ExpectedCompactionSourceVersion>;
      expectedWorkspaceEpoch?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ mergedGroups: number; supersededCount: number; retiredCount: number }> {
    const normalizedScope = normalizeMemoryScope(scope);
    const res = await this.store.applyCompactedMergeBatchAsync(normalizedScope, merges, {
      retirements: options?.retirements,
      expectedVersions: options?.expectedVersions,
      signal: options?.signal,
      preCommitCheck: () => {
        if (options?.signal?.aborted) return false;
        if (normalizedScope.type === "workspace") {
          if (this.isWorkspaceArchived(normalizedScope.id)) {
            return false;
          }
          if (
            options?.expectedWorkspaceEpoch !== undefined &&
            this.getWorkspaceArchiveEpoch(normalizedScope.id) !==
              options.expectedWorkspaceEpoch
          ) {
            return false;
          }
        }
        return true;
      },
    });
    if (res.mergedGroups > 0 || res.retiredCount > 0) {
      const state = this.store.getState();
      this.refreshTrackedIndexes(state);
      this.onChanged(state);
    }
    return res;
  }

  recordQueryAccessUnderActiveLock(
    agent: AgentContextInput,
    memoryIds: readonly string[],
  ): number {
    if (memoryIds.length === 0) return 0;
    const state = this.store.getState();
    const context = this.resolveAgentContext(agent, state);
    if (!state.settings.enabled || context.mode !== "on" || context.scopes.length === 0) {
      return 0;
    }
    const visibleIds = memoryIds.filter((id) => {
      const entry = this.store.getCatalogEntry(id);
      return entry !== null && isMemoryScopeVisible(entry.scope, context.scopes);
    });
    if (visibleIds.length === 0) return 0;
    return this.store.recordUsageUnderActiveLock(agent.agentId, visibleIds);
  }

  async recordQueryAccessAsync(
    agent: AgentContextInput,
    memoryIds: readonly string[],
  ): Promise<void> {
    if (memoryIds.length === 0) return;
    await this.store.runWithLockAsync(() => {
      this.recordQueryAccessUnderActiveLock(agent, memoryIds);
    });
  }

  promoteMemory(
    id: string,
    targetScope: MemoryScope,
  ): { promoted: MemoryDetail | null; state: MemoryState } {
    const normalizedTarget = normalizeMemoryScope(targetScope);
    if (
      normalizedTarget.type === "workspace" &&
      this.isWorkspaceArchived(normalizedTarget.id)
    ) {
      throw new Error(
        `Cannot promote memory into archived workspace "${normalizedTarget.id ?? ""}".`,
      );
    }
    return this.store.runWithLock(() => {
      const entry = this.store.getCatalogEntry(id);
      if (!entry || effectiveMemoryStatus(entry) !== "active") {
        return { promoted: null, state: this.store.getState() };
      }
      const state = this.update({
        editDetail: {
          id: entry.id,
          scope: normalizedTarget,
        },
      });
      const promoted = state.details.find((item) => item.id === entry.id) ?? null;
      return { promoted, state };
    });
  }

  saveAgentMemory(
    agent: AgentContextInput,
    input: {
      title: string;
      content: string;
      category: MemoryCategory;
      keywords: string[];
      scope: MemoryScope;
      importance: number;
      origin?: "automatic" | "explicit";
      hostOnly?: boolean;
      appliesToHostId?: string;
    },
  ): MemoryDetail {
    const normalizedScope = normalizeMemoryScope(input.scope);
    if (
      normalizedScope.type === "workspace" &&
      this.isWorkspaceArchived(normalizedScope.id)
    ) {
      throw new Error("Cannot save workspace memory after the workspace has been archived.");
    }
    if (this.isWorkspaceArchived(agent.workspaceId) && normalizedScope.type === "workspace") {
      throw new Error("Cannot save workspace memory for an archived workspace.");
    }

    return this.store.runWithLock(() => {
      const state = this.store.getState();
      const settings = normalizeMemorySettings(state.settings);
      const context = this.resolveAgentContext(agent, state);

      if (!settings.enabled || context.mode !== "on") {
        throw new Error(
          !settings.enabled
            ? "Shared memory is globally disabled."
            : `Cannot save memory while agent memory mode is "${context.mode}".`,
        );
      }

      if (!isMemoryScopeVisible(normalizedScope, context.scopes)) {
        throw new Error(
          `Scope "${normalizedScope.type}${normalizedScope.id ? `:${normalizedScope.id}` : ""}" is not active or enabled for this agent.`,
        );
      }

      // Agent-initiated saves default to `automatic` so idle TTL & negative-feedback eviction apply.
      // Subagents never receive explicit protection.
      const effectiveOrigin = agent.isSubagent ? "automatic" : (input.origin ?? "automatic");

      const outcome = this.store.upsertExtractedMemoryWithStatus({
        title: input.title,
        content: input.content,
        category: input.category,
        keywords: input.keywords,
        confidence: 1,
        importance: input.importance,
        scope: normalizedScope,
        origin: effectiveOrigin,
        sensitive: containsSensitivePersonalData(`${input.title}\n${input.content}`),
        hostOnly: input.hostOnly,
        appliesToHostId: input.appliesToHostId,
        sourceAgentId: agent.agentId,
      });

      if (!outcome.detail) {
        throw new Error("Failed to persist memory.");
      }

      if (outcome.changed) {
        const afterSave = this.store.getState();
        if (
          settings.autoConsolidate &&
          afterSave.statusCounts.active > settings.maxActiveMemories
        ) {
          this.store.consolidate();
        }
        const finalState = this.store.getState();
        this.refreshTrackedIndexes(finalState);
        this.onChanged(finalState);
      }

      return outcome.detail;
    });
  }

  submitAgentFeedback(
    agent: AgentContextInput,
    id: string,
    value: MemoryFeedbackValue,
  ): MemoryCatalogDetailSummary {
    if (agent.isSubagent) {
      throw new Error(
        "Subagents may only read memories and share findings via memory_save; invalidating memories is restricted to primary agents.",
      );
    }
    return this.store.runWithLock(() => {
      const state = this.store.getState();
      const settings = normalizeMemorySettings(state.settings);
      const context = this.resolveAgentContext(agent, state);

      if (!settings.enabled || context.mode !== "on") {
        throw new Error(
          !settings.enabled
            ? "Shared memory is globally disabled."
            : `Cannot modify memory feedback while agent memory mode is "${context.mode}".`,
        );
      }

      const entry = this.store.getCatalogEntry(id);
      if (!entry || !isMemoryScopeVisible(entry.scope, context.scopes)) {
        throw new Error(`Memory "${id}" not found or out of scope.`);
      }
      if (
        value !== "helpful" &&
        entry.appliesToHostId &&
        entry.appliesToHostId !== state.hostId
      ) {
        throw new Error(
          `Memory "${id}" belongs to host "${entry.appliesToHostId}" (current host is "${state.hostId}"); agents cannot invalidate another host's environment memory.`,
        );
      }

      this.update({ feedback: { id, value } });
      return { id: entry.id, title: entry.title };
    });
  }

  forgetAgentMemories(
    agent: AgentContextInput,
    input: { ids?: readonly string[]; query?: string },
  ): number {
    if (agent.isSubagent) {
      throw new Error(
        "Subagents may only read memories and share findings via memory_save; deleting memories is restricted to primary agents.",
      );
    }
    return this.store.runWithLock(() => {
      const state = this.store.getState();
      const settings = normalizeMemorySettings(state.settings);
      const context = this.resolveAgentContext(agent, state);

      if (!settings.enabled || context.mode !== "on") {
        throw new Error(
          !settings.enabled
            ? "Shared memory is globally disabled."
            : `Cannot delete memories while agent memory mode is "${context.mode}".`,
        );
      }

      if (context.scopes.length === 0) {
        return 0;
      }

      if (input.ids && input.ids.length > 0) {
        const visibleIds: string[] = [];
        let blockedForeignCount = 0;
        for (const id of input.ids) {
          const entry = this.store.getCatalogEntry(id);
          if (!entry || !isMemoryScopeVisible(entry.scope, context.scopes)) continue;
          if (entry.appliesToHostId && entry.appliesToHostId !== state.hostId) {
            blockedForeignCount += 1;
            continue;
          }
          visibleIds.push(id);
        }
        if (visibleIds.length === 0 && blockedForeignCount > 0) {
          throw new Error(
            `Cannot delete memories bound to another host from current host "${state.hostId}".`,
          );
        }
        if (visibleIds.length > 0) {
          this.update({ deleteDetailIds: visibleIds });
        }
        return visibleIds.length;
      }

      if (input.query?.trim()) {
        const scopedDetails = this.store
          .getDetailsForScopes(context.scopes)
          .filter((d) => !d.appliesToHostId || d.appliesToHostId === state.hostId);
        const matches = matchMemoriesForForget(input.query.trim(), scopedDetails, context.scopes);
        const matchedIds = matches.slice(0, 10).map((d) => d.id);
        if (matchedIds.length > 0) {
          this.update({ deleteDetailIds: matchedIds });
        }
        return matchedIds.length;
      }

      return 0;
    });
  }

  archiveWorkspaceMemories(
    workspaceId: string,
    projectId: string | undefined,
    promoteHighValue: boolean,
    options?: {
      alreadyIncrementedEpoch?: boolean;
      archivedAtIso?: string;
      preArchiveMemoryIds?: ReadonlySet<string>;
    },
  ): { promotedTitles: string[]; expiredCount: number; state: MemoryState } {
    if (!options?.alreadyIncrementedEpoch) {
      this.beginWorkspaceArchive(workspaceId, { persistNow: true });
    }

    return this.store.runWithLock(() => {
      const current = this.store.getState();
      // If the workspace was reopened while this archive task waited on `writeQueue`, NEVER re-mark it archived
      // and only process memories belonging to the pre-archive workspace snapshot!
      const cutoffIso = options?.archivedAtIso;
      const preIds = options?.preArchiveMemoryIds;
      const wsKey = memoryScopeKey({ type: "workspace", id: workspaceId });
      const wsDetails = current.details.filter(
        (detail) =>
          effectiveMemoryStatus(detail) === "active" &&
          memoryScopeKey(detail.scope) === wsKey &&
          (preIds ? preIds.has(detail.id) : !cutoffIso || detail.createdAt <= cutoffIso),
      );

      const promotedTitles: string[] = [];
      let expiredCount = 0;

      for (const detail of wsDetails) {
        const negativeDominated = detail.unhelpfulCount > detail.helpfulCount;
        const isHighValue =
          !negativeDominated && (detail.helpfulCount > 0 || detail.importance >= 0.85);

        if (promoteHighValue && projectId?.trim() && isHighValue) {
          this.store.update({
            editDetail: {
              id: detail.id,
              scope: { type: "project", id: projectId.trim() },
            },
          });
          promotedTitles.push(detail.title);
        } else {
          this.store.update({
            editDetail: {
              id: detail.id,
              status: "expired",
            },
          });
          expiredCount += 1;
        }
      }

      const state = this.store.getState();
      if (promotedTitles.length > 0 || expiredCount > 0) {
        this.refreshTrackedIndexes(state);
        this.onChanged(state);
      }
      return { promotedTitles, expiredCount, state };
    });
  }

  systemPromptForAgent(
    agentId: string,
    options?: {
      projectId?: string;
      workspaceId?: string;
      isSubagent?: boolean;
    },
  ): string {
    const state = this.store.getState();
    return this.agentIndex.systemPromptForAgent(agentId, {
      projectId: options?.projectId,
      workspaceId: options?.workspaceId,
      currentHostId: state.hostId,
      isSubagent: options?.isSubagent,
      encryptedAtRest: state.settings.encryptAtRest,
      proactiveStewardship: state.settings.autoExtract,
    });
  }

  resolveAgentContext(
    agent: AgentContextInput,
    state: MemoryState = this.store.getState(),
  ): ResolvedAgentMemoryContext {
    const availableScopes: MemoryScope[] = [{ type: "global" }];
    if (agent.projectId?.trim()) {
      availableScopes.push({ type: "project", id: agent.projectId.trim() });
    }
    if (agent.assistantId?.trim()) {
      availableScopes.push({ type: "assistant", id: agent.assistantId.trim() });
    }
    if (agent.workspaceId?.trim()) {
      availableScopes.push({ type: "workspace", id: agent.workspaceId.trim() });
    }

    const effectiveOverride =
      agent.modeOverride !== undefined ? agent.modeOverride : this.sessionModes.get(agent.agentId);

    const conversation = resolveConversationPolicy({
      policies: state.policies,
      agentId: agent.agentId,
      sessionMode: effectiveOverride,
    });

    const scoped = resolveScopePolicies({
      availableScopes,
      policies: state.scopePolicies,
    });

    return {
      mode: conversation.mode,
      scopes: scoped.scopes,
      extractionInstructions: [
        ...scoped.extractionInstructions,
        ...conversation.extractionInstructions,
      ],
    };
  }

  refreshAgentIndex(
    agent: AgentContextInput,
    preloadedState?: MemoryState,
    options?: { forceWriteDisabledStub?: boolean },
  ): {
    indexPath: string;
    systemPrompt: string;
    context: ResolvedAgentMemoryContext;
  } {
    if (agent.modeOverride !== undefined) {
      this.sessionModes.set(agent.agentId, agent.modeOverride);
    }
    this.trackedContexts.set(agent.agentId, agent);
    const state = preloadedState ?? this.store.getState();
    const settings = normalizeMemorySettings(state.settings);
    const context = this.resolveAgentContext(agent, state);
    const indexPath = this.agentIndex.pathForAgent(
      agent.agentId,
      agent.projectId,
      agent.workspaceId,
    );

    // Pure read-only sessions NEVER write index files or lock files on disk!
    if (context.mode === "read-only") {
      return {
        indexPath,
        systemPrompt: this.agentIndex.systemPromptForAgent(agent.agentId, {
          projectId: agent.projectId,
          workspaceId: agent.workspaceId,
          currentHostId: state.hostId,
          isSubagent: agent.isSubagent,
          encryptedAtRest: settings.encryptAtRest,
          readOnly: true,
        }),
        context,
      };
    }

    const enabled = settings.enabled && context.mode !== "off" && context.scopes.length > 0;
    if (enabled || options?.forceWriteDisabledStub) {
      this.agentIndex.write({
        agentId: agent.agentId,
        projectId: agent.projectId,
        workspaceId: agent.workspaceId,
        state,
        enabled,
        scopes: context.scopes,
        isStoreEncryptedNow: () => this.store.hasEncryptedDataOnDisk(),
        loadFreshRenderInputUnderLock: () => {
          const latestState = this.store.getState();
          const latestSettings = normalizeMemorySettings(latestState.settings);
          const latestContext = this.resolveAgentContext(agent, latestState);
          const latestEnabled =
            latestSettings.enabled &&
            latestContext.mode !== "off" &&
            latestContext.scopes.length > 0;
          return {
            state: latestState,
            enabled: latestEnabled,
            scopes: latestContext.scopes,
          };
        },
      });
    }

    return {
      indexPath,
      systemPrompt: this.agentIndex.systemPromptForAgent(agent.agentId, {
        projectId: agent.projectId,
        workspaceId: agent.workspaceId,
        currentHostId: state.hostId,
        isSubagent: agent.isSubagent,
        encryptedAtRest: settings.encryptAtRest,
        proactiveStewardship: settings.autoExtract,
      }),
      context,
    };
  }

  async refreshAgentIndexAsync(
    agent: AgentContextInput,
    preloadedState?: MemoryState,
    options?: { forceWriteDisabledStub?: boolean; signal?: AbortSignal },
  ): Promise<{
    indexPath: string;
    systemPrompt: string;
    context: ResolvedAgentMemoryContext;
  }> {
    if (agent.modeOverride !== undefined) {
      this.sessionModes.set(agent.agentId, agent.modeOverride);
    }
    this.trackedContexts.set(agent.agentId, agent);
    const state = preloadedState ?? this.store.getState();
    const settings = normalizeMemorySettings(state.settings);
    const context = this.resolveAgentContext(agent, state);
    const indexPath = this.agentIndex.pathForAgent(
      agent.agentId,
      agent.projectId,
      agent.workspaceId,
    );

    // Pure read-only sessions NEVER write index files or lock files on disk!
    if (context.mode === "read-only") {
      return {
        indexPath,
        systemPrompt: this.agentIndex.systemPromptForAgent(agent.agentId, {
          projectId: agent.projectId,
          workspaceId: agent.workspaceId,
          currentHostId: state.hostId,
          isSubagent: agent.isSubagent,
          encryptedAtRest: settings.encryptAtRest,
          readOnly: true,
        }),
        context,
      };
    }

    const enabled = settings.enabled && context.mode !== "off" && context.scopes.length > 0;
    if (enabled || options?.forceWriteDisabledStub) {
      await this.agentIndex.writeAsync(
        {
          agentId: agent.agentId,
          projectId: agent.projectId,
          workspaceId: agent.workspaceId,
          state,
          enabled,
          scopes: context.scopes,
          isStoreEncryptedNow: () => this.store.hasEncryptedDataOnDisk(),
          loadFreshRenderInputUnderLock: () => {
            const latestState = this.store.getState();
            const latestSettings = normalizeMemorySettings(latestState.settings);
            const latestContext = this.resolveAgentContext(agent, latestState);
            const latestEnabled =
              latestSettings.enabled &&
              latestContext.mode !== "off" &&
              latestContext.scopes.length > 0;
            return {
              state: latestState,
              enabled: latestEnabled,
              scopes: latestContext.scopes,
            };
          },
        },
        { signal: options?.signal },
      );
    }

    return {
      indexPath,
      systemPrompt: this.agentIndex.systemPromptForAgent(agent.agentId, {
        projectId: agent.projectId,
        workspaceId: agent.workspaceId,
        currentHostId: state.hostId,
        isSubagent: agent.isSubagent,
        encryptedAtRest: settings.encryptAtRest,
        proactiveStewardship: settings.autoExtract,
      }),
      context,
    };
  }

  notifyExternalStateChanged(state: MemoryState): void {
    this.refreshTrackedIndexes(state);
    this.onChanged(state);
  }

  private refreshTrackedIndexes(state: MemoryState): void {
    for (const ctx of this.trackedContexts.values()) {
      try {
        const latestOverride = this.sessionModes.get(ctx.agentId);
        const mergedCtx: AgentContextInput = {
          ...ctx,
          modeOverride: latestOverride,
        };
        if (latestOverride === "off") {
          this.agentIndex.removeForAgent(
            mergedCtx.agentId,
            mergedCtx.projectId,
            mergedCtx.workspaceId,
          );
        } else {
          this.refreshAgentIndex(mergedCtx, state);
        }
      } catch {
        // Never block mutations if one index file cannot be refreshed.
      }
    }
  }

  prepareTurn(agent: AgentContextInput, prompt: string): PrepareTurnResult {
    const command = parseMemoryCommand(prompt);
    if (command?.type === "set-mode") {
      this.setSessionMode(agent.agentId, command.mode);
      const refreshed = this.refreshAgentIndex(
        { ...agent, modeOverride: command.mode },
        undefined,
        { forceWriteDisabledStub: command.mode === "off" },
      );
      const label =
        command.mode === "on"
          ? "enabled (read + learn)"
          : command.mode === "read-only"
            ? "read-only (read only, skip learning)"
            : "disabled";
      return {
        handledCommand: true,
        commandReply: `Personal memory is now ${label} for agent "${agent.agentId}".`,
        prompt,
        ...refreshed,
      };
    }

    if (command?.type === "forget") {
      if (agent.isSubagent) {
        const refreshed = this.refreshAgentIndex(agent);
        return {
          handledCommand: true,
          commandError: true,
          commandReply: "Subagents cannot forget shared memories.",
          prompt,
          ...refreshed,
        };
      }
      return this.store.runWithLock(() => {
        const state = this.store.getState();
        const context = this.resolveAgentContext(agent, state);
        if (!state.settings.enabled || context.mode !== "on") {
          const refreshed = this.refreshAgentIndex(agent, state);
          return {
            handledCommand: true,
            commandError: true,
            commandReply: !state.settings.enabled
              ? "Cannot forget memories while shared memory is globally disabled."
              : `Cannot forget memories while mode is "${context.mode}".`,
            prompt,
            ...refreshed,
          };
        }
        if (context.scopes.length === 0) {
          const refreshed = this.refreshAgentIndex(agent, state);
          return {
            handledCommand: true,
            commandReply: "No matching memory was found to forget.",
            prompt,
            ...refreshed,
          };
        }

        const scopedDetails = this.store
          .getDetailsForScopes(context.scopes)
          .filter((d) => !d.appliesToHostId || d.appliesToHostId === state.hostId);
        const memoryIds = command.all
          ? scopedDetails.map((d) => d.id)
          : matchMemoriesForForget(command.query, scopedDetails, context.scopes)
              .slice(0, 12)
              .map((d) => d.id);

        let reply: string;
        if (memoryIds.length === 0) {
          reply = "No matching memory was found to forget.";
        } else {
          this.update({ deleteDetailIds: memoryIds });
          reply = `Deleted ${memoryIds.length} matching ${memoryIds.length === 1 ? "memory" : "memories"}.`;
        }
        const refreshed = this.refreshAgentIndex(agent);
        return {
          handledCommand: true,
          commandReply: reply,
          prompt,
          ...refreshed,
        };
      });
    }

    const refreshed = this.refreshAgentIndex(agent);
    return {
      handledCommand: false,
      prompt,
      ...refreshed,
    };
  }

  search(
    query: string,
    agent: AgentContextInput,
    options?: { limit?: number; scopeType?: MemoryScope["type"]; includeBaseline?: boolean },
  ): MemoryRetrievalMatch[] {
    const state = this.store.getState();
    const context = this.resolveAgentContext(agent, state);
    if (!state.settings.enabled || context.mode === "off" || context.scopes.length === 0) {
      return [];
    }
    const targetScopes = options?.scopeType
      ? context.scopes.filter((s) => s.type === options.scopeType)
      : context.scopes;
    if (targetScopes.length === 0) {
      return [];
    }
    const details = this.store.getDetailsForScopes(targetScopes);
    return retrieveRelevantMemoryMatches(query, details, {
      limit: options?.limit ?? state.settings.maxRetrievedDetails,
      maxCandidates: state.settings.maxCandidates,
      scopes: targetScopes,
      includeBaseline: options?.includeBaseline,
    });
  }

  readDetail(id: string, agent?: AgentContextInput): MemoryDetail | null {
    const trimmedId = id.trim();
    if (!trimmedId) return null;

    if (agent) {
      const state = this.store.getState();
      const context = this.resolveAgentContext(agent, state);
      if (!state.settings.enabled || context.mode === "off" || context.scopes.length === 0) {
        return null;
      }

      if (trimmedId === SUMMARY_MEMORY_ID) {
        if (!context.scopes.some((s) => s.type === "global")) return null;
        const summary = state.summary;
        const now = new Date().toISOString();
        return {
          id: SUMMARY_MEMORY_ID,
          title: "Global memory overview",
          category: "preference",
          keywords: ["summary", "overview"],
          path: state.summaryPath,
          charCount: summary.length,
          content: summary || "(empty personal overview)",
          confidence: 1,
          sourceAgentIds: ["user"],
          createdAt: now,
          updatedAt: now,
          lastAccessedAt: now,
          scope: { type: "global" },
          origin: "explicit",
          status: "active",
          importance: 1,
          sourceRefs: [],
          validFrom: null,
          validUntil: null,
          supersedes: [],
          useCount: 0,
          helpfulCount: 0,
          unhelpfulCount: 0,
          lastUsedAt: null,
          sensitive: false,
          encrypted: state.settings.encryptAtRest,
        };
      }

      // Pure read-only lookup: `memory_read` never acquires `.store.lock` or mutates `catalog.json` on disk!
      return this.store.readScopedDetailAtomically({
        id: trimmedId,
        scopes: context.scopes,
      });
    }

    return this.store.getDetail(trimmedId);
  }

  enqueueTurnExtraction(input: CompletedTurnInput): Promise<TurnExtractionResult> {
    if (input.signal?.aborted) {
      return Promise.resolve({ stored: 0, titles: [], skippedReason: "aborted" });
    }
    if (input.agent.isSubagent) {
      return Promise.resolve({ stored: 0, titles: [], skippedReason: "subagent-explicit-only" });
    }
    const enqueuedArchiveEpoch =
      input.expectedArchiveEpoch ?? this.getWorkspaceArchiveEpoch(input.agent.workspaceId);
    if (
      this.isWorkspaceArchived(input.agent.workspaceId) ||
      this.getWorkspaceArchiveEpoch(input.agent.workspaceId) !== enqueuedArchiveEpoch
    ) {
      return Promise.resolve({ stored: 0, titles: [], skippedReason: "workspace-archived" });
    }

    const state = this.store.getState();
    const settings = normalizeMemorySettings(state.settings);
    const context = this.resolveAgentContext(input.agent, state);

    if (!settings.enabled || !settings.autoExtract || context.mode !== "on") {
      return Promise.resolve({ stored: 0, titles: [], skippedReason: "disabled-or-readonly" });
    }
    if (parseMemoryCommand(input.prompt)) {
      return Promise.resolve({ stored: 0, titles: [], skippedReason: "memory-command" });
    }
    if (this.pendingExtractions >= MAX_PENDING_EXTRACTIONS) {
      return Promise.resolve({ stored: 0, titles: [], skippedReason: "queue-full" });
    }

    const turnKey = `${input.agent.agentId}:${input.turnId ?? input.timestamp ?? `${Date.now()}-${Math.random()}`}`;
    if (this.queuedTurnKeys.has(turnKey)) {
      return Promise.resolve({ stored: 0, titles: [], skippedReason: "duplicate-turn" });
    }

    this.queuedTurnKeys.add(turnKey);
    this.pendingExtractions += 1;
    this.store.setPendingExtractions(this.pendingExtractions);

    let resolveTask!: (val: TurnExtractionResult) => void;
    const taskPromise = new Promise<TurnExtractionResult>((resolve) => {
      resolveTask = resolve;
    });

    this.extractionQueue = this.extractionQueue
      .then(async () => {
        const result = await this.extractTurnNow(input, enqueuedArchiveEpoch);
        resolveTask(result);
      })
      .catch(async (error: unknown) => {
        if (input.signal?.aborted) {
          resolveTask({ stored: 0, titles: [], skippedReason: "aborted" });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        try {
          await this.store.recordExtractionErrorAsync(message);
        } catch {
          // Never leave caller promise unsettled if persisting error status fails.
        }
        resolveTask({ stored: 0, titles: [], skippedReason: `error:${message}` });
      })
      .finally(() => {
        this.queuedTurnKeys.delete(turnKey);
        this.pendingExtractions = Math.max(0, this.pendingExtractions - 1);
        this.store.setPendingExtractions(this.pendingExtractions);
      });

    return taskPromise;
  }

  async extractTurnNow(
    input: CompletedTurnInput,
    expectedArchiveEpoch?: number,
  ): Promise<TurnExtractionResult> {
    if (input.signal?.aborted) {
      return { stored: 0, titles: [], skippedReason: "aborted" };
    }
    if (input.agent.isSubagent) {
      return { stored: 0, titles: [], skippedReason: "subagent-explicit-only" };
    }
    const startArchiveEpoch =
      expectedArchiveEpoch ??
      input.expectedArchiveEpoch ??
      this.getWorkspaceArchiveEpoch(input.agent.workspaceId);
    if (
      this.isWorkspaceArchived(input.agent.workspaceId) ||
      this.getWorkspaceArchiveEpoch(input.agent.workspaceId) !== startArchiveEpoch
    ) {
      return { stored: 0, titles: [], skippedReason: "workspace-archived" };
    }

    const pinnedWorkspaceId =
      input.expectedWorkspaceId !== undefined
        ? input.expectedWorkspaceId
        : (input.agent.workspaceId ?? null);
    if ((input.agent.workspaceId ?? null) !== pinnedWorkspaceId) {
      return { stored: 0, titles: [], skippedReason: "workspace-changed" };
    }

    let preExtractAgent = input.agent;
    if (this.resolveLiveAgentPlacement) {
      try {
        const livePlacement = await this.resolveLiveAgentPlacement(input.agent.agentId);
        if (input.signal?.aborted) {
          return { stored: 0, titles: [], skippedReason: "aborted" };
        }
        if ((livePlacement.workspaceId ?? null) !== pinnedWorkspaceId) {
          return { stored: 0, titles: [], skippedReason: "workspace-changed" };
        }
        preExtractAgent = { ...input.agent, modeOverride: livePlacement.mode };
      } catch {
        return { stored: 0, titles: [], skippedReason: "live-mode-check-failed" };
      }
    } else if (this.resolveLiveAgentMode) {
      try {
        const preLiveMode = await this.resolveLiveAgentMode(input.agent.agentId);
        if (input.signal?.aborted) {
          return { stored: 0, titles: [], skippedReason: "aborted" };
        }
        preExtractAgent = { ...input.agent, modeOverride: preLiveMode };
      } catch {
        return { stored: 0, titles: [], skippedReason: "live-mode-check-failed" };
      }
    }

    const initialState = this.store.getState();
    const initialSettings = normalizeMemorySettings(initialState.settings);
    const initialContext = this.resolveAgentContext(preExtractAgent, initialState);

    if (
      !initialSettings.enabled ||
      !initialSettings.autoExtract ||
      initialContext.mode !== "on" ||
      initialContext.scopes.length === 0
    ) {
      if (preExtractAgent.modeOverride !== undefined) {
        await this.syncAgentModeFromMetadataAsync(
          preExtractAgent.agentId,
          preExtractAgent.modeOverride,
          { signal: input.signal },
        );
      }
      return { stored: 0, titles: [], skippedReason: "disabled" };
    }

    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          input.agent.agentId,
          input.turnId ?? "",
          input.agent.projectId ?? "",
          input.agent.workspaceId ?? "",
          input.prompt.trim(),
          input.answer.trim(),
        ]),
      )
      .digest("hex")
      .slice(0, 24);
    if (this.store.hasProcessedTurnFingerprint(fingerprint)) {
      return { stored: 0, titles: [], skippedReason: "duplicate-turn" };
    }

    const scopedDetails = this.store.getDetailsForScopes(initialContext.scopes);
    const related = retrieveRelevantMemoryMatches(
      `${input.prompt}\n${input.answer}`,
      scopedDetails,
      {
        limit: 6,
        maxCandidates: initialSettings.maxCandidates,
        scopes: initialContext.scopes,
      },
    ).map((m) => m.detail);
    const allowedRelatedById = new Map(related.map((m) => [m.id, m]));

    let candidates;
    try {
      candidates = await this.extractor.extract(
        {
          prompt: input.prompt,
          answer: input.answer,
          relatedMemories: related,
          scopes: initialContext.scopes,
          extractionInstructions: initialContext.extractionInstructions,
          runtimeContext: input.runtimeContext,
        },
        input.signal,
      );
    } catch (err) {
      if (input.signal?.aborted) {
        return { stored: 0, titles: [], skippedReason: "aborted" };
      }
      throw err;
    }

    const explicit = isExplicitMemoryRequest(input.prompt);
    const sourceRef: MemorySourceRef = {
      agentId: input.agent.agentId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      timestamp: input.timestamp ?? new Date().toISOString(),
    };

    return this.enqueueWrite(async () => {
      try {
        // Acquire cross-process `.store.lock` BEFORE refreshing live host mode so no mode change or cross-process write can interleave!
        return await this.store.runWithLockAsync(
          async () => {
            if (input.signal?.aborted) {
              return { stored: 0, titles: [], skippedReason: "aborted" };
            }
            if (
              this.isWorkspaceArchived(input.agent.workspaceId) ||
              this.getWorkspaceArchiveEpoch(input.agent.workspaceId) !== startArchiveEpoch
            ) {
              return { stored: 0, titles: [], skippedReason: "workspace-archived" };
            }

            let liveModeOverride = input.agent.modeOverride;
            if (this.resolveLiveAgentPlacement) {
              try {
                const livePlacement = await this.resolveLiveAgentPlacement(input.agent.agentId);
                if ((livePlacement.workspaceId ?? null) !== pinnedWorkspaceId) {
                  if (input.turnEpochKey) {
                    this.store.consumeActiveTurnEpoch(input.turnEpochKey);
                  }
                  return { stored: 0, titles: [], skippedReason: "workspace-changed" };
                }
                liveModeOverride = livePlacement.mode;
              } catch {
                return { stored: 0, titles: [], skippedReason: "live-mode-check-failed" };
              }
            } else if (this.resolveLiveAgentMode) {
              try {
                liveModeOverride = await this.resolveLiveAgentMode(input.agent.agentId);
              } catch {
                return { stored: 0, titles: [], skippedReason: "live-mode-check-failed" };
              }
            }
            // Check AbortSignal & archive epoch IMMEDIATELY after `await` BEFORE mutating any index or reloading disk!
            if (input.signal?.aborted) {
              return { stored: 0, titles: [], skippedReason: "aborted" };
            }
            if (
              this.isWorkspaceArchived(input.agent.workspaceId) ||
              this.getWorkspaceArchiveEpoch(input.agent.workspaceId) !== startArchiveEpoch
            ) {
              return { stored: 0, titles: [], skippedReason: "workspace-archived" };
            }

            const commitAgent: AgentContextInput = {
              ...input.agent,
              modeOverride: liveModeOverride,
            };

            const preState = this.store.getState();
            const preSettings = normalizeMemorySettings(preState.settings);
            const preContext = this.resolveAgentContext(commitAgent, preState);
            if (
              !preSettings.enabled ||
              !preSettings.autoExtract ||
              preContext.mode !== "on" ||
              preContext.scopes.length === 0
            ) {
              this.syncAgentModeFromMetadata(input.agent.agentId, liveModeOverride);
              return { stored: 0, titles: [], skippedReason: "disabled-at-commit" };
            }

            this.store.reloadForWriteUnderActiveLock();
            this.syncAgentModeFromMetadata(input.agent.agentId, liveModeOverride);

            const commitState = this.store.getState();
            const commitSettings = normalizeMemorySettings(commitState.settings);
            const commitContext = this.resolveAgentContext(commitAgent, commitState);
            if (
              !commitSettings.enabled ||
              !commitSettings.autoExtract ||
              commitContext.mode !== "on" ||
              commitContext.scopes.length === 0
            ) {
              return { stored: 0, titles: [], skippedReason: "disabled-at-commit" };
            }
            if (this.store.hasProcessedTurnFingerprint(fingerprint)) {
              if (input.turnEpochKey) {
                this.store.consumeActiveTurnEpoch(input.turnEpochKey);
              }
              return { stored: 0, titles: [], skippedReason: "duplicate-turn" };
            }

            const titles: string[] = [];
            for (const item of candidates) {
              if (
                !canStoreExtractedMemory({
                  category: item.category,
                  requestedScope: item.scopeType,
                  scopes: commitContext.scopes,
                })
              ) {
                continue;
              }
              const decision = evaluateMemoryExtractionCandidate({
                candidate: item,
                explicit,
                settings: commitSettings,
              });
              if (!decision.accepted) continue;

              const targetScope = selectMemoryScope(
                item.scopeType,
                commitContext.scopes,
                item.category,
              );
              const approvedExisting = item.id ? allowedRelatedById.get(item.id) : undefined;
              const verifiedRevisionId =
                approvedExisting &&
                memoryScopeKey(approvedExisting.scope) === memoryScopeKey(targetScope) &&
                (!approvedExisting.appliesToHostId ||
                  approvedExisting.appliesToHostId === commitState.hostId)
                  ? approvedExisting.id
                  : undefined;

              const safeAppliesToHostId =
                item.appliesToHostId && item.appliesToHostId.trim() === commitState.hostId
                  ? commitState.hostId
                  : undefined;

              const outcome = this.store.upsertExtractedMemoryWithStatus({
                ...item,
                id: verifiedRevisionId,
                title: decision.title,
                content: decision.content,
                keywords: decision.keywords,
                scope: targetScope,
                origin: explicit ? "explicit" : "automatic",
                sensitive: decision.sensitive,
                appliesToHostId: safeAppliesToHostId,
                sourceAgentId: commitAgent.agentId,
                sourceRef,
              });
              if (outcome.detail && outcome.changed) {
                titles.push(outcome.detail.title);
              }
            }

            this.store.markTurnFingerprintProcessed(fingerprint);
            if (input.turnEpochKey) {
              this.store.consumeActiveTurnEpoch(input.turnEpochKey);
            }

            if (titles.length > 0) {
              this.completedExtractionsSinceConsolidation += 1;
              if (
                commitSettings.autoConsolidate &&
                this.completedExtractionsSinceConsolidation >= CONSOLIDATE_EVERY_EXTRACTIONS
              ) {
                this.store.consolidate();
                this.completedExtractionsSinceConsolidation = 0;
              }
              const updatedState = this.store.getState();
              this.refreshTrackedIndexes(updatedState);
              this.onChanged(updatedState);
            }

            return { stored: titles.length, titles };
          },
          { signal: input.signal, skipInitialReload: true },
        );
      } catch (err) {
        if (input.signal?.aborted) {
          return { stored: 0, titles: [], skippedReason: "aborted" };
        }
        throw err;
      }
    });
  }

  getSyncSnapshot(): MemorySyncSnapshot {
    return this.store.getSyncSnapshot();
  }

  mergeSyncSnapshot(snapshot: MemorySyncSnapshot): MemoryState {
    const state = this.store.mergeSyncSnapshot(snapshot);
    this.refreshTrackedIndexes(state);
    this.onChanged(state);
    return state;
  }
}
