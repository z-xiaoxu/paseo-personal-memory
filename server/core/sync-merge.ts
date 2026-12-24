import { z } from "zod";
import { HostSyncRunStatsSchema } from "../../shared/contracts";
import {
  HostSyncRetirementSchema,
  type HostSyncRetirement,
  HostSyncTombstoneSchema,
  MemoryCategorySchema,
  MemoryOriginSchema,
  MemoryStatusSchema,
  MemorySyncOriginSchema,
  MemorySyncVersionSchema,
  type HostSyncTombstone,
  type MemoryDetail,
  type MemoryScope,
  type MemorySyncOrigin,
  type MemorySyncVersion,
} from "../../shared/memory-types";
import { containsSensitivePersonalData, validateMemoryFieldsSafety } from "./safety";
import { memorySyncOriginKey } from "./sync";

export const HostSyncScopeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("global") }),
  z.object({
    type: z.literal("project"),
    projectKey: z.string().trim().min(1),
  }),
]);
export type HostSyncScope = z.infer<typeof HostSyncScopeSchema>;

export const HostSyncDetailSchema = z.object({
  syncOrigin: MemorySyncOriginSchema,
  scope: HostSyncScopeSchema,
  version: MemorySyncVersionSchema,
  title: z.string().trim().min(1),
  content: z.string().trim().min(1),
  category: MemoryCategorySchema,
  keywords: z.array(z.string()).max(16).default([]),
  origin: MemoryOriginSchema,
  status: MemoryStatusSchema,
  importance: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  contentUpdatedAt: z.string(),
  lastConfirmedAt: z.string().nullable().default(null),
  validFrom: z.string().nullable().default(null),
  validUntil: z.string().nullable().default(null),
  useCount: z.number().int().nonnegative().default(0),
  helpfulCount: z.number().int().nonnegative().default(0),
  unhelpfulCount: z.number().int().nonnegative().default(0),
  appliesToHostId: z.string().trim().min(1).optional(),
});
export type HostSyncDetail = z.infer<typeof HostSyncDetailSchema>;

export const HostSyncPayloadV3Schema = z.object({
  version: z.literal(3),
  replicaId: z.string().trim().min(1),
  capturedAt: z.string(),
  details: z.array(HostSyncDetailSchema).max(5000),
  tombstones: z.array(HostSyncTombstoneSchema).max(20000),
  retirements: z.array(HostSyncRetirementSchema).max(20000).optional(),
  receipt: HostSyncRunStatsSchema.optional(),
});
export type HostSyncPayloadV3 = z.infer<typeof HostSyncPayloadV3Schema>;

/**
 * Deterministic total ordering for Lamport logical versions.
 * Uses fixed ASCII/UTF-16 code-unit comparison instead of localeCompare.
 */
export function compareSyncVersions(a: MemorySyncVersion, b: MemorySyncVersion): number {
  if (a.counter !== b.counter) {
    return a.counter - b.counter;
  }
  if (a.replicaId === b.replicaId) return 0;
  return a.replicaId < b.replicaId ? -1 : 1;
}

// Legacy entries predate replicaIds. The fallback must be the same on every host.
export function sharedVersion(
  entry: { syncVersion?: MemorySyncVersion; syncOrigin?: MemorySyncOrigin },
  hostId: string,
): MemorySyncVersion {
  return entry.syncVersion ?? { counter: 1, replicaId: entry.syncOrigin?.hostId ?? hostId };
}

export function isRemoteProjectKey(projectKey: string | null | undefined): projectKey is string {
  return typeof projectKey === "string" && projectKey.trim().startsWith("remote:");
}

function isLinkedProjectKey(key: string | undefined): key is string {
  return key !== undefined && (key.startsWith("manual:") || isRemoteProjectKey(key));
}

export function isDetailSafeForBackgroundProcessing(detail: {
  title: string;
  content: string;
  keywords: readonly string[];
  sensitive: boolean;
}): boolean {
  if (detail.sensitive) return false;
  if (
    !validateMemoryFieldsSafety({
      title: detail.title,
      content: detail.content,
      keywords: detail.keywords,
    }).ok
  ) {
    return false;
  }
  const combined = [detail.title, detail.content, ...detail.keywords].join("\n");
  if (containsSensitivePersonalData(combined)) return false;
  return true;
}

export function isDetailShareableAcrossHosts(detail: {
  title: string;
  content: string;
  keywords: readonly string[];
  sensitive: boolean;
  hostOnly?: boolean;
}): boolean {
  if (detail.hostOnly) return false;
  return isDetailSafeForBackgroundProcessing(detail);
}

export interface ProjectKeyRegistry {
  projectKeyById: ReadonlyMap<string, string>;
  projectIdsByKey: ReadonlyMap<string, readonly string[]>;
}

export function buildProjectKeyRegistry(
  projects: ReadonlyArray<{ projectId: string; projectKey?: string | null }>,
  links?: Readonly<Record<string, string>>,
): ProjectKeyRegistry {
  const projectKeyById = new Map<string, string>();
  const buckets = new Map<string, string[]>();

  for (const project of projects) {
    const id = project.projectId.trim();
    const remote = project.projectKey?.trim();
    const alias = links?.[id];
    const key = isRemoteProjectKey(remote) ? remote : alias ? "manual:" + alias : undefined;
    if (!id || !key) continue;
    projectKeyById.set(id, key);
    const list = buckets.get(key);
    if (list) {
      if (!list.includes(id)) list.push(id);
    } else {
      buckets.set(key, [id]);
    }
  }

  return {
    projectKeyById,
    projectIdsByKey: buckets,
  };
}

export function buildOutboundHostSyncPayload(input: {
  replicaId: string;
  hostId: string;
  details: readonly MemoryDetail[];
  deletionTombstones: Readonly<Record<string, HostSyncTombstone>>;
  retirements: Readonly<Record<string, HostSyncRetirement>>;
  projectKeyById: ReadonlyMap<string, string>;
  capturedAt: string;
}): {
  payload: HostSyncPayloadV3;
  excludedSensitiveCount: number;
  skippedLocalProjectMemories: number;
} {
  const outboundDetails: HostSyncDetail[] = [];
  let skippedLocalProjectMemories = 0;
  let excludedSensitiveCount = 0;

  for (const detail of input.details) {
    if (detail.scope.type !== "global" && detail.scope.type !== "project") {
      continue;
    }

    if (detail.hostOnly) {
      continue;
    }

    if (!isDetailShareableAcrossHosts(detail)) {
      excludedSensitiveCount += 1;
      continue;
    }

    let syncScope: HostSyncScope;
    if (detail.scope.type === "global") {
      syncScope = { type: "global" };
    } else {
      const localId = detail.scope.id?.trim();
      if (!localId) continue;
      const mappedKey = input.projectKeyById.get(localId);
      if (!isLinkedProjectKey(mappedKey)) {
        skippedLocalProjectMemories++;
        continue;
      }
      // Guard against repo remote mutation: if this memory was originally bound to another projectKey, do NOT republish to the new remote
      if (detail.syncProjectKey && detail.syncProjectKey !== mappedKey) {
        skippedLocalProjectMemories++;
        continue;
      }
      syncScope = { type: "project", projectKey: mappedKey };
    }

    const syncOrigin: MemorySyncOrigin = detail.syncOrigin ?? {
      hostId: input.hostId,
      memoryId: detail.id,
    };
    const originKey = memorySyncOriginKey(syncOrigin);
    if (input.deletionTombstones[originKey]) {
      continue;
    }

    const version = sharedVersion(detail, input.hostId);

    outboundDetails.push({
      syncOrigin,
      scope: syncScope,
      version,
      title: detail.title.trim(),
      content: detail.content.trim(),
      category: detail.category,
      keywords: detail.keywords.slice(0, 12),
      origin: detail.origin,
      status: detail.locallyExpired && detail.status === "expired" ? "active" : detail.status,
      importance: detail.importance,
      confidence: detail.confidence,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      contentUpdatedAt: detail.contentUpdatedAt ?? detail.createdAt,
      lastConfirmedAt: detail.lastConfirmedAt ?? null,
      validFrom: detail.validFrom,
      validUntil: detail.validUntil,
      useCount: detail.useCount,
      helpfulCount: detail.helpfulCount,
      unhelpfulCount: detail.unhelpfulCount,
      ...(detail.appliesToHostId ? { appliesToHostId: detail.appliesToHostId } : {}),
    });
  }

  return {
    payload: {
      version: 3,
      replicaId: input.replicaId,
      capturedAt: input.capturedAt,
      details: outboundDetails,
      tombstones: Object.values(input.deletionTombstones),
      retirements: Object.values(input.retirements),
    },
    excludedSensitiveCount,
    skippedLocalProjectMemories,
  };
}

export interface HostSyncMergeActionCreate {
  syncOrigin: MemorySyncOrigin;
  version: MemorySyncVersion;
  scope: MemoryScope;
  syncProjectKey?: string;
  detail: HostSyncDetail;
}

export interface HostSyncMergeActionUpdate {
  localId: string;
  scope: MemoryScope;
  syncProjectKey?: string;
  incomingWinsContent: boolean;
  mergedVersion: MemorySyncVersion;
  mergedUseCount: number;
  mergedHelpfulCount: number;
  mergedUnhelpfulCount: number;
  mergedLastConfirmedAt: string | null;
  detail: HostSyncDetail;
}

export interface HostSyncMergePlan {
  nextClock: number;
  nextDeletionTombstones: Record<string, HostSyncTombstone>;
  nextSuppressedVersions: Record<string, MemorySyncVersion>;
  nextRetirements: Record<string, HostSyncRetirement>;
  retire: Array<{ id: string; record: HostSyncRetirement }>;
  deleteLocalIds: string[];
  creates: HostSyncMergeActionCreate[];
  updates: HostSyncMergeActionUpdate[];
  skippedUnmatchedProjects: number;
  skippedAmbiguousProjects: number;
  excludedSensitiveCount: number;
}

function maxIsoTimestamp(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

export function planHostSyncMerge(input: {
  localReplicaId: string;
  localHostId: string;
  localClock: number;
  localDetails: readonly MemoryDetail[];
  localDeletionTombstones: Readonly<Record<string, HostSyncTombstone>>;
  localSuppressedVersions: Readonly<Record<string, MemorySyncVersion>>;
  localRetirements: Readonly<Record<string, HostSyncRetirement>>;
  incoming: HostSyncPayloadV3;
  projectIdsByKey: ReadonlyMap<string, readonly string[]>;
}): HostSyncMergePlan {
  let nextClock = input.localClock;
  const nextDeletionTombstones: Record<string, HostSyncTombstone> = {
    ...input.localDeletionTombstones,
  };
  const nextSuppressedVersions: Record<string, MemorySyncVersion> = {
    ...input.localSuppressedVersions,
  };

  // 1. Union all cross-host explicit deletion / privacy-retraction tombstones (Remove-Wins)
  for (const tomb of input.incoming.tombstones) {
    const key = memorySyncOriginKey(tomb.syncOrigin);
    const existing = nextDeletionTombstones[key];
    if (!existing || tomb.deletedAt > existing.deletedAt) {
      nextDeletionTombstones[key] = tomb;
    }
    delete nextSuppressedVersions[key];
  }

  // A host that was offline past GC still needs the replacement decision, not the old body.
  const nextRetirements = { ...input.localRetirements };
  const retire: HostSyncMergePlan["retire"] = [];
  for (const record of input.incoming.retirements ?? []) {
    const key = memorySyncOriginKey(record.syncOrigin);
    nextClock = Math.max(nextClock, record.version.counter);
    if (
      !nextRetirements[key] ||
      compareSyncVersions(record.version, nextRetirements[key].version) > 0
    ) {
      nextRetirements[key] = record;
    }
  }
  for (const key of Object.keys(nextDeletionTombstones)) delete nextRetirements[key];

  // 2. Delete any local shared entries hit by a cross-host deletion tombstone
  const localByOriginKey = new Map<string, MemoryDetail>();
  const deleteLocalIds: string[] = [];
  for (const local of input.localDetails) {
    const origin = local.syncOrigin ?? { hostId: input.localHostId, memoryId: local.id };
    const key = memorySyncOriginKey(origin);
    if (local.hostOnly) {
      localByOriginKey.set(key, local);
      continue;
    }
    if (nextDeletionTombstones[key]) {
      deleteLocalIds.push(local.id);
      continue;
    }
    const record = nextRetirements[key];
    if (record) {
      const cmp = compareSyncVersions(record.version, sharedVersion(local, input.localHostId));
      if (cmp > 0 || (cmp === 0 && local.status !== "superseded")) {
        retire.push({ id: local.id, record });
      } else if (cmp < 0) {
        delete nextRetirements[key];
      }
    }
    localByOriginKey.set(key, local);
  }

  const creates: HostSyncMergeActionCreate[] = [];
  const updates: HostSyncMergeActionUpdate[] = [];
  const unmatchedKeys = new Set<string>();
  const ambiguousKeys = new Set<string>();
  let excludedSensitiveCount = 0;

  // 3. Process incoming records
  for (const incomingDetail of input.incoming.details) {
    nextClock = Math.max(nextClock, incomingDetail.version.counter);
    const originKey = memorySyncOriginKey(incomingDetail.syncOrigin);

    if (nextDeletionTombstones[originKey]) {
      continue;
    }

    if (!isDetailShareableAcrossHosts({ ...incomingDetail, sensitive: false })) {
      excludedSensitiveCount += 1;
      continue;
    }

    let targetScope: MemoryScope;
    let targetProjectKey: string | undefined;
    if (incomingDetail.scope.type === "global") {
      targetScope = { type: "global" };
    } else {
      const pKey = incomingDetail.scope.projectKey;
      if (!isLinkedProjectKey(pKey)) continue;
      const localMatches = input.projectIdsByKey.get(pKey) ?? [];
      if (localMatches.length === 0) {
        unmatchedKeys.add(pKey);
        continue;
      }
      if (localMatches.length > 1) {
        ambiguousKeys.add(pKey);
        continue;
      }
      targetScope = { type: "project", id: localMatches[0]! };
      targetProjectKey = pKey;
    }

    const retired = nextRetirements[originKey];
    if (retired) {
      if (compareSyncVersions(incomingDetail.version, retired.version) <= 0) continue;
      delete nextRetirements[originKey];
    }
    const existing = localByOriginKey.get(originKey);
    if (existing?.hostOnly) {
      continue;
    }
    if (!existing) {
      const suppressed = nextSuppressedVersions[originKey];
      if (suppressed && compareSyncVersions(incomingDetail.version, suppressed) <= 0) {
        // Respect local GC suppression until peer produces a strictly newer logical edit
        continue;
      }
      if (suppressed) {
        delete nextSuppressedVersions[originKey];
      }
      creates.push({
        syncOrigin: incomingDetail.syncOrigin,
        version: incomingDetail.version,
        scope: targetScope,
        syncProjectKey: targetProjectKey,
        detail: incomingDetail,
      });
      continue;
    }

    const localVersion = sharedVersion(existing, input.localHostId);
    const cmp = compareSyncVersions(incomingDetail.version, localVersion);
    const incomingWinsContent = cmp > 0;
    const mergedVersion = incomingWinsContent ? incomingDetail.version : localVersion;

    const mergedUseCount = Math.max(existing.useCount, incomingDetail.useCount);
    const mergedHelpfulCount = Math.max(existing.helpfulCount, incomingDetail.helpfulCount);
    const mergedUnhelpfulCount = Math.max(existing.unhelpfulCount, incomingDetail.unhelpfulCount);
    const mergedLastConfirmedAt = maxIsoTimestamp(
      existing.lastConfirmedAt,
      incomingDetail.lastConfirmedAt,
    );

    const countersOrMetaChanged =
      mergedUseCount !== existing.useCount ||
      mergedHelpfulCount !== existing.helpfulCount ||
      mergedUnhelpfulCount !== existing.unhelpfulCount ||
      mergedLastConfirmedAt !== (existing.lastConfirmedAt ?? null) ||
      (targetProjectKey && existing.syncProjectKey !== targetProjectKey);

    if (!incomingWinsContent && !countersOrMetaChanged) {
      continue;
    }

    updates.push({
      localId: existing.id,
      scope: targetScope,
      syncProjectKey: targetProjectKey,
      incomingWinsContent,
      mergedVersion,
      mergedUseCount,
      mergedHelpfulCount,
      mergedUnhelpfulCount,
      mergedLastConfirmedAt,
      detail: incomingDetail,
    });
  }

  return {
    nextClock,
    nextDeletionTombstones,
    nextSuppressedVersions,
    nextRetirements,
    retire,
    deleteLocalIds,
    creates,
    updates,
    skippedUnmatchedProjects: unmatchedKeys.size,
    skippedAmbiguousProjects: ambiguousKeys.size,
    excludedSensitiveCount,
  };
}
