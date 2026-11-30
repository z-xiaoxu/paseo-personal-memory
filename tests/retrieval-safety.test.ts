import { describe, expect, it } from "vitest";
import { evaluateMemoryExtractionCandidate } from "../server/core/extraction-policy";
import { DEFAULT_MEMORY_SETTINGS, normalizeMemoryScope } from "../server/core/model";
import { isExplicitMemoryRequest, parseMemoryCommand } from "../server/core/policy";
import { memoryIdToFileStem } from "../server/core/private-files";
import { retrieveRelevantMemoryMatches } from "../server/core/retrieval";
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
    path: "/tmp/m1.md",
    charCount: (partial.content ?? "").length,
    content: partial.content ?? "",
    confidence: 0.9,
    sourceAgentIds: ["test"],
    createdAt: now,
    updatedAt: partial.updatedAt ?? now,
    lastAccessedAt: null,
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
});
