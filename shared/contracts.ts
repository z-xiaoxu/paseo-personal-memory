import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { PeerUrlSchema } from "./settings";
import {
  MemoryCategorySchema,
  MemoryCreateDetailInputSchema,
  MemoryDetailSchema,
  MemoryEditDetailInputSchema,
  MemoryFeedbackValueSchema,
  MemoryModeSchema,
  MemoryScopeSchema,
  MemoryStateSchema,
} from "./memory-types";

export const MEMORY_TIMELINE_KIND = "memory-notice";
export const MEMORY_TIMELINE_VERSION = 1;

export const MemoryTimelineNoticeSchema = z.object({
  action: z.enum(["extracted", "saved", "mode", "forgot", "promoted"]),
  summary: z.string(),
  titles: z.array(z.string()).default([]),
});
export type MemoryTimelineNotice = z.infer<typeof MemoryTimelineNoticeSchema>;

export const getStateRpc = defineRpc({
  name: "memory.get_state",
  input: z.object({}),
  output: MemoryStateSchema,
});

export const updateStoreSettingsRpc = defineRpc({
  name: "memory.update_store_settings",
  input: z.object({
    enabled: z.boolean().optional(),
    autoExtract: z.boolean().optional(),
    encryptAtRest: z.boolean().optional(),
    retentionDays: z.number().int().min(0).max(3650).optional(),
    maxActiveMemories: z.number().int().min(10).max(10000).optional(),
    inactiveGraceDays: z.number().int().min(0).max(365).optional(),
  }),
  output: MemoryStateSchema,
});

export const getWorkspaceMemoriesRpc = defineRpc({
  name: "memory.get_workspace_memories",
  input: z.object({
    workspaceId: z.string().trim().min(1),
  }),
  output: z.object({
    projectId: z.string().nullable(),
    workspaceId: z.string(),
    workspaceMemories: z.array(MemoryDetailSchema),
    projectMemories: z.array(MemoryDetailSchema),
    globalCount: z.number().int().nonnegative(),
    encryptAtRest: z.boolean(),
  }),
});

export const createMemoryRpc = defineRpc({
  name: "memory.create",
  input: MemoryCreateDetailInputSchema,
  output: z.object({
    created: MemoryDetailSchema,
    state: MemoryStateSchema,
  }),
});

export const editMemoryRpc = defineRpc({
  name: "memory.edit",
  input: MemoryEditDetailInputSchema,
  output: MemoryStateSchema,
});

export const deleteMemoriesRpc = defineRpc({
  name: "memory.delete",
  input: z.object({
    ids: z.array(z.string().trim().min(1)).min(1),
  }),
  output: MemoryStateSchema,
});

export const feedbackMemoryRpc = defineRpc({
  name: "memory.feedback",
  input: z.object({
    id: z.string().trim().min(1),
    value: MemoryFeedbackValueSchema,
  }),
  output: MemoryStateSchema,
});

export const promoteMemoryRpc = defineRpc({
  name: "memory.promote",
  input: z.object({
    id: z.string().trim().min(1),
    targetScope: MemoryScopeSchema,
  }),
  output: z.object({
    promoted: MemoryDetailSchema.nullable(),
    state: MemoryStateSchema,
  }),
});

export const updateSummaryRpc = defineRpc({
  name: "memory.update_summary",
  input: z.object({
    summary: z.string(),
  }),
  output: MemoryStateSchema,
});

export const consolidateMemoriesRpc = defineRpc({
  name: "memory.consolidate",
  input: z.object({}),
  output: z.object({
    expiredCount: z.number().int().nonnegative(),
    evictedCount: z.number().int().nonnegative().default(0),
    purgedCount: z.number().int().nonnegative().default(0),
    prunedIndexesCount: z.number().int().nonnegative().default(0),
    state: MemoryStateSchema,
  }),
});

export const MemoryScheduleStatusItemSchema = z.object({
  id: z.string(),
  running: z.boolean(),
  lastRunAt: z.string().nullable(),
  lastSummary: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type MemoryScheduleStatusItem = z.infer<typeof MemoryScheduleStatusItemSchema>;

export const getScheduleStatusesRpc = defineRpc({
  name: "memory.get_schedule_statuses",
  input: z.object({}),
  output: z.object({
    statuses: z.array(MemoryScheduleStatusItemSchema),
  }),
});

export const runScheduleNowRpc = defineRpc({
  name: "memory.run_schedule_now",
  input: z.object({
    scheduleId: z.string().trim().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    summary: z.string(),
    status: MemoryScheduleStatusItemSchema.nullable(),
  }),
});

export const runSlashCommandRpc = defineRpc({
  name: "memory.run_slash_command",
  input: z.object({
    agentId: z.string().trim().min(1),
    args: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    mode: MemoryModeSchema.optional(),
    appendedTimeline: z.boolean().optional(),
  }),
});

export const setComposerModeRpc = defineRpc({
  name: "memory.set_composer_mode",
  input: z
    .object({
      agentId: z.string().trim().min(1).optional(),
      lookupNonce: z.string().trim().min(1).optional(),
      mode: MemoryModeSchema,
    })
    .refine((val) => Boolean(val.agentId || val.lookupNonce), {
      message: "Provide either agentId or lookupNonce.",
    }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string(),
    mode: MemoryModeSchema,
  }),
});

export const searchMemoriesRpc = defineRpc({
  name: "memory.search",
  input: z.object({
    query: z.string(),
    scopeType: z.enum(["all", "global", "project", "workspace", "assistant"]).default("all"),
    category: z.union([z.literal("all"), z.literal("knowledge"), MemoryCategorySchema]).default("all"),
    includeInactive: z.boolean().default(false),
  }),
  output: z.object({
    items: z.array(MemoryDetailSchema),
  }),
});

export const HostSyncRunStatsSchema = z.object({
  importedCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
  deletedCount: z.number().int().nonnegative(),
  skippedUnmatchedProjects: z.number().int().nonnegative(),
  skippedAmbiguousProjects: z.number().int().nonnegative(),
  excludedSensitiveCount: z.number().int().nonnegative(),
  peerReplicaId: z.string().nullable(),
  skippedLocalProjectMemories: z.number().int().nonnegative().optional(),
  projectsUnavailable: z.boolean().optional(),
});
export type HostSyncRunStats = z.infer<typeof HostSyncRunStatsSchema>;

export const HostSyncSuggestedHostSchema = z.object({
  host: z.string(),
  label: z.string(),
});
export type HostSyncSuggestedHost = z.infer<typeof HostSyncSuggestedHostSchema>;

export const HostSyncStatusSchema = z.object({
  enabled: z.boolean(),
  replicaId: z.string(),
  keyConfigured: z.boolean(),
  listening: z.boolean(),
  listenAddress: z.string().nullable(),
  listenError: z.string().nullable(),
  running: z.boolean(),
  lastSyncAt: z.string().nullable(),
  lastSummary: z.string().nullable(),
  lastError: z.string().nullable(),
  lastStats: HostSyncRunStatsSchema.nullable(),
  peerStats: HostSyncRunStatsSchema.nullable().optional(),
  nextScheduledAt: z.string().nullable(),
  suggestedListenHosts: z.array(HostSyncSuggestedHostSchema).default([]),
});
export type HostSyncStatus = z.infer<typeof HostSyncStatusSchema>;

const HOST_SYNC_INVITE_PREFIX = "pmem-sync://v1?";

export function formatHostSyncPairingInvite(input: {
  pairingKey: string;
  peerUrl?: string | null;
}): string {
  const key = input.pairingKey.trim();
  const rawUrl = input.peerUrl?.trim();
  if (!rawUrl) {
    return key;
  }
  const normalizedUrl = rawUrl.replace(/\/pmem-sync\/exchange\/?$/i, "").replace(/\/+$/, "");
  return `${HOST_SYNC_INVITE_PREFIX}url=${encodeURIComponent(normalizedUrl)}&key=${encodeURIComponent(key)}`;
}

export function parseHostSyncImportInput(raw: string): {
  pairingKey: string;
  peerUrl: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith(HOST_SYNC_INVITE_PREFIX)) {
    return { pairingKey: trimmed, peerUrl: null };
  }
  const query = trimmed.slice(HOST_SYNC_INVITE_PREFIX.length);
  const params = new URLSearchParams(query);
  const key = (params.get("key") ?? "").trim();
  const rawUrl = (params.get("url") ?? "").trim();
  if (
    !key ||
    !rawUrl ||
    !PeerUrlSchema.safeParse(rawUrl).success ||
    params.getAll("key").length !== 1 ||
    params.getAll("url").length !== 1
  ) {
    throw new Error("Invalid pairing invitation.");
  }
  return { pairingKey: key, peerUrl: rawUrl };
}

export function inviteEndpoint(status?: HostSyncStatus): string | null {
  if (!status?.enabled || !status.listening || status.listenError || !status.listenAddress)
    return null;
  const address = new URL(status.listenAddress);
  if (/^(127\.|localhost$|\[::1\]$|::1$)/i.test(address.hostname)) return null;
  return status.listenAddress;
}

export const SyncPreviewSchema = z.object({
  globals: z.number().int().nonnegative(),
  projects: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  projectTotal: z.number().int().nonnegative(),
  sensitive: z.number().int().nonnegative(),
  unavailable: z.boolean(),
});
export type SyncPreview = z.infer<typeof SyncPreviewSchema>;

export const previewHostSyncRpc = defineRpc({
  name: "memory.preview_host_sync",
  input: z.object({ peer: z.boolean().default(false) }),
  output: z.object({
    local: SyncPreviewSchema,
    peer: SyncPreviewSchema.optional(),
    directories: z.array(z.object({ id: z.string(), name: z.string(), count: z.number() })),
  }),
});

export const preparePairingRpc = defineRpc({
  name: "memory.prepare_pairing",
  input: z.object({ peerUrl: PeerUrlSchema, pairingKey: z.string().trim().min(1) }),
  output: z.object({ ticket: z.string().uuid() }),
});

export const getHostSyncStatusRpc = defineRpc({
  name: "memory.get_host_sync_status",
  input: z.object({}),
  output: HostSyncStatusSchema,
});

export const generateHostSyncKeyRpc = defineRpc({
  name: "memory.generate_host_sync_key",
  input: z.object({}),
  output: z.object({
    pairingKey: z.string(),
    status: HostSyncStatusSchema,
  }),
});

export const runHostSyncNowRpc = defineRpc({
  name: "memory.run_host_sync_now",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    summary: z.string(),
    status: HostSyncStatusSchema,
  }),
});

export const memoryChangesSubscription = defineSubscription({
  name: "memory.changes",
  input: z.object({}),
  event: z.object({
    revision: z.number().int().nonnegative(),
    updatedAt: z.string(),
    activeCount: z.number().int().nonnegative(),
  }),
});
