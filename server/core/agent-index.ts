import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { MemoryScope, MemoryState } from "../../shared/memory-types";
import {
  listPrivateSubdirFilesSync,
  readPrivateFileUtf8Sync,
  removePrivateFileSync,
  resolvePrivateRootDirReadOnly,
  withStoreLockAsync,
  withStoreLockSync,
  writePrivateFileAtomicSync,
} from "./private-files";
import { effectiveMemoryStatus, isMemoryScopeVisible } from "./model";
import { buildMemoryTotalDocument, buildMemoryTotalSystemPrompt } from "./total-document";

function sanitizeLowerSegment(value: string, fallback = "agent"): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.slice(0, 32) || fallback;
}

export class MemoryAgentIndex {
  private readonly canonicalRoot: string;
  private readonly indexDir: string;

  constructor(memoryRoot: string) {
    this.canonicalRoot = resolvePrivateRootDirReadOnly(memoryRoot);
    this.indexDir = path.join(this.canonicalRoot, "agent-indexes");
  }

  /**
   * Produces a collision-free, case-insensitive-safe index filename for exact `(agentId, projectId, workspaceId)` tuples.
   */
  pathForAgent(agentId: string, projectId?: string, workspaceId?: string): string {
    const cleanAgent = agentId.trim();
    const cleanProject = projectId?.trim() ?? "";
    const cleanWorkspace = workspaceId?.trim() ?? "";
    const tupleDigest = createHash("sha256")
      .update(JSON.stringify([cleanAgent, cleanProject, cleanWorkspace]))
      .digest("hex")
      .slice(0, 16);
    const prefix = sanitizeLowerSegment(cleanAgent, "agent");
    return path.join(this.indexDir, `${prefix}--${tupleDigest}.md`);
  }

  removeForAgent(agentId: string, projectId?: string, workspaceId?: string): void {
    const indexPath = this.pathForAgent(agentId, projectId, workspaceId);
    removePrivateFileSync(this.canonicalRoot, indexPath);
  }

  /**
   * Removes EVERY index file belonging to `agentId` across all `(projectId, workspaceId)` tuples,
   * so switching memory `off` removes prior project-scoped indexes even if project resolution is transiently unavailable or after hot-reload.
   */
  removeAllForAgent(agentId: string, knownProjectId?: string, knownWorkspaceId?: string): void {
    const cleanAgent = agentId.trim();
    if (!cleanAgent) return;
    this.removeForAgent(cleanAgent, knownProjectId, knownWorkspaceId);
    this.removeForAgent(cleanAgent, undefined, knownWorkspaceId);
    this.removeForAgent(cleanAgent, knownProjectId, undefined);
    this.removeForAgent(cleanAgent, undefined, undefined);

    const expectedHeader = `- agent_id: ${JSON.stringify(cleanAgent)}`;
    const expectedPrefix = `${sanitizeLowerSegment(cleanAgent, "agent")}--`;
    for (const filePath of listPrivateSubdirFilesSync(this.canonicalRoot, this.indexDir)) {
      const base = path.basename(filePath);
      if (!base.startsWith(expectedPrefix) || !base.endsWith(".md")) continue;
      try {
        const text = readPrivateFileUtf8Sync(this.canonicalRoot, filePath);
        if (text.includes(expectedHeader) || !text.includes("- agent_id: ")) {
          removePrivateFileSync(this.canonicalRoot, filePath);
        }
      } catch {
        removePrivateFileSync(this.canonicalRoot, filePath);
      }
    }
  }

  purgeLegacyPlaintextIndexes(_keepPaths: ReadonlySet<string> = new Set()): void {
    const files = listPrivateSubdirFilesSync(this.canonicalRoot, this.indexDir);
    let firstError: unknown = null;
    for (const filePath of files) {
      // When encryption is enabled, ZERO files remain in `agent-indexes/` so neither IDs nor scopes/timestamps are exposed in plaintext!
      try {
        removePrivateFileSync(this.canonicalRoot, filePath);
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    }
    if (firstError !== null) {
      throw firstError;
    }
  }

  /**
   * Garbage-collects orphan `agent-indexes/*.md` files from closed/historical agent sessions
   * that are not in `activeKeepPaths` and have not been updated within `maxAgeMs`.
   */
  pruneStaleIndexes(
    activeKeepPaths: ReadonlySet<string>,
    maxAgeMs = 2 * 86_400_000,
    nowMs = Date.now(),
  ): number {
    const keepLower = new Set(Array.from(activeKeepPaths, (p) => p.toLowerCase()));
    const indexFilePattern = /^[a-z0-9._-]+--[0-9a-f]{16}\.md$/;
    let pruned = 0;
    for (const filePath of listPrivateSubdirFilesSync(this.canonicalRoot, this.indexDir)) {
      const base = path.basename(filePath);
      if (!indexFilePattern.test(base)) continue;
      if (keepLower.has(filePath.toLowerCase())) continue;
      try {
        const st = lstatSync(filePath);
        if (st.isFile() && nowMs - st.mtimeMs >= maxAgeMs) {
          removePrivateFileSync(this.canonicalRoot, filePath);
          pruned += 1;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
    }
    return pruned;
  }

  systemPromptForAgent(
    agentId: string,
    options?: {
      projectId?: string;
      workspaceId?: string;
      currentHostId?: string;
      encryptedAtRest?: boolean;
      readOnly?: boolean;
      isSubagent?: boolean;
      proactiveStewardship?: boolean;
      hasSummary?: boolean;
    },
  ): string {
    return buildMemoryTotalSystemPrompt(
      this.pathForAgent(agentId, options?.projectId, options?.workspaceId),
      options,
    );
  }

  private renderAndWriteUnderOwnedLock(
    indexPath: string,
    input: {
      agentId: string;
      state: MemoryState;
      enabled: boolean;
      scopes: readonly MemoryScope[];
      isStoreEncryptedNow?: () => boolean;
      loadFreshRenderInputUnderLock?: () => {
        state: MemoryState;
        enabled: boolean;
        scopes: readonly MemoryScope[];
      };
    },
  ): string {
    const fresh = input.loadFreshRenderInputUnderLock
      ? input.loadFreshRenderInputUnderLock()
      : { state: input.state, enabled: input.enabled, scopes: input.scopes };

    const encryptedNow = input.isStoreEncryptedNow
      ? input.isStoreEncryptedNow()
      : fresh.state.settings.encryptAtRest;

    if (encryptedNow) {
      this.purgeLegacyPlaintextIndexes();
      return indexPath;
    }

    const visibleDetails = fresh.enabled
      ? fresh.state.details.filter(
          (detail) =>
            effectiveMemoryStatus(detail) === "active" &&
            isMemoryScopeVisible(detail.scope, fresh.scopes),
        )
      : [];
    const includeSummary =
      fresh.enabled &&
      fresh.scopes.some((scope) => scope.type === "global") &&
      fresh.state.summary.trim().length > 0;
    const content = buildMemoryTotalDocument({
      agentId: input.agentId,
      currentHostId: fresh.state.hostId,
      totalDocumentPath: indexPath,
      memoryRoot: this.canonicalRoot,
      enabled: fresh.enabled,
      encryptedAtRest: false,
      scopes: fresh.scopes,
      summaryPath: includeSummary ? fresh.state.summaryPath : undefined,
      details: visibleDetails,
      maxChars: fresh.state.settings.maxInjectedChars,
    });
    writePrivateFileAtomicSync(indexPath, content, this.canonicalRoot);
    return indexPath;
  }

  write(input: {
    agentId: string;
    projectId?: string;
    workspaceId?: string;
    state: MemoryState;
    enabled: boolean;
    scopes: readonly MemoryScope[];
    isStoreEncryptedNow?: () => boolean;
    loadFreshRenderInputUnderLock?: () => {
      state: MemoryState;
      enabled: boolean;
      scopes: readonly MemoryScope[];
    };
  }): string {
    const indexPath = this.pathForAgent(input.agentId, input.projectId, input.workspaceId);
    return withStoreLockSync(this.canonicalRoot, () =>
      this.renderAndWriteUnderOwnedLock(indexPath, input),
    );
  }

  writeAsync(
    input: {
      agentId: string;
      projectId?: string;
      workspaceId?: string;
      state: MemoryState;
      enabled: boolean;
      scopes: readonly MemoryScope[];
      isStoreEncryptedNow?: () => boolean;
      loadFreshRenderInputUnderLock?: () => {
        state: MemoryState;
        enabled: boolean;
        scopes: readonly MemoryScope[];
      };
    },
    options?: { signal?: AbortSignal },
  ): Promise<string> {
    const indexPath = this.pathForAgent(input.agentId, input.projectId, input.workspaceId);
    return withStoreLockAsync(
      this.canonicalRoot,
      () => this.renderAndWriteUnderOwnedLock(indexPath, input),
      options,
    );
  }
}
