import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MEMORY_MODE_METADATA_KEY = "personal-memory.mode";
export const MEMORY_AGENT_ID_METADATA_KEY = "personal-memory.agent-id";
export const MEMORY_LOOKUP_METADATA_KEY = "personal-memory.lookup";
export const MEMORY_LOOKUP_METADATA_PREFIX = "personal-memory.lookup.";
export const MEMORY_EXTRACTOR_AGENT_LABEL = "personal-memory.extractor";

export const MemoryScheduleKindSchema = z.enum(["lru-gc", "agent-compact"]);
export type MemoryScheduleKind = z.infer<typeof MemoryScheduleKindSchema>;

export const MemoryScheduleTaskSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  kind: MemoryScheduleKindSchema.default("lru-gc"),
  intervalHours: z.number().int().min(1).max(720).default(6),
  provider: z.string().trim().default("auto"),
  model: z.string().trim().default(""),
});
export type MemoryScheduleTask = z.infer<typeof MemoryScheduleTaskSchema>;

export const DEFAULT_MEMORY_SCHEDULES: readonly MemoryScheduleTask[] = [
  {
    id: "sched-lru-gc",
    name: "Scheduled weighted-LRU & disk GC",
    enabled: true,
    kind: "lru-gc",
    intervalHours: 6,
    provider: "auto",
    model: "",
  },
  {
    id: "sched-agent-compact",
    name: "Scheduled agent deduplication",
    enabled: false,
    kind: "agent-compact",
    intervalHours: 24,
    provider: "auto",
    model: "",
  },
];

function deduplicateSchedulesById(items: readonly MemoryScheduleTask[]): MemoryScheduleTask[] {
  const seen = new Set<string>();
  const out: MemoryScheduleTask[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ ...item });
  }
  return out;
}

export const MemoryScheduleListSchema = z
  .array(MemoryScheduleTaskSchema)
  .max(12)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < items.length; i += 1) {
      const id = items[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate schedule ID "${id}".`,
          path: [i, "id"],
        });
      }
      seen.add(id);
    }
  });

// Also applied by the settings service, so mis-pasted invitations never land in JSON.
export const PeerUrlSchema = z
  .string()
  .trim()
  .max(512)
  .refine((value) => {
    if (!value) return true;
    if (!/^https?:\/\//i.test(value) || /[?#\s]|pmem-sync:|[A-Za-z0-9_-]{43}/i.test(value))
      return false;
    try {
      const url = new URL(value);
      return !!url.hostname && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Enter an HTTP(S) address without credentials. Paste invites in the pairing field.");

export const ProjectAliasSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-zA-Z0-9_\-\u4e00-\u9fff]+$/);

export const HostSyncSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  listenEnabled: z.boolean().default(false),
  listenHost: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^(localhost|[0-9.]+|\[?[a-f0-9:]+\]?)$/i)
    .default("127.0.0.1"),
  listenPort: z.number().int().min(1024).max(65535).default(38421),
  peerUrl: PeerUrlSchema.default(""),
  pairingTicket: z.string().uuid().optional(),
  compactShared: z.boolean().optional(),
  projectLinks: z
    .record(z.string().max(128), ProjectAliasSchema)
    .refine(
      (links) => new Set(Object.values(links)).size === Object.keys(links).length,
      "Use a different alias for each local project.",
    )
    .optional(),
  autoSyncEnabled: z.boolean().default(false),
  intervalHours: z.number().int().min(1).max(720).default(4),
});
export type HostSyncSettings = z.infer<typeof HostSyncSettingsSchema>;

export function compactsSharedMemories(config: HostSyncSettings): boolean {
  return !config.enabled || (config.compactShared ?? (config.listenEnabled || !config.peerUrl));
}

export const DEFAULT_HOST_SYNC_SETTINGS: HostSyncSettings = {
  enabled: false,
  listenEnabled: false,
  listenHost: "127.0.0.1",
  listenPort: 38421,
  peerUrl: "",
  autoSyncEnabled: false,
  intervalHours: 4,
};

export const PersonalMemorySettingsSchema = z.object({
  promoteWorkspaceOnArchive: z.boolean().default(true),
  showTimelineNotices: z.boolean().default(true),
  schedules: MemoryScheduleListSchema.default(() =>
    DEFAULT_MEMORY_SCHEDULES.map((item) => ({ ...item })),
  ),
  hostSync: HostSyncSettingsSchema.default(() => ({ ...DEFAULT_HOST_SYNC_SETTINGS })),
});

export type PersonalMemoryPluginSettings = z.infer<typeof PersonalMemorySettingsSchema>;

export const personalMemorySettings = defineSettings({
  id: "personal-memory",
  scope: "host",
  version: 8,
  schema: PersonalMemorySettingsSchema,
  migrate(values) {
    if (!values || typeof values !== "object") return {};
    const old = values as Record<string, unknown>;

    const rawArray = z.array(MemoryScheduleTaskSchema).max(12).safeParse(old.schedules);
    const schedules = rawArray.success
      ? deduplicateSchedulesById(rawArray.data)
      : DEFAULT_MEMORY_SCHEDULES.map((item) => ({ ...item }));

    const oldSync = old.hostSync as Record<string, unknown> | undefined;
    const parsedHostSync = HostSyncSettingsSchema.safeParse(
      oldSync && !PeerUrlSchema.safeParse(oldSync.peerUrl ?? "").success
        ? { ...oldSync, peerUrl: "", autoSyncEnabled: false }
        : oldSync,
    );
    const hostSync = parsedHostSync.success
      ? parsedHostSync.data
      : { ...DEFAULT_HOST_SYNC_SETTINGS };

    return {
      promoteWorkspaceOnArchive:
        typeof old.promoteWorkspaceOnArchive === "boolean" ? old.promoteWorkspaceOnArchive : true,
      showTimelineNotices:
        typeof old.showTimelineNotices === "boolean" ? old.showTimelineNotices : true,
      schedules,
      hostSync,
    };
  },
});
