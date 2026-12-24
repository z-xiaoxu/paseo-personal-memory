import http from "node:http";
import https from "node:https";
import type { PaseoApi } from "../paseo-types";
import { z } from "zod";
import {
  ExtractedMemoryResponseSchema,
  type ExtractedMemoryItem,
  type MemoryDetail,
  type MemoryScope,
} from "../../shared/memory-types";
import {
  MEMORY_EXTRACTOR_AGENT_LABEL,
  MEMORY_MODE_METADATA_KEY,
} from "../../shared/settings";
import { describeMemoryScope, isExplicitMemoryRequest } from "../core/policy";
import {
  parseLocalLoopbackEndpoint,
  redactMemorySecrets,
  type ParsedLoopbackEndpoint,
} from "../core/safety";

export interface TurnExtractionRuntimeContext {
  paseo?: PaseoApi;
  sourceProvider?: string;
  sourceModel?: string;
  sourceCwd?: string;
}

export interface TurnExtractionInput {
  prompt: string;
  answer: string;
  relatedMemories: readonly MemoryDetail[];
  scopes: readonly MemoryScope[];
  extractionInstructions: readonly string[];
  runtimeContext?: TurnExtractionRuntimeContext;
}

export interface MemoryExtractor {
  extract(input: TurnExtractionInput, signal?: AbortSignal): Promise<ExtractedMemoryItem[]>;
}

export function buildExtractionSystemPrompt(): string {
  return [
    "You are a hidden memory extraction engine. Extract durable, high-value memories from one user-assistant turn.",
    "Return ONLY valid JSON matching: {\"memories\": [{ \"id\"?: string, \"title\": string, \"category\": \"preference\"|\"fact\"|\"procedure\"|\"decision\"|\"project\"|\"other\", \"content\": string, \"keywords\": string[], \"confidence\": number(0..1), \"importance\": number(0..1), \"scopeType\"?: \"global\"|\"project\"|\"assistant\"|\"workspace\", \"validUntil\"?: string|null, \"sensitive\"?: boolean }]}.",
    "Rules:",
    "1. Extract at most 8 items. Return {\"memories\": []} if nothing is durable.",
    "2. If updating an existing related memory on the same topic, include its exact `id` from the Existing Related Memories list.",
    "3. NEVER extract secrets, API keys, tokens, passwords, raw stack traces, transient errors, or one-off task requests.",
    "4. Preferences default to scopeType \"global\"; repository conventions/procedures/decisions default to \"project\"; task-specific coordination notes default to \"workspace\".",
    "5. Keep content concise, factual, self-contained, and in the same language as the conversation.",
  ].join("\n");
}

export function buildExtractionUserPrompt(input: TurnExtractionInput): string {
  const parts: string[] = [];

  parts.push("## Available Scopes");
  parts.push(input.scopes.map((s) => `- ${describeMemoryScope(s)}`).join("\n") || "- Global");

  if (input.extractionInstructions.length > 0) {
    parts.push("\n## Scope & Conversation Extraction Guidance");
    parts.push(
      input.extractionInstructions.map((line) => `- ${redactMemorySecrets(line)}`).join("\n"),
    );
  }

  if (input.relatedMemories.length > 0) {
    parts.push("\n## Existing Related Memories (reuse `id` ONLY from this list if updating)");
    for (const mem of input.relatedMemories) {
      parts.push(
        `- id=${mem.id} | title=${redactMemorySecrets(mem.title)} | category=${mem.category} | scope=${describeMemoryScope(mem.scope)} | content=${redactMemorySecrets(mem.content.slice(0, 300))}`,
      );
    }
  }

  parts.push("\n## Conversation Turn");
  parts.push(`User:\n${redactMemorySecrets(input.prompt.slice(0, 6_000))}`);
  parts.push(`\nAssistant:\n${redactMemorySecrets(input.answer.slice(0, 6_000))}`);

  return parts.join("\n");
}

function parseJsonFromModelText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  const slice = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
  return JSON.parse(slice);
}

/**
 * Sends a JSON POST directly to a pinned local loopback IP (`127.x.x.x` or `::1`) using `node:http`/`node:https`:
 * - Ignores `HTTP_PROXY` / `HTTPS_PROXY` environment variables.
 * - Bypasses external DNS resolution via a pinned custom `lookup` callback (immune to DNS rebinding).
 * - Never follows HTTP redirects (any 3xx status fails immediately without forwarding the request body).
 */
function postJsonLoopbackOnly(
  endpoint: ParsedLoopbackEndpoint,
  subPath: string,
  headers: Record<string, string>,
  bodyJson: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Extractor request aborted."));
      return;
    }

    const transport = endpoint.protocol === "https:" ? https : http;
    const payload = Buffer.from(bodyJson, "utf8");
    const reqPath = `${endpoint.basePath}${subPath.startsWith("/") ? subPath : `/${subPath}`}`;

    const hostHeader =
      endpoint.family === 6
        ? `[${endpoint.hostname}]:${endpoint.port}`
        : `${endpoint.hostname}:${endpoint.port}`;

    let settled = false;
    const cleanup = () => {
      clearTimeout(wallTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finishResolve = (val: { statusCode: number; body: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      reject(err);
    };

    const onAbort = () => {
      finishReject(new Error("Extractor request aborted."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const req = transport.request(
      {
        protocol: endpoint.protocol,
        hostname: endpoint.connectAddress,
        port: endpoint.port,
        path: reqPath,
        method: "POST",
        agent: false,
        headers: {
          ...headers,
          host: hostHeader,
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
        },
        lookup: (_hostname, _opts, cb) => {
          cb(null, endpoint.connectAddress, endpoint.family);
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          req.destroy();
          finishReject(new Error(`Refused redirect HTTP ${statusCode} from local endpoint.`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 2_000_000) {
            finishReject(new Error("Extractor response exceeded 2MB limit."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finishResolve({
            statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))));
      },
    );

    // Hard wall-clock deadline in addition to socket idle timeout so slow-drip responses cannot stall the queue!
    const wallTimer = setTimeout(() => {
      finishReject(new Error(`Extractor request exceeded total deadline of ${timeoutMs}ms.`));
    }, timeoutMs);

    req.setTimeout(timeoutMs, () => {
      finishReject(new Error(`Extractor request timed out after ${timeoutMs}ms.`));
    });
    req.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))));
    req.write(payload);
    req.end();
  });
}

export interface LocalOpenAICompatibleExtractorOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
}

export class OpenAICompatibleExtractor implements MemoryExtractor {
  private readonly endpoint: ParsedLoopbackEndpoint;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(options: LocalOpenAICompatibleExtractorOptions) {
    this.endpoint = parseLocalLoopbackEndpoint(options.baseUrl);
    const cleanModel = options.model.trim();
    if (!cleanModel) {
      throw new Error("Extractor Model ID must be non-empty.");
    }
    this.apiKey = options.apiKey?.trim() ?? "";
    this.model = cleanModel;
    // Stay strictly under Paseo's 30s lifecycle hook budget!
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async extract(input: TurnExtractionInput, signal?: AbortSignal): Promise<ExtractedMemoryItem[]> {
    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    const { statusCode, body } = await postJsonLoopbackOnly(
      this.endpoint,
      "/chat/completions",
      headers,
      JSON.stringify({
        model: this.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: buildExtractionSystemPrompt() },
          { role: "user", content: buildExtractionUserPrompt(input) },
        ],
      }),
      this.timeoutMs,
      signal,
    );

    if (statusCode < 200 || statusCode >= 300) {
      throw new Error(`Extractor HTTP ${statusCode}: ${body.slice(0, 300)}`);
    }
    const data = JSON.parse(body) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) return [];
    const parsed = ExtractedMemoryResponseSchema.parse(parseJsonFromModelText(rawContent));
    return parsed.memories;
  }
}

export async function testOpenAICompatibleConnection(options: {
  baseUrl: string;
  apiKey?: string;
  model: string;
}): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const started = Date.now();
  const model = options.model.trim();
  if (!options.baseUrl.trim() || !model) {
    return {
      ok: false,
      message: "Please provide both Base URL and Model ID.",
      latencyMs: Date.now() - started,
    };
  }

  let endpoint: ParsedLoopbackEndpoint;
  try {
    endpoint = parseLocalLoopbackEndpoint(options.baseUrl);
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - started,
    };
  }

  try {
    const headers: Record<string, string> = {};
    if (options.apiKey?.trim()) {
      headers.authorization = `Bearer ${options.apiKey.trim()}`;
    }
    const { statusCode, body } = await postJsonLoopbackOnly(
      endpoint,
      "/chat/completions",
      headers,
      JSON.stringify({
        model,
        max_tokens: 64,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "Return ONLY valid JSON matching {\"memories\":[]}.",
          },
          { role: "user", content: "Health check: return empty memories JSON." },
        ],
      }),
      15_000,
    );
    const latencyMs = Date.now() - started;
    if (statusCode < 200 || statusCode >= 300) {
      return {
        ok: false,
        message: `HTTP ${statusCode}: ${body.slice(0, 200)}`,
        latencyMs,
      };
    }
    let parsedBody: {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    try {
      parsedBody = JSON.parse(body) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
    } catch {
      return {
        ok: false,
        message: "Endpoint returned HTTP 200 but body is not valid JSON.",
        latencyMs,
      };
    }
    if (!Array.isArray(parsedBody.choices) || parsedBody.choices.length === 0) {
      return {
        ok: false,
        message: "Endpoint response does not match OpenAI /chat/completions schema (`choices` missing).",
        latencyMs,
      };
    }
    const rawContent = parsedBody.choices[0]?.message?.content;
    if (typeof rawContent !== "string" || !rawContent.trim()) {
      return {
        ok: false,
        message: "Endpoint returned an empty assistant message instead of JSON extraction output.",
        latencyMs,
      };
    }
    try {
      // Strictly parse raw content WITHOUT stripping Markdown fences or surrounding prose so endpoints ignoring `json_object` mode fail!
      ExtractedMemoryResponseSchema.parse(JSON.parse(rawContent.trim()));
    } catch {
      return {
        ok: false,
        message: "Endpoint did not return valid `{\"memories\": [...]}` JSON under `json_object` mode.",
        latencyMs,
      };
    }
    return {
      ok: true,
      message: `Connected & verified JSON extraction schema (${latencyMs}ms)`,
      latencyMs,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * Resolves a `(provider, model)` pair into Paseo's required `"provider/model"` string format.
 * Supports `provider === "auto"` (picks first available enabled host provider) and `model === ""` (picks provider's default model).
 */
export async function resolvePaseoProviderSlashModel(options: {
  paseo: PaseoApi;
  provider?: string;
  model?: string;
}): Promise<string> {
  const { paseo } = options;
  const rawProvider = options.provider?.trim() ?? "";
  const rawModel = options.model?.trim() ?? "";

  if (rawProvider.includes("/") && !rawModel) {
    return rawProvider;
  }

  type SnapshotModelItem = {
    id: string;
    isDefault?: boolean;
    isSelectable?: boolean;
  };
  type SnapshotProviderEntry = {
    provider?: string;
    id?: string;
    enabled?: boolean;
    available?: boolean;
    status?: string;
    models?: SnapshotModelItem[];
  };

  let snapshotEntries: SnapshotProviderEntry[] = [];
  if (typeof paseo.providers?.snapshot === "function") {
    const snap = (await paseo.providers.snapshot()) as {
      entries?: SnapshotProviderEntry[];
      providers?: SnapshotProviderEntry[];
    };
    snapshotEntries = snap.entries ?? snap.providers ?? [];
  }

  let providerId = rawProvider && rawProvider !== "auto" ? rawProvider : "";
  if (!providerId && snapshotEntries.length > 0) {
    const ready =
      snapshotEntries.find(
        (p) =>
          p.enabled !== false &&
          (p.status === "ready" || p.status === "available" || p.available === true),
      ) ?? snapshotEntries.find((p) => p.enabled !== false);
    providerId = (ready?.provider ?? ready?.id ?? "").trim();
  }
  if (!providerId && typeof paseo.providers?.listAvailable === "function") {
    const avail = (await paseo.providers.listAvailable()) as {
      providers?: SnapshotProviderEntry[];
    };
    const list = avail.providers ?? [];
    const picked =
      list.find(
        (p) =>
          p.available === true ||
          (p.enabled !== false && (p.status === "available" || p.status === "ready")),
      ) ?? list[0];
    providerId = (picked?.provider ?? picked?.id ?? "").trim();
  }
  if (!providerId) {
    throw new Error("No available Paseo agent provider found on host.");
  }

  if (rawModel) {
    return `${providerId}/${rawModel}`;
  }

  if (typeof paseo.providers?.listModels === "function") {
    const listed = (await paseo.providers.listModels(providerId)) as {
      models?: SnapshotModelItem[];
    };
    const models = listed.models ?? [];
    const chosen =
      models.find((m) => m.isDefault && m.isSelectable !== false) ??
      models.find((m) => m.isSelectable !== false) ??
      models[0];
    if (chosen?.id) {
      return `${providerId}/${chosen.id}`;
    }
  }

  const snapEntry = snapshotEntries.find((p) => (p.provider ?? p.id) === providerId);
  if (snapEntry?.models && snapEntry.models.length > 0) {
    const chosen =
      snapEntry.models.find((m) => m.isDefault && m.isSelectable !== false) ??
      snapEntry.models.find((m) => m.isSelectable !== false) ??
      snapEntry.models[0];
    if (chosen?.id) {
      return `${providerId}/${chosen.id}`;
    }
  }

  throw new Error(
    `Could not determine a model for Paseo provider "${providerId}". Select an explicit model in plugin settings.`,
  );
}

function normalizeStringList(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function formatZodIssueSummary(err: z.ZodError): string {
  const first = err.issues[0];
  if (!first) return "Invalid compaction response format.";
  const pathStr = first.path.length > 0 ? first.path.join(".") : "root";
  return `Compaction output validation failed at "${pathStr}": ${first.message}`;
}

const CompactionMergeGroupSchema = z.object({
  sourceIds: z
    .array(z.string().trim().min(1))
    .min(2)
    .max(10)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate source IDs"),
  title: z.string().trim().min(1).max(120),
  category: z.enum(["preference", "fact", "procedure", "decision", "project", "other"]),
  content: z.string().trim().min(1).max(1_600),
  keywords: z.preprocess(
    (val) => normalizeStringList(val, 12),
    z.array(z.string().min(1)).max(12).default([]),
  ),
  importance: z.number().min(0).max(1).default(0.8),
});

const CompactionRetirementSchema = z.object({
  id: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(200).optional(),
});

const CompactionResponseSchema = z.object({
  merges: z.array(CompactionMergeGroupSchema).max(10).default([]),
  retirements: z.array(CompactionRetirementSchema).max(10).default([]),
});

export type CompactionMergeGroup = z.infer<typeof CompactionResponseSchema>["merges"][number];
export type CompactionRetirement = z.infer<typeof CompactionResponseSchema>["retirements"][number];
export interface CompactionPromptResult {
  merges: CompactionMergeGroup[];
  retirements: CompactionRetirement[];
}

export const MAX_COMPACTABLE_CONTENT_CHARS = 1_600;
const MIN_COMPACTION_BATCH_ITEMS = 2;
const MAX_COMPACTION_BATCH_ITEMS = 25;
const MAX_COMPACTION_BATCH_CHARS = 24_000;

export function selectCompactionBatch(
  memories: readonly MemoryDetail[],
  startOffset = 0,
): {
  batch: MemoryDetail[];
  nextOffset: number;
  skippedLongCount: number;
} {
  let skippedLongCount = 0;
  const eligible = memories.filter((m) => {
    if (m.content.length > MAX_COMPACTABLE_CONTENT_CHARS) {
      skippedLongCount += 1;
      return false;
    }
    return true;
  });

  if (eligible.length < MIN_COMPACTION_BATCH_ITEMS) {
    return { batch: [], nextOffset: 0, skippedLongCount };
  }

  const normalizedStart = ((startOffset % eligible.length) + eligible.length) % eligible.length;
  const batch: MemoryDetail[] = [];
  let charTotal = 0;
  let idx = normalizedStart;
  let visited = 0;

  while (
    visited < eligible.length &&
    batch.length < MAX_COMPACTION_BATCH_ITEMS
  ) {
    const item = eligible[idx]!;
    const itemCost = item.title.length + item.content.length + 120;
    if (batch.length >= MIN_COMPACTION_BATCH_ITEMS && charTotal + itemCost > MAX_COMPACTION_BATCH_CHARS) {
      break;
    }
    batch.push(item);
    charTotal += itemCost;
    idx = (idx + 1) % eligible.length;
    visited += 1;
  }

  const nextOffset = visited >= eligible.length ? 0 : idx;
  return { batch, nextOffset, skippedLongCount };
}

export async function runAgentScopeCompactionPrompt(options: {
  paseo: PaseoApi;
  providerSlashModel: string;
  cwd: string;
  scopeLabel: string;
  currentHostId?: string;
  memories: readonly MemoryDetail[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CompactionPromptResult> {
  if (options.signal?.aborted) {
    throw new Error("Compaction request aborted.");
  }
  if (options.memories.length < MIN_COMPACTION_BATCH_ITEMS) {
    return { merges: [], retirements: [] };
  }

  const candidateById = new Map(options.memories.map((m) => [m.id, m]));
  const todayIso = new Date().toISOString().slice(0, 10);

  const systemPrompt = [
    "You are a hidden memory compaction and pruning engine. Review active memories within a single scope partition to increase information density and retire clearly obsolete one-off notes.",
    "Return ONLY valid JSON matching: {\"merges\": [{ \"sourceIds\": [string, string, ...], \"title\": string, \"category\": \"preference\"|\"fact\"|\"procedure\"|\"decision\"|\"project\"|\"other\", \"content\": string, \"keywords\": string[], \"importance\": number(0..1) }], \"retirements\": [{ \"id\": string, \"reason\": string }]}.",
    "Rules:",
    "1. `merges`: group ONLY overlapping, duplicate, or fragmented memories on the same topic (`sourceIds` MUST contain >= 2 exact IDs from the input). Distill durable conclusions, rules, constraints, and root causes into dense, concise text (`<= 1600` chars); strip chronological narration, repeated phrasing, and transient debug chatter. Keep the original language.",
    "2. `retirements`: retire ONLY clearly obsolete, completed one-off status notes (such as past deployment/PPE/staging states, temporary debug flags, or already-finished task steps) whose `origin` is `automatic`. NEVER retire `origin=explicit` entries, durable user preferences, repository rules, or evergreen root causes.",
    "3. Return {\"merges\": [], \"retirements\": []} if all memories are already concise, distinct, and still relevant.",
    "4. CRITICAL: Do NOT call any tools, do NOT run shell commands, and do NOT read or modify files. Reply with ONLY the raw JSON object.",
    "5. At most 10 merge groups (each 2..10 source IDs) and at most 10 retirements. Limit titles to 100 chars, merged content to 1600 chars, and keywords to 8 terms. Do not list the same ID in both `merges` and `retirements`.",
  ].join("\n");

  const userLines = [
    `## Scope: ${options.scopeLabel}`,
    ...(options.currentHostId ? [`## Current host ID: ${options.currentHostId}`] : []),
    `## Current date (UTC): ${todayIso}`,
    "## Active Memories (use exact `id` values):",
    ...options.memories.map((m) => {
      const created = m.createdAt.slice(0, 10);
      const lastActive = (m.lastUsedAt ?? m.lastAccessedAt ?? m.contentUpdatedAt ?? m.updatedAt).slice(0, 10);
      const hostTag = m.appliesToHostId ? ` | appliesToHost=${m.appliesToHostId}` : "";
      return `- id=${m.id} | title=${redactMemorySecrets(m.title)} | category=${m.category} | origin=${m.origin}${hostTag} | created=${created} | lastActive=${lastActive} | uses=${m.useCount} | importance=${m.importance} | content=${JSON.stringify(redactMemorySecrets(m.content))}`;
    }),
  ];

  const handle = await options.paseo.agents.create({
    config: {
      provider: options.providerSlashModel,
      systemPrompt,
    },
    cwd: options.cwd,
    title: "Personal Memory Compactor",
    prompt: userLines.join("\n"),
    background: true,
    autoArchive: true,
    labels: {
      [MEMORY_EXTRACTOR_AGENT_LABEL]: "true",
    },
    metadata: {
      [MEMORY_MODE_METADATA_KEY]: "off",
    },
  });

  if (options.signal?.aborted) {
    await handle.archive().catch(() => undefined);
    throw new Error("Compaction request aborted.");
  }

  const onAbort = () => {
    void handle.archive().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const waitPromise = handle.waitForFinish(options.timeoutMs ?? 180_000);
    const finish = options.signal
      ? await Promise.race([
          waitPromise,
          new Promise<never>((_resolve, reject) => {
            const rejectOnAbort = () => reject(new Error("Compaction request aborted."));
            if (options.signal!.aborted) {
              rejectOnAbort();
              return;
            }
            options.signal!.addEventListener("abort", rejectOnAbort, { once: true });
          }),
        ])
      : await waitPromise;

    if (options.signal?.aborted) {
      throw new Error("Compaction request aborted.");
    }
    if (finish.status !== "idle") {
      throw new Error(
        finish.error || `Background memory compactor ended with status "${finish.status}".`,
      );
    }
    let rawText = finish.lastMessage?.trim() ?? "";
    if (!rawText && typeof handle.timeline?.refetch === "function") {
      const page = await handle.timeline.refetch({
        direction: "tail",
        limit: 10,
        wholeTurns: true,
      });
      rawText = page.entries
        .map((e) => e.item)
        .filter(
          (item): item is { type: "assistant_message"; text: string } =>
            item.type === "assistant_message",
        )
        .map((item) => item.text.trim())
        .filter(Boolean)
        .join("\n")
        .trim();
    }
    if (!rawText) throw new Error("Empty compaction output.");
    const parsedResult = CompactionResponseSchema.safeParse(parseJsonFromModelText(rawText));
    if (!parsedResult.success) {
      throw new Error(formatZodIssueSummary(parsedResult.error));
    }
    const used = new Set<string>();
    for (const group of parsedResult.data.merges) {
      for (const id of group.sourceIds) {
        if (!candidateById.has(id) || used.has(id))
          throw new Error("Invalid or reused compaction source ID.");
        used.add(id);
      }
    }
    const validRetirements: CompactionRetirement[] = [];
    for (const item of parsedResult.data.retirements) {
      const target = candidateById.get(item.id);
      if (!target || used.has(item.id) || target.origin !== "automatic") {
        continue;
      }
      used.add(item.id);
      validRetirements.push(item);
    }
    return {
      merges: parsedResult.data.merges,
      retirements: validRetirements,
    };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await handle.archive().catch(() => undefined);
  }
}

export class HeuristicMemoryExtractor implements MemoryExtractor {
  async extract(input: TurnExtractionInput): Promise<ExtractedMemoryItem[]> {
    const prompt = input.prompt.trim();
    if (!isExplicitMemoryRequest(prompt)) {
      return [];
    }
    const cleaned = prompt
      .replace(
        /^(?:please\s+)?(?:remember\s+(?:this|that|to)\s*[:：,-]?|keep\s+in\s+mind\s*[:：,-]?)/iu,
        "",
      )
      .replace(
        /^(?:请)?(?:记住(?:这个|一下|以下|这条)?|记下来|帮我记一下|写进记忆|存入记忆)\s*[:：,，-]?/u,
        "",
      )
      .trim();
    if (!cleaned || cleaned.length < 4) {
      return [];
    }
    const hasProjectScope = input.scopes.some((s) => s.type === "project");
    const hasWorkspaceScope = input.scopes.some((s) => s.type === "workspace");
    // Only store in `global` when the note is clearly a personal/communication preference or explicitly scoped across all projects;
    // technical phrases like `全局变量` / `全局配置` / `global variable` / `global state` MUST NOT be misclassified as global user preferences!
    const hasTechnicalGlobalNoun =
      /(?:全局变量|全局状态|全局锁|全局配置|全局常量|全局对象|全局样式|全局中间件|全局异常|全局拦截器|全局路由|全局事务|全局唯一|全局索引|全局缓存|全局单例|全局\s*id\b|\bglobal\s+(?:var|vars|variable|variables|state|lock|locks|config|configuration|constant|constants|object|objects|scope|namespace|css|style|styles|middleware|handler|error|transaction|id|ids|index|indexes|table|cache|mutex|singleton)\b)/iu.test(
        cleaned,
      );
    const anchoredToCurrentRepo =
      /(?:本服务|这个项目|这个仓库|当前项目|当前仓库|本仓库|本项目|\bthis\s+(?:repo|repository|project|service|workspace)\b|\bin\s+this\s+(?:repo|repository|project|service|workspace)\b)/iu.test(
        cleaned,
      );
    const isExplicitGlobal =
      !hasTechnicalGlobalNoun &&
      !anchoredToCurrentRepo &&
      /(?:全局记忆|全局偏好|全局生效|作为全局规则|设为全局|所有项目|跨项目|\b(?:in|into|as|to)\s+global\s+memory\b|\bglobal\s+(?:user\s+)?(?:preference|preferences|memory)\b|\bacross\s+all\s+projects\b|\bevery\s+project\b|\ball\s+projects\b)/iu.test(
        cleaned,
      );
    const hasDomainOrRepoTerm =
      /(?:本服务|这个项目|这个仓库|当前项目|当前仓库|接口|服务|项目|仓库|模块|组件|函数|方法|字段|参数|返回|响应|状态码|报错|错误|异常|日志|数据库|表结构|数据表|主键|索引|缓存|队列|路由|网关|脚本|测试|单测|构建|打包|部署|分支|提交|配置|端口|路径|目录|文件|命名|规范|约定|变量|类型|鉴权|权限|事务|并发|锁|订单|支付|结算|账单|库存|商品|商户|\brepo\b|\brepository\b|\bproject\b|\bworkspace\b|\bapi\b|\brpc\b|\bhttp\b|\bgrpc\b|\bsql\b|\bdb\b|\btable\b|\bschema\b|\bservice\b|\bendpoint\b|\broute\b|\bhandler\b|\berror\b|\bexception\b|\blog\b|\btest\b|\bbuild\b|\bdeploy\b|\bcommit\b|\bbranch\b|\bport\b|\bconfig\b|\bfunction\b|\bclass\b|\bmodule\b)/iu.test(
        cleaned,
      );
    const isPersonalPreference =
      !hasDomainOrRepoTerm &&
      /(?:回复|回答|语言|中文|英文|简体|繁体|简洁|语气|称呼|我喜欢|我习惯|个人偏好|深色|浅色|主题|字号|编辑器|终端|always\s+(?:reply|respond|be\s+concise)|prefer\s+to|my\s+preference|\bconcise\b)/iu.test(
        cleaned,
      );
    const shouldBeGlobalPreference = isExplicitGlobal || isPersonalPreference;

    if (!shouldBeGlobalPreference && !hasProjectScope && !hasWorkspaceScope) {
      // Never leak repository/service-specific rules into global user preferences when neither project nor workspace scope is active!
      return [];
    }
    const title = cleaned.length > 36 ? `${cleaned.slice(0, 35).trimEnd()}…` : cleaned;
    return [
      {
        title,
        category: shouldBeGlobalPreference ? "preference" : "project",
        content: cleaned,
        keywords: cleaned
          .split(/[\s,，。；;、:/]+/u)
          .filter((w) => w.length >= 2)
          .slice(0, 6),
        confidence: 0.85,
        importance: 0.75,
        scopeType: shouldBeGlobalPreference
          ? "global"
          : hasProjectScope
            ? "project"
            : "workspace",
      },
    ];
  }
}
