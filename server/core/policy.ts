import type {
  MemoryCategory,
  MemoryConversationPolicy,
  MemoryMode,
  MemoryScope,
  MemoryScopePolicy,
  MemoryScopeType,
} from "../../shared/memory-types";
import { memoryScopeKey, normalizeMemoryScope } from "./model";

export type MemoryCommand =
  | { type: "set-mode"; mode: MemoryMode }
  | { type: "forget"; query: string; all: boolean };

export function parseMemoryCommand(value: string): MemoryCommand | null {
  const trimmed = value.trim();
  const normalized = trimmed.toLowerCase();

  if (normalized === "/memory off" || normalized === "/记忆 关闭") {
    return { type: "set-mode", mode: "off" };
  }
  if (normalized === "/memory read-only" || normalized === "/记忆 只读") {
    return { type: "set-mode", mode: "read-only" };
  }
  if (normalized === "/memory on" || normalized === "/记忆 开启") {
    return { type: "set-mode", mode: "on" };
  }

  const allPatterns = [
    /^\/memory\s+forget\s+(?:all|everything)$/iu,
    /^\/记忆\s+忘记\s+(?:全部|所有)$/u,
    /^(?:forget|delete)\s+(?:all|everything)\s+(?:memory|memories)$/iu,
    /^(?:忘记|删除)(?:全部|所有)记忆$/u,
  ];
  if (allPatterns.some((pattern) => pattern.test(trimmed))) {
    return { type: "forget", query: "", all: true };
  }

  const forgetMatch =
    trimmed.match(/^\/memory\s+forget\s+(.+)$/iu) ??
    trimmed.match(/^\/记忆\s+忘记\s+(.+)$/u) ??
    trimmed.match(/^(?:please\s+)?forget\s+(.+)$/iu) ??
    trimmed.match(/^(?:请)?忘记(.+)$/u);

  const query = forgetMatch?.[1]?.trim();
  return query ? { type: "forget", query, all: false } : null;
}

const NEGATED_MEMORY_PATTERNS = [
  /\b(?:do\s+not|don't|dont|never)\s+(?:remember|save|keep\s+in\s+mind)\b/i,
  /(?:不要|别|切勿|不用|无需)(?:记住|记下来|写进记忆|存入记忆)/u,
];

const EXPLICIT_MEMORY_PATTERNS = [
  /\bremember\s+(?:this|that|to)\b/i,
  /\bkeep\s+in\s+mind\b/i,
  /\bsave\s+(?:this\s+)?to\s+memory\b/i,
  /(?:请)?记住(?:这个|一下|以下|我以后|以后|这条)?/u,
  /记下来|帮我记一下|写进记忆|存入记忆/u,
];

export function isExplicitMemoryRequest(prompt: string): boolean {
  if (NEGATED_MEMORY_PATTERNS.some((pattern) => pattern.test(prompt))) {
    return false;
  }
  return EXPLICIT_MEMORY_PATTERNS.some((pattern) => pattern.test(prompt));
}

export function describeMemoryScope(scope: MemoryScope): string {
  if (scope.type === "global") return "Global";
  if (scope.type === "project") return `Project (${scope.id ?? ""})`;
  if (scope.type === "assistant") return `Assistant (${scope.id ?? ""})`;
  return `Workspace (${scope.id ?? ""})`;
}

export function selectMemoryScope(
  requestedType: MemoryScopeType | undefined,
  availableScopes: readonly MemoryScope[],
  category: MemoryCategory,
): MemoryScope {
  const findByType = (type: MemoryScopeType) =>
    availableScopes.find((scope) => scope.type === type);

  const isRepoBound =
    category === "project" || category === "procedure" || category === "decision";

  if (requestedType && !(isRepoBound && requestedType === "global")) {
    const requested = findByType(requestedType);
    if (requested) return requested;
  }

  if (category === "preference") {
    return findByType("global") ?? availableScopes[0] ?? { type: "global" };
  }
  if (isRepoBound) {
    const repoScoped = findByType("project") ?? findByType("workspace");
    if (repoScoped) return repoScoped;
  }
  return findByType("project") ?? findByType("workspace") ?? findByType("global") ?? availableScopes[0] ?? { type: "global" };
}

export function canStoreExtractedMemory(input: {
  category: MemoryCategory;
  requestedScope?: MemoryScopeType;
  scopes: readonly MemoryScope[];
}): boolean {
  if (input.scopes.length === 0) return false;
  const isRepoBound =
    input.category === "project" ||
    input.category === "procedure" ||
    input.category === "decision";
  if (isRepoBound && input.requestedScope === "global") {
    return false;
  }
  if (input.requestedScope) {
    return input.scopes.some((scope) => scope.type === input.requestedScope);
  }
  if (isRepoBound) {
    return input.scopes.some((s) => s.type === "project" || s.type === "workspace");
  }
  return true;
}

export function resolveScopePolicies(input: {
  availableScopes: readonly MemoryScope[];
  policies: readonly MemoryScopePolicy[];
}): { scopes: MemoryScope[]; extractionInstructions: string[] } {
  const policyByKey = new Map(
    input.policies.map((policy) => [memoryScopeKey(policy.scope), policy]),
  );

  const scopes: MemoryScope[] = [];
  const extractionInstructions: string[] = [];

  for (const rawScope of input.availableScopes) {
    const scope = normalizeMemoryScope(rawScope);
    const policy = policyByKey.get(memoryScopeKey(scope));
    if (policy && !policy.enabled) {
      continue;
    }
    scopes.push(scope);
    const guidance = policy?.extractionInstructions.trim();
    if (guidance) {
      extractionInstructions.push(`[${describeMemoryScope(scope)}] ${guidance}`);
    }
  }

  return { scopes, extractionInstructions };
}

export function resolveConversationPolicy(input: {
  policies: readonly MemoryConversationPolicy[];
  agentId: string;
  sessionMode?: MemoryMode;
}): { mode: MemoryMode; extractionInstructions: string[] } {
  const policy = input.policies.find(
    (entry) => entry.target.type === "conversation" && entry.target.id === input.agentId,
  );
  const extractionInstructions: string[] = [];
  const guidance = policy?.extractionInstructions.trim();
  if (guidance) {
    extractionInstructions.push(`[Conversation ${input.agentId}] ${guidance}`);
  }
  if (input.sessionMode) {
    return { mode: input.sessionMode, extractionInstructions };
  }
  if (policy && !policy.enabled) {
    return { mode: "off", extractionInstructions };
  }
  return { mode: "on", extractionInstructions };
}

export function upsertConversationPolicies(
  current: readonly MemoryConversationPolicy[],
  updates: readonly MemoryConversationPolicy[],
): MemoryConversationPolicy[] {
  const map = new Map(current.map((item) => [`${item.target.type}:${item.target.id}`, item]));
  for (const update of updates) {
    map.set(`${update.target.type}:${update.target.id}`, update);
  }
  return Array.from(map.values());
}

export function upsertScopePolicies(
  current: readonly MemoryScopePolicy[],
  updates: readonly MemoryScopePolicy[],
): MemoryScopePolicy[] {
  const map = new Map(current.map((item) => [memoryScopeKey(item.scope), item]));
  for (const update of updates) {
    const normalized = { ...update, scope: normalizeMemoryScope(update.scope) };
    map.set(memoryScopeKey(normalized.scope), normalized);
  }
  return Array.from(map.values());
}
