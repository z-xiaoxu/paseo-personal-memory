import type {
  MemoryConversationPolicy,
  MemoryScopePolicy,
  MemorySyncDetail,
  MemorySyncOrigin,
} from "../../shared/memory-types";
import { memoryScopeKey, normalizeMemoryScope } from "./model";

export const SUMMARY_INDEX_MARKER = "<!-- personal-memory:detail-index -->";

function deterministicWinner<T>(left: T, right: T): T {
  return JSON.stringify(left).localeCompare(JSON.stringify(right)) >= 0 ? left : right;
}

export function summaryUserContent(value: string): string {
  const markerIndex = value.indexOf(SUMMARY_INDEX_MARKER);
  return (markerIndex >= 0 ? value.slice(0, markerIndex) : value).trim();
}

function summaryBlocks(value: string): string[] {
  return summaryUserContent(value)
    .split(/\n{2,}/u)
    .map((block) => block.trim())
    .filter(Boolean);
}

export function mergeMemorySyncSummaries(local: string, incoming: string): string {
  const blocks = new Map<string, string>();
  for (const block of [...summaryBlocks(local), ...summaryBlocks(incoming)]) {
    const key = block.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
    if (!blocks.has(key)) blocks.set(key, block);
  }
  return [...blocks.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, block]) => block)
    .join("\n\n");
}

export function mergeMemorySyncPolicies(
  local: readonly MemoryConversationPolicy[],
  incoming: readonly MemoryConversationPolicy[],
): MemoryConversationPolicy[] {
  const byKey = new Map(local.map((p) => [`${p.target.type}:${p.target.id}`, p]));
  for (const policy of incoming) {
    const key = `${policy.target.type}:${policy.target.id}`;
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, policy);
      continue;
    }
    byKey.set(key, {
      ...current,
      enabled: current.enabled && policy.enabled,
      extractionInstructions: mergeMemorySyncSummaries(
        current.extractionInstructions,
        policy.extractionInstructions,
      ),
    });
  }
  return Array.from(byKey.values());
}

export function mergeMemorySyncScopePolicies(
  local: readonly MemoryScopePolicy[],
  incoming: readonly MemoryScopePolicy[],
): MemoryScopePolicy[] {
  const byKey = new Map(
    local.map((p) => {
      const normalized = { ...p, scope: normalizeMemoryScope(p.scope) };
      return [memoryScopeKey(normalized.scope), normalized];
    }),
  );
  for (const raw of incoming) {
    const normalizedScope = normalizeMemoryScope(raw.scope);
    const key = memoryScopeKey(normalizedScope);
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, { ...raw, scope: normalizedScope });
      continue;
    }
    byKey.set(key, {
      scope: normalizedScope,
      enabled: current.enabled && raw.enabled,
      extractionInstructions: mergeMemorySyncSummaries(
        current.extractionInstructions,
        raw.extractionInstructions,
      ),
    });
  }
  return Array.from(byKey.values());
}

export function memorySyncOriginKey(origin: MemorySyncOrigin): string {
  return JSON.stringify([origin.hostId, origin.memoryId]);
}

export function incomingMemoryVersionWins(
  local: Pick<MemorySyncDetail, "updatedAt" | "title" | "content" | "status">,
  incoming: Pick<MemorySyncDetail, "updatedAt" | "title" | "content" | "status">,
): boolean {
  if (incoming.updatedAt !== local.updatedAt) {
    return incoming.updatedAt > local.updatedAt;
  }
  return deterministicWinner(local, incoming) === incoming;
}
