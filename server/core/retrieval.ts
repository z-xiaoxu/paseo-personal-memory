import type { MemoryDetail, MemoryScope } from "../../shared/memory-types";
import {
  effectiveMemoryStatus,
  isMemoryScopeVisible,
  memoryFeedbackWeight,
  memoryFreshnessWeight,
} from "./model";

const STOP_WORDS = new Set([
  "and",
  "are",
  "for",
  "from",
  "the",
  "this",
  "that",
  "then",
  "with",
  "you",
  "your",
  "have",
  "will",
  "into",
  "about",
]);

interface IndexedMemoryDocument {
  detail: MemoryDetail;
  tokens: string[];
  tokenSet: ReadonlySet<string>;
  titleTokens: ReadonlySet<string>;
  keywordTokens: ReadonlySet<string>;
}

export interface MemoryRetrievalMatch {
  detail: MemoryDetail;
  score: number;
  reasons: string[];
}

export interface MemoryRetrievalOptions {
  limit: number;
  maxCandidates?: number;
  scopes?: readonly MemoryScope[];
  now?: number;
  includeBaseline?: boolean;
}

export function tokenizeMemoryText(value: string): string[] {
  const normalized = value.toLowerCase();
  const tokens = normalized
    .split(/[^\p{L}\p{N}]+/gu)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));

  const chineseRuns = normalized.match(/[\u3400-\u9fff]+/gu) ?? [];
  for (const run of chineseRuns) {
    tokens.push(run);
    for (let index = 0; index < run.length - 1; index += 1) {
      tokens.push(run.slice(index, index + 2));
    }
  }
  return tokens;
}

function createDocument(detail: MemoryDetail): IndexedMemoryDocument {
  const titleTokens = new Set(tokenizeMemoryText(detail.title));
  const keywordTokens = new Set(tokenizeMemoryText(detail.keywords.join(" ")));
  const contentTokens = tokenizeMemoryText(detail.content);
  const tokens = [...titleTokens, ...keywordTokens, ...contentTokens];
  return {
    detail,
    tokens,
    tokenSet: new Set(tokens),
    titleTokens,
    keywordTokens,
  };
}

export function retrieveRelevantMemoryMatches(
  query: string,
  details: readonly MemoryDetail[],
  options: MemoryRetrievalOptions,
): MemoryRetrievalMatch[] {
  if (options.limit <= 0) {
    return [];
  }
  // Crucial security boundary: if `options.scopes` is explicitly passed and empty (`[]`),
  // ZERO scopes are visible, so nothing may match!
  if (options.scopes !== undefined && options.scopes.length === 0) {
    return [];
  }

  const now = options.now ?? Date.now();
  const activeDetails = details.filter((detail) => {
    if (effectiveMemoryStatus(detail, now) !== "active") return false;
    if (options.scopes !== undefined && !isMemoryScopeVisible(detail.scope, options.scopes)) {
      return false;
    }
    return true;
  });

  if (activeDetails.length === 0) {
    return [];
  }

  const queryTokens = Array.from(new Set(tokenizeMemoryText(query)));
  const docs = activeDetails.map(createDocument);
  const docCount = docs.length;

  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of doc.tokenSet) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }

  const matches: MemoryRetrievalMatch[] = [];
  for (const doc of docs) {
    let lexicalScore = 0;
    const matchedTitle: string[] = [];
    const matchedKeywords: string[] = [];
    const matchedContent: string[] = [];

    for (const token of queryTokens) {
      if (!doc.tokenSet.has(token)) continue;
      const idf = Math.log(1 + (docCount + 1) / ((df.get(token) ?? 0) + 1));
      if (doc.titleTokens.has(token)) {
        lexicalScore += 3.0 * idf;
        matchedTitle.push(token);
      } else if (doc.keywordTokens.has(token)) {
        lexicalScore += 2.2 * idf;
        matchedKeywords.push(token);
      } else {
        lexicalScore += 1.0 * idf;
        matchedContent.push(token);
      }
    }

    if (lexicalScore === 0 && !options.includeBaseline) {
      continue;
    }

    const freshness = memoryFreshnessWeight(doc.detail, now);
    const feedback = memoryFeedbackWeight(doc.detail);
    const importanceBoost = 0.6 + 0.4 * (doc.detail.importance ?? 0.5);
    const originBoost = doc.detail.origin === "explicit" ? 1.15 : 1.0;
    const baseScore = lexicalScore > 0 ? lexicalScore : 0.05;
    const score =
      baseScore *
      (0.5 + 0.5 * freshness) *
      (0.6 + 0.4 * feedback) *
      importanceBoost *
      originBoost;

    const reasons: string[] = [];
    if (matchedTitle.length > 0) reasons.push(`title:${matchedTitle.slice(0, 3).join(",")}`);
    if (matchedKeywords.length > 0)
      reasons.push(`keywords:${matchedKeywords.slice(0, 3).join(",")}`);
    if (matchedContent.length > 0) reasons.push(`content:${matchedContent.slice(0, 3).join(",")}`);
    if (reasons.length === 0) reasons.push("baseline");

    matches.push({ detail: doc.detail, score, reasons });
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.detail.updatedAt.localeCompare(a.detail.updatedAt);
  });

  const maxCandidates = options.maxCandidates ?? matches.length;
  return matches.slice(0, Math.min(options.limit, maxCandidates));
}
