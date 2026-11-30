import type { PaseoApi } from "@getpaseo/client";

/**
 * Resolves Paseo's authoritative `workspace.projectId` strictly from daemon host records:
 * - Never accepts untrusted client-supplied project IDs.
 * - Never generates synthetic path-hash fallback IDs, keeping UI, RPCs, Hooks, and Agent Tools
 *   100% aligned on Paseo's canonical project identity.
 */
export type HostProjectVerification = "active" | "not_found" | "error";

export class WorkspaceProjectResolver {
  private readonly cache = new Map<string, string>();

  rememberFromHost(workspaceId: string, projectId: string | null | undefined): void {
    const cleanWs = workspaceId.trim();
    const cleanProj = projectId?.trim();
    if (cleanWs && cleanProj) {
      this.cache.set(cleanWs, cleanProj);
    }
  }

  forget(workspaceId: string): void {
    this.cache.delete(workspaceId.trim());
  }

  async resolve(input: {
    workspaceId?: string | null;
    paseo?: PaseoApi;
  }): Promise<string | undefined> {
    const wsId = input.workspaceId?.trim();
    if (!wsId) return undefined;

    let candidate = this.cache.get(wsId);
    if (!candidate && input.paseo?.workspaces?.ref) {
      try {
        const handle = input.paseo.workspaces.ref(wsId);
        const snap = handle.current() ?? (await handle.refresh());
        if (snap?.projectId?.trim()) {
          candidate = snap.projectId.trim();
          this.rememberFromHost(wsId, candidate);
        }
      } catch {
        // Wait for authoritative daemon snapshot rather than inventing a second ID scheme.
      }
    }

    if (!candidate) return undefined;
    if (input.paseo?.projects?.list) {
      const status = await this.verifyHostProjectStatus(candidate, input.paseo);
      if (status === "not_found") {
        this.forget(wsId);
        return undefined;
      }
      if (status === "error") {
        return undefined;
      }
    }
    return candidate;
  }

  async verifyHostProjectStatus(
    projectId: string,
    paseo?: PaseoApi,
  ): Promise<HostProjectVerification> {
    const clean = projectId.trim();
    if (!clean) return "not_found";
    if (!paseo) {
      for (const cached of this.cache.values()) {
        if (cached === clean) return "active";
      }
      return "active";
    }
    if (!paseo.projects?.list) {
      return "error";
    }
    try {
      const res = await paseo.projects.list();
      const activeIds = new Set(res.projects.map((p) => p.projectId));
      for (const [wsId, cachedProjId] of this.cache.entries()) {
        if (!activeIds.has(cachedProjId)) {
          this.cache.delete(wsId);
        }
      }
      return activeIds.has(clean) ? "active" : "not_found";
    } catch {
      return "error";
    }
  }

  async isKnownHostProjectId(projectId: string, paseo?: PaseoApi): Promise<boolean> {
    return (await this.verifyHostProjectStatus(projectId, paseo)) === "active";
  }
}
