import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MEMORY_MODE_METADATA_KEY = "personal-memory.mode";
export const MEMORY_AGENT_ID_METADATA_KEY = "personal-memory.agent-id";
export const MEMORY_LOOKUP_METADATA_KEY = "personal-memory.lookup";
export const MEMORY_LOOKUP_METADATA_PREFIX = "personal-memory.lookup.";

/**
 * Shared pure validator (no Node imports, safe in both client & server bundles)
 * for strict local-loopback extractor URLs.
 */
export function isValidClientLoopbackExtractorUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (parsed.port !== "") {
      if (!/^\d+$/.test(parsed.port)) return false;
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    }
    const rawHost = parsed.hostname.toLowerCase();
    const bare = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    if (bare === "localhost" || bare === "::1") return true;
    const ipv4Parts = bare.split(".");
    if (ipv4Parts.length !== 4) return false;
    const nums = ipv4Parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
    if (nums.some((n) => n < 0 || n > 255)) return false;
    return nums[0] === 127;
  } catch {
    return false;
  }
}

export const PersonalMemorySettingsSchema = z
  .object({
    promoteWorkspaceOnArchive: z.boolean().default(true),
    showTimelineNotices: z.boolean().default(true),
    extractorMode: z.enum(["heuristic", "openai-compatible"]).default("heuristic"),
    extractorBaseUrl: z.string().default("http://127.0.0.1:3425/v1"),
    extractorApiKey: z.string().default(""),
    extractorModel: z.string().default(""),
  })
  .superRefine((val, ctx) => {
    if (val.extractorMode === "openai-compatible") {
      if (!isValidClientLoopbackExtractorUrl(val.extractorBaseUrl)) {
        ctx.addIssue({
          code: "custom",
          message:
            "Base URL must be a strict local loopback URL (127.x.x.x, localhost, or [::1]) with a valid port (1..65535) and without credentials, query, or hash.",
          path: ["extractorBaseUrl"],
        });
      }
      if (!val.extractorModel.trim()) {
        ctx.addIssue({
          code: "custom",
          message: "Model ID is required when using OpenAI-compatible extractor mode.",
          path: ["extractorModel"],
        });
      }
    }
  });

export type PersonalMemoryPluginSettings = z.infer<typeof PersonalMemorySettingsSchema>;

export const personalMemorySettings = defineSettings({
  id: "personal-memory",
  scope: "host",
  version: 2,
  schema: PersonalMemorySettingsSchema,
  migrate(values) {
    if (!values || typeof values !== "object") return {};
    const old = values as Record<string, unknown>;
    const baseUrl =
      typeof old.extractorBaseUrl === "string"
        ? old.extractorBaseUrl
        : "http://127.0.0.1:3425/v1";
    const model = typeof old.extractorModel === "string" ? old.extractorModel : "";
    const requestedOpenAi = old.extractorMode === "openai-compatible";
    // Safely downgrade incomplete legacy settings to `heuristic` during migration so schema validation never locks out settings UI.
    const canKeepOpenAi =
      requestedOpenAi && isValidClientLoopbackExtractorUrl(baseUrl) && model.trim().length > 0;

    return {
      promoteWorkspaceOnArchive:
        typeof old.promoteWorkspaceOnArchive === "boolean" ? old.promoteWorkspaceOnArchive : true,
      showTimelineNotices:
        typeof old.showTimelineNotices === "boolean" ? old.showTimelineNotices : true,
      extractorMode: canKeepOpenAi ? "openai-compatible" : "heuristic",
      extractorBaseUrl: isValidClientLoopbackExtractorUrl(baseUrl)
        ? baseUrl
        : "http://127.0.0.1:3425/v1",
      extractorApiKey: typeof old.extractorApiKey === "string" ? old.extractorApiKey : "",
      extractorModel: model,
    };
  },
});
