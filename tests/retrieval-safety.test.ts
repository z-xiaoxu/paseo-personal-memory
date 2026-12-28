import { describe, expect, it } from "vitest";
import { evaluateMemoryExtractionCandidate } from "../server/core/extraction-policy";
import { DEFAULT_MEMORY_SETTINGS, normalizeMemoryScope } from "../server/core/model";
import { isExplicitMemoryRequest, parseMemoryCommand } from "../server/core/policy";
import { memoryIdToFileStem } from "../server/core/private-files";
import {
  buildRelevantSnippet,
  matchMemoriesForForget,
  retrieveRelevantMemoryMatches,
} from "../server/core/retrieval";
import { computeMemoryRetentionScore } from "../server/core/model";
import {
  buildMemoryTotalDocument,
  buildMemoryTotalSystemPrompt,
} from "../server/core/total-document";
import {
  isSafeMemoryContent,
  parseLocalLoopbackEndpoint,
  redactMemorySecrets,
  validateMemoryFieldsSafety,
} from "../server/core/safety";
import type { MemoryDetail } from "../shared/memory-types";

function makeDetail(partial: Partial<MemoryDetail>): MemoryDetail {
  const now = new Date().toISOString();
  return {
    id: partial.id ?? "m1",
    title: partial.title ?? "测试记忆",
    category: partial.category ?? "project",
    keywords: partial.keywords ?? [],
    path: partial.path ?? "/tmp/m1.md",
    charCount: (partial.content ?? "").length,
    content: partial.content ?? "",
    confidence: 0.9,
    sourceAgentIds: ["test"],
    createdAt: partial.createdAt ?? now,
    updatedAt: partial.updatedAt ?? now,
    contentUpdatedAt: partial.contentUpdatedAt,
    lastAccessedAt: partial.lastAccessedAt ?? null,
    lastConfirmedAt: partial.lastConfirmedAt ?? null,
    scope: partial.scope ?? { type: "global" },
    origin: partial.origin ?? "automatic",
    status: partial.status ?? "active",
    importance: partial.importance ?? 0.5,
    sourceRefs: [],
    validFrom: now,
    validUntil: null,
    supersedes: [],
    useCount: 0,
    helpfulCount: partial.helpfulCount ?? 0,
    unhelpfulCount: partial.unhelpfulCount ?? 0,
    lastUsedAt: null,
    sensitive: false,
    appliesToHostId: partial.appliesToHostId,
    encrypted: false,
  };
}

describe("Safety, Loopback Validation, Policy, and Lexical Retrieval (pure in-memory)", () => {
  it("blocks credentials across title/content/keywords, transient logs, and personal sensitive data", () => {
    const fakeStripeKey = ["sk", "live", "1234567890abcdef"].join("_");
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "abcdefghijk", "lmnopqrstuv"].join(".");
    const fakeGhToken = ["ghp", "1234567890abcdefghijkl"].join("_");
    const fakeGhKeyword = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

    expect(isSafeMemoryContent(`api_key=${fakeStripeKey}`)).toBe(false);
    expect(isSafeMemoryContent(`Authorization: Bearer ${fakeJwt}`)).toBe(false);
    expect(redactMemorySecrets(`token: ${fakeGhToken}`)).toContain("[REDACTED]");

    expect(
      validateMemoryFieldsSafety({
        title: "safe",
        content: "safe",
        keywords: [fakeGhKeyword],
      }),
    ).toEqual({ ok: false, field: "keywords" });

    const secretDecision = evaluateMemoryExtractionCandidate({
      candidate: { title: "AWS", content: `AWS key ${fakeAwsKey}`, confidence: 0.99 },
      explicit: true,
      settings: DEFAULT_MEMORY_SETTINGS,
    });
    expect(secretDecision).toEqual({ accepted: false, reason: "secret" });

    const sensitiveDecision = evaluateMemoryExtractionCandidate({
      candidate: { title: "Note", content: "这是一份私人病历记录", confidence: 0.95 },
      explicit: false,
      settings: { ...DEFAULT_MEMORY_SETTINGS, sensitiveMemoryPolicy: "exclude" },
    });
    expect(sensitiveDecision).toEqual({ accepted: false, reason: "sensitive" });

    const transientDecision = evaluateMemoryExtractionCandidate({
      candidate: {
        title: "Err",
        content: "command failed with exit code 1 ECONNREFUSED",
        confidence: 0.9,
      },
      explicit: false,
      settings: DEFAULT_MEMORY_SETTINGS,
    });
    expect(transientDecision).toEqual({ accepted: false, reason: "transient" });
  });

  it("strictly validates loopback endpoints and blocks 127.evil.com, credentials, query, and hash", () => {
    expect(() => parseLocalLoopbackEndpoint("http://127.evil.com:8080/v1")).toThrow();
    expect(() => parseLocalLoopbackEndpoint("https://api.openai.com/v1")).toThrow();
    expect(() => parseLocalLoopbackEndpoint("http://user:pass@127.0.0.1:3425/v1")).toThrow();
    expect(() => parseLocalLoopbackEndpoint("http://127.0.0.1:3425/v1?foo=bar")).toThrow();
    expect(() => parseLocalLoopbackEndpoint("http://127.0.0.1:3425/v1#frag")).toThrow();
    expect(() => parseLocalLoopbackEndpoint("http://127.0.0.1:0/v1")).toThrow();

    const localhostParsed = parseLocalLoopbackEndpoint("http://localhost:3425/v1/");
    expect(localhostParsed.connectAddress).toBe("127.0.0.1");
    expect(localhostParsed.family).toBe(4);
    expect(localhostParsed.basePath).toBe("/v1");

    const ipv6Parsed = parseLocalLoopbackEndpoint("http://[::1]:11434/v1");
    expect(ipv6Parsed.connectAddress).toBe("::1");
    expect(ipv6Parsed.family).toBe(6);
  });

  it("prevents case-insensitive stem collisions and refuses widening broken private scopes to global", () => {
    const stemUpper = memoryIdToFileStem("mem-Abc123");
    const stemLower = memoryIdToFileStem("mem-abc123");
    expect(stemUpper.toLowerCase()).not.toBe(stemLower.toLowerCase());

    expect(() => normalizeMemoryScope({ type: "project" })).toThrow();
    expect(() => normalizeMemoryScope({ type: "workspace", id: "   " })).toThrow();
    expect(normalizeMemoryScope({ type: "global" })).toEqual({ type: "global" });
  });

  it("parses English and Chinese /memory commands and explicit remember intent", () => {
    expect(parseMemoryCommand("/memory off")).toEqual({ type: "set-mode", mode: "off" });
    expect(parseMemoryCommand("/记忆 只读")).toEqual({ type: "set-mode", mode: "read-only" });
    expect(parseMemoryCommand("/memory forget 退款状态机")).toEqual({
      type: "forget",
      query: "退款状态机",
      all: false,
    });
    expect(parseMemoryCommand("/记忆 忘记 全部")).toEqual({
      type: "forget",
      query: "",
      all: true,
    });
    expect(isExplicitMemoryRequest("请记住以后用 pnpm 跑单测")).toBe(true);
    expect(isExplicitMemoryRequest("Please remember to format with prettier")).toBe(true);
    expect(isExplicitMemoryRequest("不要记住刚才那句测试输入")).toBe(false);
    expect(isExplicitMemoryRequest("Please don't remember this temporary note")).toBe(false);
  });

  it("ranks Chinese 2-gram & English tokens with strict scope isolation (including empty scopes=[])", () => {
    const details = [
      makeDetail({
        id: "refund",
        title: "退款状态机约定",
        keywords: ["退款", "结算"],
        content: "退款终态只能由结算回调推进。",
        scope: { type: "project", id: "settle" },
      }),
      makeDetail({
        id: "other-project",
        title: "退款测试脚本",
        content: "另一个项目的退款脚本。",
        scope: { type: "project", id: "other" },
      }),
      makeDetail({
        id: "disputed",
        title: "已标错的退款规则",
        content: "这条退款规则已经作废。",
        status: "disputed",
        scope: { type: "project", id: "settle" },
      }),
    ];

    const matches = retrieveRelevantMemoryMatches("退款状态怎么推进", details, {
      limit: 5,
      scopes: [{ type: "project", id: "settle" }],
    });
    expect(matches.map((m) => m.detail.id)).toEqual(["refund"]);

    // Empty scopes array MUST return zero matches rather than matching the entire store!
    const emptyMatches = retrieveRelevantMemoryMatches("退款", details, {
      limit: 5,
      scopes: [],
    });
    expect(emptyMatches).toEqual([]);
  });

  it("matches CJK-Latin boundaries, camelCase/snake_case, C++, single CJK chars, prefers full query coverage, and never boosts unhelpful memories", () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    const oldTs = new Date(now - 89 * 86_400_000).toISOString();
    const recentTs = new Date(now - 1 * 86_400_000).toISOString();

    const techDetails = [
      makeDetail({ id: "redis-zh", title: "Redis缓存", content: "缓存层配置说明" }),
      makeDetail({ id: "camel", title: "getUserById", content: "用户信息查询函数" }),
      makeDetail({ id: "cpp", title: "C++", content: "底层编解码模块" }),
      makeDetail({ id: "lock", title: "全局锁", content: "文件锁保护并发写" }),
    ];

    expect(retrieveRelevantMemoryMatches("Redis", techDetails, { limit: 3, now }).map((m) => m.detail.id)).toContain("redis-zh");
    expect(retrieveRelevantMemoryMatches("get_user_by_id", techDetails, { limit: 3, now }).map((m) => m.detail.id)).toContain("camel");
    expect(retrieveRelevantMemoryMatches("C++", techDetails, { limit: 3, now }).map((m) => m.detail.id)).toContain("cpp");
    expect(retrieveRelevantMemoryMatches("锁", techDetails, { limit: 3, now }).map((m) => m.detail.id)).toContain("lock");

    // Generic title ("项目概览") MUST NOT outrank precise multi-term body match ("Redis" + "端口")
    const coverageDetails = [
      makeDetail({ id: "generic", title: "项目概览", content: "这是一个普通项目介绍文档。" }),
      makeDetail({ id: "precise", title: "运维手册", content: "线上 Redis 默认监听端口为 6379。" }),
    ];
    const covMatches = retrieveRelevantMemoryMatches("项目 Redis 端口", coverageDetails, {
      limit: 2,
      now,
    });
    expect(covMatches[0]!.detail.id).toBe("precise");

    // Unhelpful feedback updating `updatedAt` MUST NOT raise retention score or retrieval score
    const beforeUnhelpful = makeDetail({
      id: "stale",
      title: "过时部署步骤",
      content: "旧版手工发布命令",
      origin: "automatic",
      createdAt: oldTs,
      updatedAt: oldTs,
      contentUpdatedAt: oldTs,
      importance: 0.7,
    });
    const afterUnhelpful = makeDetail({
      ...beforeUnhelpful,
      updatedAt: recentTs,
      unhelpfulCount: 1,
    });
    expect(computeMemoryRetentionScore(afterUnhelpful, now)).toBeLessThan(
      computeMemoryRetentionScore(beforeUnhelpful, now),
    );
    const scoreBefore = retrieveRelevantMemoryMatches("部署步骤", [beforeUnhelpful], { limit: 1, now })[0]!.score;
    const scoreAfter = retrieveRelevantMemoryMatches("部署步骤", [afterUnhelpful], { limit: 1, now })[0]!.score;
    expect(scoreAfter).toBeLessThan(scoreBefore);

    // Core old decision retains higher LRU score than brand-new unconfirmed workspace note
    const coreDecision = makeDetail({
      id: "core-decision",
      title: "核心架构决策",
      content: "使用零依赖静态协议",
      origin: "explicit",
      importance: 1,
      helpfulCount: 1,
      createdAt: new Date(now - 180 * 86_400_000).toISOString(),
      updatedAt: new Date(now - 180 * 86_400_000).toISOString(),
      contentUpdatedAt: new Date(now - 180 * 86_400_000).toISOString(),
    });
    const tempWorkspaceNote = makeDetail({
      id: "temp-ws",
      title: "临时排查笔记",
      content: "记录当前调试参数",
      origin: "automatic",
      scope: { type: "workspace", id: "ws-tmp" },
      importance: 0.5,
      createdAt: recentTs,
      updatedAt: recentTs,
      contentUpdatedAt: recentTs,
    });
    expect(computeMemoryRetentionScore(coreDecision, now)).toBeGreaterThan(
      computeMemoryRetentionScore(tempWorkspaceNote, now),
    );

    // Snippet centers around the matching keyword when match appears deep in content
    const longBody = `${"前文背景说明。".repeat(45)}关键配置项为 REDIS_PORT=6379。${"补充说明。".repeat(20)}`;
    const snippet = buildRelevantSnippet(longBody, "REDIS_PORT", 120);
    expect(snippet).toContain("REDIS_PORT=6379");

    // Strict forget matcher excludes partial single-token overlap
    const forgetCandidates = [
      makeDetail({ id: "a", title: "退款超时", content: "退款 5s 超时" }),
      makeDetail({ id: "b", title: "登录超时", content: "登录 30m 超时" }),
      makeDetail({ id: "c", title: "退款对账", content: "每日对账" }),
    ];
    expect(matchMemoriesForForget("退款超时", forgetCandidates).map((d) => d.id)).toEqual(["a"]);

    // Total index document caps rendered entries to prevent unbounded growth
    const many = Array.from({ length: 55 }, (_, i) =>
      makeDetail({ id: `m-${i}`, title: `条目 ${i}`, path: `/tmp/pmem/details/m-${i}.md` }),
    );
    const totalDoc = buildMemoryTotalDocument({
      totalDocumentPath: "/tmp/pmem/agent-indexes/a--1.md",
      memoryRoot: "/tmp/pmem",
      enabled: true,
      scopes: [{ type: "global" }],
      details: many,
    });
    expect(totalDoc).toContain("Showing top 40 highest-value active memories; 15 more active entries are omitted");
  });

  it("prefers current host affinity without hiding remote hosts, prunes weak tail noise, and omits empty summary hints", () => {
    const now = Date.parse("2026-12-28T00:00:00.000Z");
    const ts = new Date(now).toISOString();

    const hostDetails = [
      makeDetail({
        id: "mac-gh",
        title: "Mac 官方 GitHub CLI 路径",
        keywords: ["gh", "github-cli"],
        content: "官方 GitHub CLI 位于 /opt/homebrew/bin/gh。",
        appliesToHostId: "host-mac",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "devbox-gh",
        title: "Linux DevBox 官方 GitHub CLI 路径",
        keywords: ["gh", "github-cli"],
        content: "官方 GitHub CLI 位于 ~/.local/bin/gh。",
        appliesToHostId: "host-devbox",
        createdAt: ts,
        updatedAt: ts,
      }),
    ];

    const onDevbox = retrieveRelevantMemoryMatches("官方 GitHub CLI 路径", hostDetails, {
      limit: 5,
      currentHostId: "host-devbox",
      now,
    });
    expect(onDevbox.map((m) => m.detail.id)).toEqual(["devbox-gh", "mac-gh"]);

    // Explicitly querying another host's ID overrides default current-host affinity
    // even when tokenizer drops 1-char suffixes (host-a vs host-b) and avoids prefix false matches (host-1 vs host-10)
    const collidingHostDetails = [
      makeDetail({
        id: "host-a-gh",
        title: "GitHub CLI 路径",
        keywords: ["gh"],
        content: "官方 gh 路径说明。",
        appliesToHostId: "host-a",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "host-b-gh",
        title: "GitHub CLI 路径",
        keywords: ["gh"],
        content: "官方 gh 路径说明。",
        appliesToHostId: "host-b",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "host-1-gh",
        title: "GitHub CLI 路径",
        keywords: ["gh"],
        content: "官方 gh 路径说明。",
        appliesToHostId: "host-1",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "host-10-gh",
        title: "GitHub CLI 路径",
        keywords: ["gh"],
        content: "官方 gh 路径说明。",
        appliesToHostId: "host-10",
        createdAt: ts,
        updatedAt: ts,
      }),
    ];
    const explicitHostB = retrieveRelevantMemoryMatches("host-b gh", collidingHostDetails, {
      limit: 5,
      currentHostId: "host-a",
      now,
    });
    expect(explicitHostB[0]!.detail.id).toBe("host-b-gh");

    const explicitHost10 = retrieveRelevantMemoryMatches("host-10 gh", collidingHostDetails, {
      limit: 5,
      currentHostId: "host-1",
      now,
    });
    expect(explicitHost10[0]!.detail.id).toBe("host-10-gh");

    // Exact Chinese phrase inside a longer sentence is NEVER pruned even with low weighted coverage
    const exactPhraseDetails = [
      makeDetail({
        id: "refund-title",
        title: "退款超时",
        content: "相关说明",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "refund-body",
        title: "支付规则",
        content: "处理退款超时规则",
        createdAt: ts,
        updatedAt: ts,
      }),
    ];
    const exactPhraseHits = retrieveRelevantMemoryMatches("退款超时", exactPhraseDetails, {
      limit: 5,
      now,
    });
    expect(exactPhraseHits.map((m) => m.detail.id)).toEqual(["refund-title", "refund-body"]);

    // Multi-term query prunes low-coverage weak tail noise far below top-1
    const noisyDetails = [
      makeDetail({
        id: "tcc-json",
        title: "TCC JSON 配置必须格式化",
        keywords: ["TCC", "JSON", "格式化"],
        content: "在字节 TCC 配置中心创建或更新 JSON 配置时必须格式化输出，2 空格缩进换行。",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "noise-doc",
        title: "飞书提测文档模板",
        keywords: ["提测文档", "模板"],
        content: "标题格式固定，正文用分点短句描述，不要写长段落。",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "noise-build",
        title: "本地编译限制",
        keywords: ["编译", "CI"],
        content: "改完代码默认只做轻量格式检查，编译交给远端流水线。",
        createdAt: ts,
        updatedAt: ts,
      }),
    ];
    const pruned = retrieveRelevantMemoryMatches("TCC JSON 格式化", noisyDetails, {
      limit: 5,
      now,
    });
    expect(pruned.map((m) => m.detail.id)).toEqual(["tcc-json"]);

    // Opting out of tail pruning preserves weaker candidates (used by turn extraction)
    const unpruned = retrieveRelevantMemoryMatches("TCC JSON 格式化", noisyDetails, {
      limit: 5,
      pruneTail: false,
      now,
    });
    expect(unpruned.length).toBeGreaterThan(1);

    // Single-term query preserves full-coverage content hits even when lower scored than top-1
    const singleTermDetails = [
      makeDetail({
        id: "paseo-top",
        title: "Paseo 插件配置",
        keywords: ["paseo"],
        content: "Paseo 插件管理与重载方式。",
        origin: "explicit",
        importance: 1,
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDetail({
        id: "paseo-old",
        title: "开发机环境记录",
        content: "这台机器上也装了 paseo 客户端。",
        origin: "automatic",
        importance: 0.2,
        createdAt: new Date(now - 200 * 86_400_000).toISOString(),
        updatedAt: new Date(now - 200 * 86_400_000).toISOString(),
      }),
    ];
    const singleHits = retrieveRelevantMemoryMatches("paseo", singleTermDetails, {
      limit: 5,
      now,
    });
    expect(singleHits.map((m) => m.detail.id)).toEqual(["paseo-top", "paseo-old"]);

    // Empty summary omits `id: "summary"` hint in read-only and encrypted prompts
    const roNoSummary = buildMemoryTotalSystemPrompt("/tmp/pmem/agent-indexes/a--1.md", {
      readOnly: true,
      hasSummary: false,
    });
    expect(roNoSummary).not.toContain('id: "summary"');
    const encNoSummary = buildMemoryTotalSystemPrompt("/tmp/pmem/agent-indexes/a--1.md", {
      encryptedAtRest: true,
      hasSummary: false,
    });
    expect(encNoSummary).not.toContain('id: "summary"');
    const encWithSummary = buildMemoryTotalSystemPrompt("/tmp/pmem/agent-indexes/a--1.md", {
      encryptedAtRest: true,
      hasSummary: true,
    });
    expect(encWithSummary).toContain('id: "summary"');
  });
});
