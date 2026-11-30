import http from "node:http";
import https from "node:https";
import type { PaseoApi } from "@getpaseo/client";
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

export class PaseoAgentMemoryExtractor implements MemoryExtractor {
  private readonly fallback = new HeuristicMemoryExtractor();
  private readonly timeoutMs: number;

  constructor(options?: { timeoutMs?: number }) {
    this.timeoutMs = options?.timeoutMs ?? 45_000;
  }

  async extract(input: TurnExtractionInput, signal?: AbortSignal): Promise<ExtractedMemoryItem[]> {
    if (signal?.aborted) {
      throw new Error("Extractor request aborted.");
    }

    const promptText = input.prompt.trim();
    const answerText = input.answer.trim();
    // Skip spawning a background agent on trivial chitchat turns (e.g. "ok", "继续", "谢谢")!
    if (
      promptText.length < 6 &&
      answerText.length < 80 &&
      !isExplicitMemoryRequest(promptText)
    ) {
      return [];
    }

    const paseo = input.runtimeContext?.paseo;
    const sourceProvider = input.runtimeContext?.sourceProvider?.trim();
    const sourceCwd = input.runtimeContext?.sourceCwd?.trim();
    if (
      typeof paseo?.agents?.create !== "function" ||
      !sourceProvider ||
      !sourceCwd
    ) {
      return this.fallback.extract(input);
    }

    const handle = await paseo.agents.create({
      config: {
        provider: sourceProvider,
        systemPrompt: [
          buildExtractionSystemPrompt(),
          "6. CRITICAL: Do NOT call any tools, do NOT run shell commands, and do NOT read or modify files. Return ONLY the raw JSON object.",
        ].join("\n"),
      },
      cwd: sourceCwd,
      title: "Personal Memory Organizer",
      prompt: buildExtractionUserPrompt(input),
      background: true,
      autoArchive: true,
      labels: {
        [MEMORY_EXTRACTOR_AGENT_LABEL]: "true",
      },
      metadata: {
        [MEMORY_MODE_METADATA_KEY]: "off",
      },
    });

    const onAbort = () => {
      void handle.archive().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (signal?.aborted) {
        throw new Error("Extractor request aborted.");
      }

      const waitPromise = handle.waitForFinish(this.timeoutMs);
      const result = signal
        ? await Promise.race([
            waitPromise,
            new Promise<never>((_resolve, reject) => {
              const handleAbort = () => reject(new Error("Extractor request aborted."));
              if (signal.aborted) {
                handleAbort();
                return;
              }
              signal.addEventListener("abort", handleAbort, { once: true });
            }),
          ])
        : await waitPromise;

      if (signal?.aborted) {
        throw new Error("Extractor request aborted.");
      }
      if (result.status !== "idle") {
        throw new Error(
          result.error || `Background memory organizer ended with status "${result.status}".`,
        );
      }

      let rawText = result.lastMessage?.trim() ?? "";
      if (!rawText && typeof handle.timeline?.refetch === "function") {
        const page = await handle.timeline.refetch({
          direction: "tail",
          limit: 10,
          wholeTurns: true,
        });
        const assistantTexts = page.entries
          .map((e) => e.item)
          .filter((item): item is { type: "assistant_message"; text: string } => item.type === "assistant_message")
          .map((item) => item.text.trim())
          .filter(Boolean);
        rawText = assistantTexts.join("\n").trim();
      }
      if (!rawText) {
        return [];
      }
      const parsed = ExtractedMemoryResponseSchema.parse(parseJsonFromModelText(rawText));
      return parsed.memories;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await handle.archive().catch(() => undefined);
    }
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
