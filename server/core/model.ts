import type { MemoryDetail, MemoryScope, MemorySettings, MemoryStatus } from "../../shared/memory-types";

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: true,
  autoExtract: true,
  maxInjectedChars: 8_000,
  maxRetrievedDetails: 3,
  autoConsolidate: true,
  showSources: true,
  retentionDays: 0,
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

export function memoryFreshnessWeight(
  detail: Pick<MemoryDetail, "updatedAt">,
  now = Date.now(),
): number {
  const updatedAt = new Date(detail.updatedAt).getTime();
  if (!Number.isFinite(updatedAt)) {
    return 0.5;
  }
  const ageDays = Math.max(0, now - updatedAt) / 86_400_000;
  return Math.max(0.2, Math.exp(-ageDays / 180));
}
