import type { MemoryDetail, MemoryScope, MemorySettings, MemoryStatus } from "../../shared/memory-types";

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: true,
  autoExtract: true,
  maxInjectedChars: 8_000,
  maxRetrievedDetails: 3,
  autoConsolidate: true,
  showSources: true,
  retentionDays: 90,
  maxActiveMemories: 300,
  inactiveGraceDays: 30,
  encryptAtRest: false,
  sensitiveMemoryPolicy: "exclude",
  maxCandidates: 24,
};

export function normalizeMemorySettings(
  settings?: Partial<MemorySettings>,
): MemorySettings {
  return {
    ...DEFAULT_MEMORY_SETTINGS,
    ...settings,
  };
}

/**
 * Normalizes a scope WITHOUT silently widening a broken private scope (`project` / `workspace` / `assistant`
 * missing an `id`) into `global`!
 */
export function normalizeMemoryScope(scope?: MemoryScope): MemoryScope {
  if (!scope || scope.type === "global") {
    return { type: "global" };
  }
  const id = scope.id?.trim();
  if (!id) {
    throw new Error(`Scope "${scope.type}" requires a non-empty id.`);
  }
  return { type: scope.type, id };
}

export function memoryScopeKey(scope?: MemoryScope): string {
  const normalized = normalizeMemoryScope(scope);
  if (normalized.type === "global") {
    return "global";
  }
  return `${normalized.type}:${normalized.id}`;
}

export function isMemoryScopeVisible(
  memoryScope: MemoryScope | undefined,
  visibleScopes: readonly MemoryScope[],
): boolean {
  if (visibleScopes.length === 0) return false;
  const key = memoryScopeKey(memoryScope);
  return visibleScopes.some((scope) => memoryScopeKey(scope) === key);
}

export function effectiveMemoryStatus(
  detail: Pick<MemoryDetail, "status" | "validUntil">,
  now = Date.now(),
): MemoryStatus {
  const status = detail.status ?? "active";
  if (status !== "active") {
    return status;
  }
  if (detail.validUntil) {
    const untilMs = new Date(detail.validUntil).getTime();
    if (Number.isFinite(untilMs) && untilMs <= now) {
      return "expired";
    }
  }
  return "active";
}

export function memoryFeedbackWeight(
  detail: Pick<MemoryDetail, "helpfulCount" | "unhelpfulCount">,
): number {
  const helpful = detail.helpfulCount ?? 0;
  const unhelpful = detail.unhelpfulCount ?? 0;
  return (helpful + 1) / (helpful + unhelpful + 2);
}

export function memoryLastActiveMs(
  detail: Pick<MemoryDetail, "updatedAt" | "lastUsedAt" | "lastAccessedAt">,
): number {
  const candidates = [detail.updatedAt, detail.lastUsedAt, detail.lastAccessedAt]
    .filter((val): val is string => typeof val === "string" && val.length > 0)
    .map((iso) => new Date(iso).getTime())
    .filter((ms) => Number.isFinite(ms));
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

/**
 * Multi-dimensional weighted-LRU retention score combining:
 * - Last-active recency (`max(updatedAt, lastUsedAt, lastAccessedAt)`)
 * - Query/read frequency (`ln(1 + useCount)`)
 * - Importance (`0..1`) & helpful/unhelpful feedback ratio
 * - Explicit save protection bonus
 */
export function computeMemoryRetentionScore(
  detail: Pick<
    MemoryDetail,
    | "updatedAt"
    | "lastUsedAt"
    | "lastAccessedAt"
    | "useCount"
    | "importance"
    | "helpfulCount"
    | "unhelpfulCount"
    | "origin"
  >,
  now = Date.now(),
): number {
  const lastActive = memoryLastActiveMs(detail);
  const idleDays = lastActive > 0 ? Math.max(0, now - lastActive) / 86_400_000 : 365;
  const recencyScore = Math.exp(-idleDays / 45);
  const frequencyScore = Math.min(1, Math.log1p(Math.max(0, detail.useCount ?? 0)) / Math.log(21));
  const importanceScore = Math.max(0, Math.min(1, detail.importance ?? 0.5));
  const feedbackScore = memoryFeedbackWeight(detail);
  const originBonus = detail.origin === "explicit" ? 0.15 : 0;

  return (
    0.4 * recencyScore +
    0.25 * frequencyScore +
    0.2 * importanceScore +
    0.15 * feedbackScore +
    originBonus
  );
}

export function memoryFreshnessWeight(
  detail: Pick<MemoryDetail, "updatedAt" | "lastUsedAt" | "lastAccessedAt">,
  now = Date.now(),
): number {
  const activeMs = memoryLastActiveMs(detail);
  if (!activeMs) {
    return 0.5;
  }
  const ageDays = Math.max(0, now - activeMs) / 86_400_000;
  return Math.max(0.2, Math.exp(-ageDays / 180));
}
