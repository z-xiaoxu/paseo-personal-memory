import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MEMORY_MODE_METADATA_KEY = "personal-memory.mode";
export const MEMORY_AGENT_ID_METADATA_KEY = "personal-memory.agent-id";
export const MEMORY_LOOKUP_METADATA_KEY = "personal-memory.lookup";
export const MEMORY_LOOKUP_METADATA_PREFIX = "personal-memory.lookup.";
export const MEMORY_EXTRACTOR_AGENT_LABEL = "personal-memory.extractor";

export const MemoryOrganizerModeSchema = z.enum(["agent-inline", "agent-background"]);
export type MemoryOrganizerMode = z.infer<typeof MemoryOrganizerModeSchema>;

export const PersonalMemorySettingsSchema = z.object({
  promoteWorkspaceOnArchive: z.boolean().default(true),
  showTimelineNotices: z.boolean().default(true),
  extractorMode: MemoryOrganizerModeSchema.default("agent-inline"),
});

export type PersonalMemoryPluginSettings = z.infer<typeof PersonalMemorySettingsSchema>;

export const personalMemorySettings = defineSettings({
  id: "personal-memory",
  scope: "host",
  version: 3,
  schema: PersonalMemorySettingsSchema,
  migrate(values) {
    if (!values || typeof values !== "object") return {};
    const old = values as Record<string, unknown>;
    const nextMode: MemoryOrganizerMode =
      old.extractorMode === "agent-background" ? "agent-background" : "agent-inline";

    return {
      promoteWorkspaceOnArchive:
        typeof old.promoteWorkspaceOnArchive === "boolean" ? old.promoteWorkspaceOnArchive : true,
      showTimelineNotices:
        typeof old.showTimelineNotices === "boolean" ? old.showTimelineNotices : true,
      extractorMode: nextMode,
    };
  },
});
