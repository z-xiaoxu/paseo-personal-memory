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
  currentHostId?: string;
  now?: number;
  includeBaseline?: boolean;
  pruneTail?: boolean;
}

const SPECIAL_TECH_TOKENS = /(?:c\+\+|c#|f#|\.net|node\.js|next\.js|vue\.js|react\.js)/giu;

function normalizePhraseText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function isAsciiIdentChar(ch: string): boolean {
  return ch.length > 0 && /[a-z0-9_-]/u.test(ch);
}

function queryMentionsHostId(normalizedQuery: string, hostId: string): boolean {
  const needle = normalizePhraseText(hostId);
  if (!needle) return false;
  let fromIndex = 0;
  while (fromIndex <= normalizedQuery.length - needle.length) {
    const idx = normalizedQuery.indexOf(needle, fromIndex);
    if (idx < 0) return false;
    const before = idx > 0 ? normalizedQuery[idx - 1]! : "";
    const after =
      idx + needle.length < normalizedQuery.length ? normalizedQuery[idx + needle.length]! : "";
    if (!isAsciiIdentChar(before) && !isAsciiIdentChar(after)) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
}

export function tokenizeMemoryText(value: string): string[] {
  const nfkc = value.normalize("NFKC");
  const tokens: string[] = [];

  // Preserve technical tokens containing punctuation such as C++, C#, Node.js
  for (const match of nfkc.match(SPECIAL_TECH_TOKENS) ?? []) {
    tokens.push(match.toLowerCase());
  }

  // Split camelCase / PascalCase, digit-letter boundaries, and CJK-Latin boundaries before lowercasing
  const boundarySeparated = nfkc
    .replace(/([\u3400-\u9fff])([A-Za-z0-9])/gu, "$1 $2")
    .replace(/([A-Za-z0-9])([\u3400-\u9fff])/gu, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/_/gu, " ");

  const rawSegments = nfkc
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/gu)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !STOP_WORDS.has(s));
  for (const seg of rawSegments) {
    tokens.push(seg);
    if (seg.includes("_")) {
      const joined = seg.replace(/_/gu, "");
      if (joined.length >= 2 && !STOP_WORDS.has(joined)) {
        tokens.push(joined);
      }
    }
  }

  const splitSegments = boundarySeparated
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/gu)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
  for (const seg of splitSegments) {
    tokens.push(seg);
  }

  const normalized = nfkc.toLowerCase();
  const chineseRuns = normalized.match(/[\u3400-\u9fff]+/gu) ?? [];
  for (const run of chineseRuns) {
    if (run.length >= 2) {
      tokens.push(run);
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      tokens.push(run.slice(index, index + 2));
    }
  }
  return tokens;
}

function createDocument(detail: MemoryDetail): IndexedMemoryDocument {
  const titleTokens = new Set(tokenizeMemoryText(detail.title));
  const keywordSource = detail.appliesToHostId
    ? [...detail.keywords, detail.appliesToHostId]
    : detail.keywords;
  const keywordTokens = new Set(tokenizeMemoryText(keywordSource.join(" ")));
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

export function buildRelevantSnippet(content: string, query: string, maxChars = 220): string {
  const clean = content.replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;

  const lower = clean.toLowerCase();
  const phrase = normalizePhraseText(query);
  let hitIndex = phrase.length >= 1 ? lower.indexOf(phrase) : -1;

  if (hitIndex < 0) {
    const queryTokens = Array.from(new Set(tokenizeMemoryText(query))).sort(
      (a, b) => b.length - a.length,
    );
    for (const token of queryTokens) {
      const idx = lower.indexOf(token);
      if (idx >= 0) {
        hitIndex = idx;
        break;
      }
    }
  }

  if (hitIndex < 0 || hitIndex < Math.floor(maxChars * 0.4)) {
    return `${clean.slice(0, maxChars).trimEnd()}…`;
  }

  const start = Math.max(0, hitIndex - Math.floor(maxChars * 0.35));
  const end = Math.min(clean.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

/**
 * Strict phrase matching used exclusively by `memory_forget(query)` and `/memory forget <query>`.
 * Prevents partial single-token fuzzy overlap (e.g. forgetting "退款超时" accidentally deleting "登录超时").
 */
export function matchMemoriesForForget(
  query: string,
  details: readonly MemoryDetail[],
  scopes?: readonly MemoryScope[],
  now = Date.now(),
): MemoryDetail[] {
  if (scopes !== undefined && scopes.length === 0) {
    return [];
  }
  const normalizedQuery = normalizePhraseText(query);
  if (!normalizedQuery) {
    return [];
  }

  const activeDetails = details.filter((detail) => {
    if (effectiveMemoryStatus(detail, now) !== "active") return false;
    if (scopes !== undefined && !isMemoryScopeVisible(detail.scope, scopes)) return false;
    return true;
  });

  const matched: MemoryDetail[] = [];
  for (const detail of activeDetails) {
    const titleNorm = normalizePhraseText(detail.title);
    const keywordsNorm = detail.keywords.map(normalizePhraseText);
    const contentNorm = normalizePhraseText(detail.content);

    const exactHit =
      titleNorm.includes(normalizedQuery) ||
      keywordsNorm.some((kw) => kw === normalizedQuery || kw.includes(normalizedQuery)) ||
      contentNorm.includes(normalizedQuery);
    if (exactHit) {
      matched.push(detail);
    }
  }
  return matched;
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

  const normalizedQuery = normalizePhraseText(query);
  const currentHostId = options.currentHostId?.trim();
  const queryTokens = Array.from(new Set(tokenizeMemoryText(query)));
  const isSingleCharQuery = queryTokens.length === 0 && normalizedQuery.length === 1;
  const docs = activeDetails.map(createDocument);
  const docCount = docs.length;

  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of doc.tokenSet) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }

  const tokenIdf = (token: string): number => {
    const freq = df.get(token) ?? 0;
    // BM25-style IDF: strongly down-weights ubiquitous terms while remaining non-negative
    return Math.log(1 + (docCount - freq + 0.5) / (freq + 0.5));
  };

  let totalQueryWeight = 0;
  for (const token of queryTokens) {
    totalQueryWeight += Math.max(0.1, tokenIdf(token));
  }

  const mentionedHosts = new Set<string>();
  for (const doc of docs) {
    const boundHost = doc.detail.appliesToHostId;
    if (boundHost && queryMentionsHostId(normalizedQuery, boundHost)) {
      mentionedHosts.add(boundHost);
    }
  }

  const matches: Array<MemoryRetrievalMatch & { coverage: number; exactPhraseMatch: boolean }> = [];
  for (const doc of docs) {
    let lexicalScore = 0;
    let matchedQueryWeight = 0;
    const matchedTitle: string[] = [];
    const matchedKeywords: string[] = [];
    const matchedContent: string[] = [];

    if (isSingleCharQuery) {
      const titleNorm = normalizePhraseText(doc.detail.title);
      const keywordsNorm = normalizePhraseText(doc.detail.keywords.join(" "));
      const contentNorm = normalizePhraseText(doc.detail.content);
      if (titleNorm.includes(normalizedQuery)) {
        lexicalScore += 3.0;
        matchedTitle.push(normalizedQuery);
      } else if (keywordsNorm.includes(normalizedQuery)) {
        lexicalScore += 2.2;
        matchedKeywords.push(normalizedQuery);
      } else if (contentNorm.includes(normalizedQuery)) {
        lexicalScore += 1.0;
        matchedContent.push(normalizedQuery);
      }
      matchedQueryWeight = lexicalScore > 0 ? 1 : 0;
    } else {
      for (const token of queryTokens) {
        if (!doc.tokenSet.has(token)) continue;
        const idf = tokenIdf(token);
        matchedQueryWeight += Math.max(0.1, idf);
        if (doc.titleTokens.has(token)) {
          lexicalScore += 2.0 * idf;
          matchedTitle.push(token);
        } else if (doc.keywordTokens.has(token)) {
          lexicalScore += 1.6 * idf;
          matchedKeywords.push(token);
        } else {
          lexicalScore += 1.0 * idf;
          matchedContent.push(token);
        }
      }
    }

    if (lexicalScore === 0 && !options.includeBaseline) {
      continue;
    }

    const coverage =
      isSingleCharQuery
        ? matchedQueryWeight
        : totalQueryWeight > 0
          ? matchedQueryWeight / totalQueryWeight
          : 0;

    // Exact phrase boost when full query appears verbatim in title/keywords/content
    let phraseBoost = 1.0;
    let exactPhraseMatch = false;
    if (normalizedQuery.length >= 2) {
      const titleNorm = normalizePhraseText(doc.detail.title);
      const keywordsNorm = doc.detail.keywords.map(normalizePhraseText);
      const contentNorm = normalizePhraseText(doc.detail.content);
      if (titleNorm.includes(normalizedQuery)) {
        phraseBoost = 1.25;
        exactPhraseMatch = true;
      } else if (keywordsNorm.some((kw) => kw.includes(normalizedQuery))) {
        phraseBoost = 1.18;
        exactPhraseMatch = true;
      } else if (contentNorm.includes(normalizedQuery)) {
        phraseBoost = 1.12;
        exactPhraseMatch = true;
      }
    }

    const freshness = memoryFreshnessWeight(doc.detail, now);
    const feedback = memoryFeedbackWeight(doc.detail);
    const negativePenalty =
      (doc.detail.unhelpfulCount ?? 0) > (doc.detail.helpfulCount ?? 0) ? 0.5 : 1.0;
    const importanceBoost = 0.7 + 0.3 * (doc.detail.importance ?? 0.5);
    const originBoost = doc.detail.origin === "explicit" ? 1.1 : 1.0;
    let hostAffinity = 1.0;
    if (doc.detail.appliesToHostId) {
      if (mentionedHosts.size > 0) {
        hostAffinity = mentionedHosts.has(doc.detail.appliesToHostId) ? 1.25 : 0.85;
      } else if (currentHostId) {
        hostAffinity = doc.detail.appliesToHostId === currentHostId ? 1.15 : 0.85;
      }
    }
    const baseScore = lexicalScore > 0 ? lexicalScore * (0.25 + 0.75 * coverage) * phraseBoost : 0.05;
    const score =
      baseScore *
      (0.65 + 0.35 * freshness) *
      (0.6 + 0.4 * feedback) *
      negativePenalty *
      importanceBoost *
      originBoost *
      hostAffinity;

    const reasons: string[] = [];
    if (matchedTitle.length > 0) reasons.push(`title:${matchedTitle.slice(0, 3).join(",")}`);
    if (matchedKeywords.length > 0)
      reasons.push(`keywords:${matchedKeywords.slice(0, 3).join(",")}`);
    if (matchedContent.length > 0) reasons.push(`content:${matchedContent.slice(0, 3).join(",")}`);
    if (reasons.length === 0) reasons.push("baseline");

    matches.push({ detail: doc.detail, score, reasons, coverage, exactPhraseMatch });
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.detail.updatedAt.localeCompare(a.detail.updatedAt);
  });

  // Conservative relative tail pruning: always keep top-1, exact phrase matches, and
  // high-coverage hits, while trimming weak partial-overlap tail noise far below top-1.
  const shouldPruneTail =
    options.pruneTail !== false && !options.includeBaseline && matches.length > 1;
  const filtered = shouldPruneTail
    ? matches.filter((m, idx) => {
        if (idx === 0 || m.exactPhraseMatch) return true;
        const topScore = matches[0]!.score;
        return m.score >= topScore * 0.25 || m.coverage >= 0.5;
      })
    : matches;

  const maxCandidates = options.maxCandidates ?? filtered.length;
  return filtered
    .slice(0, Math.min(options.limit, maxCandidates))
    .map(({ detail, score, reasons }) => ({ detail, score, reasons }));
}
