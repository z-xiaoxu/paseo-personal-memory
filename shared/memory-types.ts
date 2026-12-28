import { z } from "zod";

export const MemoryScopeTypeSchema = z.enum(["global", "project", "assistant", "workspace"]);
export type MemoryScopeType = z.infer<typeof MemoryScopeTypeSchema>;

export const MemoryScopeSchema = z
  .object({
    type: MemoryScopeTypeSchema,
    id: z.string().trim().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type !== "global" && (!val.id || val.id.trim().length === 0)) {
      ctx.addIssue({
        code: "custom",
        message: `Scope "${val.type}" requires a non-empty id.`,
        path: ["id"],
      });
    }
  });
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryCategorySchema = z.enum([
  "preference",
  "fact",
  "procedure",
  "decision",
  "project",
  "other",
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

// The UI groups existing categories without changing storage, extraction or sync.
export const MEMORY_KINDS = ["preference", "knowledge", "procedure", "decision"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export function memoryKind(category: MemoryCategory): MemoryKind {
  return category === "fact" || category === "project" || category === "other"
    ? "knowledge"
    : category;
}

export function categoryForKind(kind: MemoryKind, original?: MemoryCategory): MemoryCategory {
  if (kind !== "knowledge") return kind;
  return original && memoryKind(original) === kind ? original : "fact";
}

export const MemoryOriginSchema = z.enum(["automatic", "explicit"]);
export type MemoryOrigin = z.infer<typeof MemoryOriginSchema>;

export const MemoryStatusSchema = z.enum(["active", "superseded", "expired", "disputed"]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemoryFeedbackValueSchema = z.enum([
  "helpful",
  "unhelpful",
  "outdated",
  "incorrect",
]);
export type MemoryFeedbackValue = z.infer<typeof MemoryFeedbackValueSchema>;

export const MemoryModeSchema = z.enum(["on", "off", "read-only"]);
export type MemoryMode = z.infer<typeof MemoryModeSchema>;

const NonEmptyTrimmedString = z.string().trim().min(1);

export const MemoryConversationPolicySchema = z.object({
  target: z.object({
    type: z.enum(["project", "conversation"]),
    id: NonEmptyTrimmedString,
  }),
  enabled: z.boolean(),
  extractionInstructions: z.string(),
});
export type MemoryConversationPolicy = z.infer<typeof MemoryConversationPolicySchema>;

export const MemoryScopePolicySchema = z.object({
  scope: MemoryScopeSchema,
  enabled: z.boolean(),
  extractionInstructions: z.string(),
});
export type MemoryScopePolicy = z.infer<typeof MemoryScopePolicySchema>;

export const MemorySourceRefSchema = z.object({
  agentId: NonEmptyTrimmedString,
  turnId: NonEmptyTrimmedString.optional(),
  messageId: NonEmptyTrimmedString.optional(),
  timestamp: z.string(),
});
export type MemorySourceRef = z.infer<typeof MemorySourceRefSchema>;

export const MemorySyncOriginSchema = z.object({
  hostId: NonEmptyTrimmedString,
  memoryId: NonEmptyTrimmedString,
});
export type MemorySyncOrigin = z.infer<typeof MemorySyncOriginSchema>;

export const MemorySyncVersionSchema = z.object({
  counter: z.number().int().nonnegative(),
  replicaId: NonEmptyTrimmedString,
});
export type MemorySyncVersion = z.infer<typeof MemorySyncVersionSchema>;

export const HostSyncTombstoneSchema = z.object({
  syncOrigin: MemorySyncOriginSchema,
  deletedAt: z.string(),
  deletedBy: NonEmptyTrimmedString,
});
export type HostSyncTombstone = z.infer<typeof HostSyncTombstoneSchema>;

// Unlike explicit deletions, retirement can be overridden by a later revision.
export const HostSyncRetirementSchema = z.object({
  syncOrigin: MemorySyncOriginSchema,
  version: MemorySyncVersionSchema,
  updatedAt: z.string(),
});
export type HostSyncRetirement = z.infer<typeof HostSyncRetirementSchema>;

export const CatalogHostSyncStateSchema = z.object({
  replicaId: NonEmptyTrimmedString,
  clock: z.number().int().nonnegative().default(0),
  outboundSeq: z.number().int().nonnegative().default(0),
  peerMaxInboundSeq: z.record(z.string(), z.number().int().nonnegative()).default({}),
  deletionTombstones: z.record(z.string(), HostSyncTombstoneSchema).default({}),
  retirements: z.record(z.string(), HostSyncRetirementSchema).default({}),
  localSuppressedVersions: z.record(z.string(), MemorySyncVersionSchema).default({}),
});
export type CatalogHostSyncState = z.infer<typeof CatalogHostSyncStateSchema>;

export const MemorySettingsSchema = z.object({
  enabled: z.boolean(),
  autoExtract: z.boolean(),
  maxInjectedChars: z.number().int().min(1_000).max(32_000),
  maxRetrievedDetails: z.number().int().min(0).max(12),
  autoConsolidate: z.boolean(),
  showSources: z.boolean(),
  retentionDays: z.number().int().min(0).max(3_650),
  maxActiveMemories: z.number().int().min(10).max(10_000).default(300),
  inactiveGraceDays: z.number().int().min(0).max(365).default(30),
  encryptAtRest: z.boolean(),
  sensitiveMemoryPolicy: z.enum(["exclude", "manual-only"]),
  maxCandidates: z.number().int().min(4).max(100),
});
export type MemorySettings = z.infer<typeof MemorySettingsSchema>;

export const MemoryUsageSchema = z.object({
  agentId: NonEmptyTrimmedString,
  timestamp: z.string(),
  memoryIds: z.array(z.string()),
});
export type MemoryUsage = z.infer<typeof MemoryUsageSchema>;

export const MemoryDetailSchema = z.object({
  id: NonEmptyTrimmedString,
  title: NonEmptyTrimmedString,
  category: MemoryCategorySchema,
  keywords: z.array(z.string()),
  path: NonEmptyTrimmedString,
  charCount: z.number().int().nonnegative(),
  content: z.string(),
  confidence: z.number().min(0).max(1),
  sourceAgentIds: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  contentUpdatedAt: z.string().optional(),
  lastAccessedAt: z.string().nullable(),
  lastConfirmedAt: z.string().nullable().optional(),
  scope: MemoryScopeSchema,
  origin: MemoryOriginSchema,
  status: MemoryStatusSchema,
  locallyExpired: z.literal(true).optional(),
  importance: z.number().min(0).max(1),
  sourceRefs: z.array(MemorySourceRefSchema),
  validFrom: z.string().nullable(),
  validUntil: z.string().nullable(),
  supersedes: z.array(z.string()),
  useCount: z.number().int().nonnegative(),
  helpfulCount: z.number().int().nonnegative(),
  unhelpfulCount: z.number().int().nonnegative(),
  lastUsedAt: z.string().nullable(),
  sensitive: z.boolean(),
  hostOnly: z.boolean().optional(),
  appliesToHostId: z.string().trim().min(1).optional(),
  encrypted: z.boolean(),
  syncOrigin: MemorySyncOriginSchema.optional(),
  syncVersion: MemorySyncVersionSchema.optional(),
  syncProjectKey: z.string().trim().min(1).optional(),
});
export type MemoryDetail = z.infer<typeof MemoryDetailSchema>;

export const MemoryCatalogDetailSchema = MemoryDetailSchema.omit({
  path: true,
  charCount: true,
  content: true,
}).extend({
  contentFile: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z0-9._-]+$/i)
    .optional(),
});
export type MemoryCatalogDetail = z.infer<typeof MemoryCatalogDetailSchema>;

export const MemoryStateSchema = z.object({
  hostId: NonEmptyTrimmedString,
  rootPath: NonEmptyTrimmedString,
  summaryPath: NonEmptyTrimmedString,
  summary: z.string(),
  settings: MemorySettingsSchema,
  details: z.array(MemoryDetailSchema),
  policies: z.array(MemoryConversationPolicySchema),
  scopePolicies: z.array(MemoryScopePolicySchema),
  recentUsages: z.array(MemoryUsageSchema),
  statusCounts: z.object({
    active: z.number().int().nonnegative(),
    superseded: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
    disputed: z.number().int().nonnegative(),
  }),
  pendingExtractions: z.number().int().nonnegative(),
  lastExtractedAt: z.string().nullable(),
  lastExtractionError: z.string().nullable(),
  lastConsolidatedAt: z.string().nullable(),
});
export type MemoryState = z.infer<typeof MemoryStateSchema>;

export const MemorySyncDetailSchema = MemoryDetailSchema.omit({
  path: true,
  charCount: true,
  encrypted: true,
}).extend({
  syncOrigin: MemorySyncOriginSchema,
});
export type MemorySyncDetail = z.infer<typeof MemorySyncDetailSchema>;

export const MemorySyncSnapshotSchema = z.object({
  version: z.literal(2),
  sourceHostId: NonEmptyTrimmedString,
  capturedAt: z.string(),
  summary: z.string(),
  details: z.array(MemorySyncDetailSchema),
  policies: z.array(MemoryConversationPolicySchema),
  scopePolicies: z.array(MemoryScopePolicySchema),
});
export type MemorySyncSnapshot = z.infer<typeof MemorySyncSnapshotSchema>;

export const MemoryCreateDetailInputSchema = z.object({
  title: NonEmptyTrimmedString,
  category: MemoryCategorySchema.default("other"),
  content: NonEmptyTrimmedString,
  keywords: z.array(z.string().trim()).default([]),
  scope: MemoryScopeSchema.optional(),
  origin: MemoryOriginSchema.default("explicit"),
  confidence: z.number().min(0).max(1).default(1),
  importance: z.number().min(0).max(1).default(0.7),
  validUntil: z.string().nullable().default(null),
  sensitive: z.boolean().default(false),
  hostOnly: z.boolean().optional(),
  appliesToHostId: z.string().trim().min(1).optional(),
  sourceAgentId: NonEmptyTrimmedString.default("manual"),
});
export type MemoryCreateDetailInput = z.input<typeof MemoryCreateDetailInputSchema>;

export const MemoryEditDetailInputSchema = z.object({
  id: NonEmptyTrimmedString,
  title: NonEmptyTrimmedString.optional(),
  category: MemoryCategorySchema.optional(),
  content: NonEmptyTrimmedString.optional(),
  keywords: z.array(z.string().trim()).optional(),
  scope: MemoryScopeSchema.optional(),
  status: MemoryStatusSchema.optional(),
  importance: z.number().min(0).max(1).optional(),
  validUntil: z.string().nullable().optional(),
  sensitive: z.boolean().optional(),
  hostOnly: z.boolean().optional(),
  appliesToHostId: z.string().trim().min(1).nullable().optional(),
});
export type MemoryEditDetailInput = z.infer<typeof MemoryEditDetailInputSchema>;

export const MemoryFeedbackInputSchema = z.object({
  id: NonEmptyTrimmedString,
  value: MemoryFeedbackValueSchema,
});
export type MemoryFeedbackInput = z.infer<typeof MemoryFeedbackInputSchema>;

export const MemoryUpdateInputSchema = z.object({
  settings: MemorySettingsSchema.partial().optional(),
  summary: z.string().optional(),
  createDetail: MemoryCreateDetailInputSchema.optional(),
  editDetail: MemoryEditDetailInputSchema.optional(),
  deleteDetailIds: z.array(NonEmptyTrimmedString).optional(),
  feedback: MemoryFeedbackInputSchema.optional(),
  policyUpdates: z.array(MemoryConversationPolicySchema).optional(),
  scopePolicyUpdates: z.array(MemoryScopePolicySchema).optional(),
  deleteScopePolicyKeys: z.array(NonEmptyTrimmedString).optional(),
  consolidate: z.boolean().optional(),
});
export type MemoryUpdateInput = z.input<typeof MemoryUpdateInputSchema>;

export const ExtractedMemoryItemSchema = z.object({
  id: NonEmptyTrimmedString.optional(),
  title: NonEmptyTrimmedString,
  category: MemoryCategorySchema,
  content: NonEmptyTrimmedString,
  keywords: z.array(z.string().trim()).max(12).default([]),
  confidence: z.number().min(0).max(1),
  importance: z.number().min(0).max(1).default(0.5),
  scopeType: MemoryScopeTypeSchema.optional(),
  validUntil: z.string().nullable().optional(),
  sensitive: z.boolean().optional(),
  hostOnly: z.boolean().optional(),
  appliesToHostId: z.string().trim().min(1).optional(),
});
export type ExtractedMemoryItem = z.infer<typeof ExtractedMemoryItemSchema>;

export const ExtractedMemoryResponseSchema = z.object({
  memories: z.array(ExtractedMemoryItemSchema).max(8),
});
export type ExtractedMemoryResponse = z.infer<typeof ExtractedMemoryResponseSchema>;
