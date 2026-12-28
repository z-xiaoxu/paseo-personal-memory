import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { PARENT_AGENT_ID_LABEL, type PaseoApi } from "./paseo-types";
import {
  consolidateMemoriesRpc,
  createMemoryRpc,
  deleteMemoriesRpc,
  editMemoryRpc,
  feedbackMemoryRpc,
  generateHostSyncKeyRpc,
  getHostSyncStatusRpc,
  preparePairingRpc,
  previewHostSyncRpc,
  getScheduleStatusesRpc,
  getStateRpc,
  getWorkspaceMemoriesRpc,
  memoryChangesSubscription,
  MEMORY_TIMELINE_KIND,
  MEMORY_TIMELINE_VERSION,
  promoteMemoryRpc,
  runHostSyncNowRpc,
  runScheduleNowRpc,
  runSlashCommandRpc,
  searchMemoriesRpc,
  setComposerModeRpc,
  updateStoreSettingsRpc,
  updateSummaryRpc,
  type MemoryTimelineNotice,
} from "../shared/contracts";
import { memoryKind, type MemoryMode } from "../shared/memory-types";
import {
  MEMORY_AGENT_ID_METADATA_KEY,
  MEMORY_LOOKUP_METADATA_KEY,
  MEMORY_LOOKUP_METADATA_PREFIX,
  MEMORY_MODE_METADATA_KEY,
  type PersonalMemoryPluginSettings,
} from "../shared/settings";
import { effectiveMemoryStatus, memoryScopeKey } from "./core/model";
import { parseMemoryCommand } from "./core/policy";
import { retrieveRelevantMemoryMatches } from "./core/retrieval";
import type { WorkspaceProjectResolver } from "./project-resolver";
import type { MemoryService } from "./service/memory-service";
import type { MemoryScheduleRunner } from "./service/scheduler";
import type { HostSyncService } from "./service/sync-service";
import { parseAgentMemoryMode, resolveConsistentLiveAgentSnapshot } from "./tools";

export interface ChangeBroadcaster {
  notify: (activeCount: number) => void;
  subscribe: (
    listener: (payload: { revision: number; updatedAt: string; activeCount: number }) => void,
  ) => () => void;
}

export function createChangeBroadcaster(): ChangeBroadcaster {
  let revision = 0;
  const listeners = new Set<
    (payload: { revision: number; updatedAt: string; activeCount: number }) => void
  >();

  return {
    notify(activeCount: number) {
      revision += 1;
      const payload = {
        revision,
        updatedAt: new Date().toISOString(),
        activeCount,
      };
      for (const listener of listeners) {
        try {
          listener(payload);
        } catch {
          // Ignore individual subscriber errors.
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

async function appendCommandTimelineNotice(
  paseo: PaseoApi,
  agentId: string,
  notice: MemoryTimelineNotice,
): Promise<void> {
  const safeNotice: MemoryTimelineNotice = {
    action: notice.action,
    summary: notice.summary.slice(0, 400),
    titles: [],
  };
  await paseo.agents.ref(agentId).timeline.append({
    type: "plugin",
    id: randomUUID(),
    kind: MEMORY_TIMELINE_KIND,
    version: MEMORY_TIMELINE_VERSION,
    data: safeNotice,
  });
}

export function registerMemoryRpcs(options: {
  server: PluginServerContext;
  service: MemoryService;
  projectResolver: WorkspaceProjectResolver;
  broadcaster: ChangeBroadcaster;
  scheduler?: MemoryScheduleRunner;
  hostSync?: HostSyncService;
  onPaseoObserved?: (paseo: PaseoApi) => void;
  getSettings: () => PersonalMemoryPluginSettings;
}): void {
  const {
    server,
    service,
    projectResolver,
    broadcaster,
    scheduler,
    hostSync,
    onPaseoObserved,
  } = options;

  server.handle(getStateRpc, async (_input, { paseo }) => {
    onPaseoObserved?.(paseo);
    return service.getState();
  });

  server.handle(updateStoreSettingsRpc, async (patch) => {
    const nextState = await service.enqueueWrite(() =>
      service.store.runWithLockAsync(() => service.update({ settings: patch })),
    );
    if (patch.enabled === true && scheduler && options.getSettings) {
      scheduler.syncSchedules(options.getSettings().schedules);
    }
    return nextState;
  });

  server.handle(getWorkspaceMemoriesRpc, async ({ workspaceId }, { paseo }) => {
    const state = service.getState();
    const resolvedProjectId =
      (await projectResolver.resolve({
        workspaceId,
        paseo,
      })) ?? null;

    const wsKey = memoryScopeKey({ type: "workspace", id: workspaceId });
    const projKey = resolvedProjectId
      ? memoryScopeKey({ type: "project", id: resolvedProjectId })
      : null;

    const workspaceMemories = state.details.filter(
      (d) => effectiveMemoryStatus(d) === "active" && memoryScopeKey(d.scope) === wsKey,
    );
    const projectMemories = projKey
      ? state.details.filter(
          (d) => effectiveMemoryStatus(d) === "active" && memoryScopeKey(d.scope) === projKey,
        )
      : [];
    const globalCount = state.details.filter(
      (d) => d.scope.type === "global" && effectiveMemoryStatus(d) === "active",
    ).length;

    return {
      projectId: resolvedProjectId,
      workspaceId,
      workspaceMemories,
      projectMemories,
      globalCount,
      encryptAtRest: state.settings.encryptAtRest,
    };
  });

  const assertVerifiedHostProject = async (targetProjId: string, paseo: PaseoApi) => {
    const status = await projectResolver.verifyHostProjectStatus(targetProjId, paseo);
    if (status === "not_found") {
      throw new Error(
        `Unknown Paseo project ID "${targetProjId}". Select a registered Paseo project.`,
      );
    }
    if (status === "error") {
      throw new Error(
        `Failed to verify Paseo project ID "${targetProjId}" against host daemon.`,
      );
    }
  };

  const assertVerifiedActiveWorkspace = async (targetWsId: string, paseo?: PaseoApi) => {
    const cleanWs = targetWsId.trim();
    if (!cleanWs) {
      throw new Error("Workspace scope requires a non-empty workspace ID.");
    }
    if (paseo?.workspaces?.ref) {
      let snap;
      try {
        const handle = paseo.workspaces.ref(cleanWs);
        snap = (await handle.refresh().catch(() => null)) ?? handle.current();
      } catch {
        throw new Error(`Failed to verify Paseo workspace "${cleanWs}" on host.`);
      }
      const archivingAt = (snap as { archivingAt?: string | null } | null)?.archivingAt;
      const archivedAt = (snap as { archivedAt?: string | null } | null)?.archivedAt;
      if (!snap || Boolean(archivingAt) || Boolean(archivedAt)) {
        throw new Error(
          `Cannot create or move active memory into archiving, archived, or unknown workspace "${cleanWs}".`,
        );
      }
      // Host confirms workspace is active (not archiving/archived): clear any stale local archive flag if workspace was restored!
      if (service.isWorkspaceArchived(cleanWs)) {
        service.markWorkspaceActive(cleanWs);
      }
      return;
    }
    if (service.isWorkspaceArchived(cleanWs)) {
      throw new Error(
        `Cannot create or move active memory into archived workspace "${cleanWs}".`,
      );
    }
  };

  server.handle(createMemoryRpc, async (input, { paseo }) => {
    return service.enqueueWrite(() =>
      service.store.runWithLockAsync(
        async () => {
          if (input.scope?.type === "project") {
            await assertVerifiedHostProject(input.scope.id ?? "", paseo);
          } else if (input.scope?.type === "workspace") {
            await assertVerifiedActiveWorkspace(input.scope.id ?? "", paseo);
          }
          service.store.reloadForWriteUnderActiveLock();
          const state = service.update({ createDetail: input });
          const created = state.details[state.details.length - 1];
          if (!created) {
            throw new Error("Failed to create memory.");
          }
          return { created, state };
        },
        { skipInitialReload: true },
      ),
    );
  });

  server.handle(editMemoryRpc, async (input, { paseo }) => {
    return service.enqueueWrite(() =>
      service.store.runWithLockAsync(
        async () => {
          const existingEntry = service.store.getCatalogEntry(input.id);
          const effectiveScope = input.scope ?? existingEntry?.scope;
          const nextStatus = input.status ?? existingEntry?.status ?? "active";
          if (effectiveScope?.type === "project") {
            await assertVerifiedHostProject(effectiveScope.id ?? "", paseo);
          } else if (effectiveScope?.type === "workspace" && nextStatus === "active") {
            await assertVerifiedActiveWorkspace(effectiveScope.id ?? "", paseo);
          }
          service.store.reloadForWriteUnderActiveLock();
          return service.update({ editDetail: input });
        },
        { skipInitialReload: true },
      ),
    );
  });

  server.handle(deleteMemoriesRpc, async ({ ids }) =>
    service.enqueueWrite(() =>
      service.store.runWithLockAsync(() => service.update({ deleteDetailIds: ids })),
    ),
  );

  server.handle(feedbackMemoryRpc, async ({ id, value }) =>
    service.enqueueWrite(() =>
      service.store.runWithLockAsync(() => service.update({ feedback: { id, value } })),
    ),
  );

  server.handle(promoteMemoryRpc, async ({ id, targetScope }, { paseo }) => {
    return service.enqueueWrite(() =>
      service.store.runWithLockAsync(
        async () => {
          if (targetScope.type === "project") {
            await assertVerifiedHostProject(targetScope.id ?? "", paseo);
          } else if (targetScope.type === "workspace") {
            await assertVerifiedActiveWorkspace(targetScope.id ?? "", paseo);
          }
          service.store.reloadForWriteUnderActiveLock();
          return service.promoteMemory(id, targetScope);
        },
        { skipInitialReload: true },
      ),
    );
  });

  server.handle(setComposerModeRpc, async ({ agentId, lookupNonce, mode }, { paseo }) => {
    const rpcDeadlineMs = Date.now() + 20_000;
    const assertWithinRpcBudget = () => {
      if (Date.now() > rpcDeadlineMs) {
        throw new Error("Composer mode update timed out before completion.");
      }
    };

    return service.enqueueWrite(() =>
      service.store.runWithLockAsync(
        async () => {
          assertWithinRpcBudget();
          let resolvedAgentId = agentId?.trim() || "";
          const lookupKey = lookupNonce ? `${MEMORY_LOOKUP_METADATA_PREFIX}${lookupNonce}` : "";

          if (!resolvedAgentId && lookupNonce) {
            let cursor: string | undefined;
            do {
              assertWithinRpcBudget();
              const listed = await paseo.agents.list({
                includeBackground: true,
                page: { limit: 200, ...(cursor ? { cursor } : {}) },
              });
              const matched = listed.entries.find(
                (entry) =>
                  entry.agent.metadata?.[lookupKey] === true ||
                  entry.agent.metadata?.[MEMORY_LOOKUP_METADATA_KEY] === lookupNonce,
              );
              if (matched) {
                resolvedAgentId = matched.agent.id;
                break;
              }
              cursor = listed.pageInfo?.nextCursor ?? undefined;
            } while (cursor);

            if (!resolvedAgentId) {
              throw new Error("Running agent for composer was not found on host.");
            }
          }

          assertWithinRpcBudget();
          let consistent = await resolveConsistentLiveAgentSnapshot({
            agentId: resolvedAgentId,
            paseo,
            projectResolver,
          });
          assertWithinRpcBudget();

          await paseo.agents.ref(resolvedAgentId).setMetadata({
            [MEMORY_AGENT_ID_METADATA_KEY]: resolvedAgentId,
            ...(lookupNonce
              ? {
                  [lookupKey]: null,
                  [MEMORY_LOOKUP_METADATA_KEY]: null,
                }
              : {}),
            [MEMORY_MODE_METADATA_KEY]: mode,
          });

          // Re-verify consistent `(projectId, workspaceId)` if agent moved during `setMetadata`!
          const postMeta = await paseo.agents.ref(resolvedAgentId).refresh().catch(() => null);
          if (
            postMeta?.agent &&
            (postMeta.agent.workspaceId ?? undefined) !== consistent.workspaceId
          ) {
            consistent = await resolveConsistentLiveAgentSnapshot({
              agentId: resolvedAgentId,
              paseo,
              projectResolver,
            });
          }

          await service.applyLiveAgentModeChangeAsync(
            {
              agentId: resolvedAgentId,
              projectId: consistent.projectId,
              workspaceId: consistent.workspaceId,
              isSubagent: consistent.isSubagent,
            },
            mode,
          );
          return { ok: true, agentId: resolvedAgentId, mode };
        },
        { skipInitialReload: true },
      ),
    );
  });

  server.handle(updateSummaryRpc, async ({ summary }) =>
    service.enqueueWrite(() =>
      service.store.runWithLockAsync(() => service.update({ summary })),
    ),
  );

  server.handle(consolidateMemoriesRpc, async (_input, { paseo }) => {
    onPaseoObserved?.(paseo);
    return service.enqueueWrite(() => service.consolidateAsync());
  });

  server.handle(getScheduleStatusesRpc, async (_input, { paseo }) => {
    onPaseoObserved?.(paseo);
    return {
      statuses: scheduler?.getStatuses() ?? [],
    };
  });

  server.handle(runScheduleNowRpc, async ({ scheduleId }, { paseo }) => {
    onPaseoObserved?.(paseo);
    if (!scheduler) {
      return {
        ok: false,
        summary: "Maintenance scheduler is not initialized.",
        status: null,
      };
    }
    return scheduler.triggerScheduleFromRpc(scheduleId, paseo);
  });

  server.handle(getHostSyncStatusRpc, async (_input, { paseo }) => {
    onPaseoObserved?.(paseo);
    if (!hostSync) {
      return {
        enabled: false,
        replicaId: service.store.getHostSyncReplicaId(),
        keyConfigured: false,
        listening: false,
        listenAddress: null,
        listenError: null,
        running: false,
        lastSyncAt: null,
        lastSummary: null,
        lastError: null,
        lastStats: null,
        nextScheduledAt: null,
        suggestedListenHosts: [],
      };
    }
    await hostSync.waitForReconcile();
    return hostSync.getStatus();
  });

  server.handle(previewHostSyncRpc, async ({ peer }, { paseo }) => {
    onPaseoObserved?.(paseo);
    if (!hostSync) throw new Error("Host sync service is not initialized.");
    return hostSync.preview(peer, paseo);
  });

  server.handle(preparePairingRpc, async ({ peerUrl, pairingKey }, { paseo }) => {
    onPaseoObserved?.(paseo);
    if (!hostSync) throw new Error("Host sync service is not initialized.");
    return hostSync.preparePairing(peerUrl, pairingKey);
  });

  server.handle(generateHostSyncKeyRpc, async (_input, { paseo }) => {
    onPaseoObserved?.(paseo);
    if (!hostSync) {
      throw new Error("Host sync service is not initialized.");
    }
    return hostSync.generatePairingKey();
  });

  server.handle(runHostSyncNowRpc, async (_input, { paseo }) => {
    onPaseoObserved?.(paseo);
    if (!hostSync) {
      throw new Error("Host sync service is not initialized.");
    }
    return hostSync.syncWithPeerNow(paseo, "manual");
  });

  server.handle(searchMemoriesRpc, async ({ query, scopeType, category, includeInactive }) => {
    const state = service.getState();
    let details = state.details;
    if (scopeType !== "all") {
      details = details.filter((d) => d.scope.type === scopeType);
    }
    if (category !== "all") {
      details = details.filter((d) => d.category === category || memoryKind(d.category) === category);
    }
    // A validity deadline can pass before the next scheduled consolidation.
    details = includeInactive
      ? details.map((d) => ({ ...d, status: effectiveMemoryStatus(d) }))
      : details.filter((d) => effectiveMemoryStatus(d) === "active");

    const trimmed = query.trim();
    if (!trimmed) {
      const sorted = [...details].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { items: sorted };
    }

    if (includeInactive) {
      const q = trimmed.toLowerCase();
      const filtered = details
        .filter(
          (d) =>
            d.title.toLowerCase().includes(q) ||
            d.content.toLowerCase().includes(q) ||
            d.keywords.some((k) => k.toLowerCase().includes(q)),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { items: filtered };
    }

    const matches = retrieveRelevantMemoryMatches(trimmed, details, {
      limit: 50,
      maxCandidates: 100,
      currentHostId: state.hostId,
    });
    return { items: matches.map((m) => m.detail) };
  });

  server.handle(runSlashCommandRpc, async ({ agentId, args }, { paseo }) => {
    const trimmed = args.trim();
    // Strict RPC execution deadline strictly below Paseo's 30s RPC timeout so timed-out queued writes never commit!
    const rpcDeadlineMs = Date.now() + 20_000;
    const assertWithinRpcBudget = () => {
      if (Date.now() > rpcDeadlineMs) {
        throw new Error("Slash command timed out before execution.");
      }
    };

    const fetchLiveAgentContext = async () => {
      const consistent = await resolveConsistentLiveAgentSnapshot({
        agentId,
        paseo,
        projectResolver,
      });
      service.syncAgentModeFromMetadata(agentId, consistent.modeOverride, {
        touchDiskIndexes: false,
      });
      return {
        agentId,
        projectId: consistent.projectId,
        workspaceId: consistent.workspaceId,
        isSubagent: consistent.isSubagent,
        modeOverride: consistent.modeOverride,
      };
    };

    if (!trimmed || trimmed === "status") {
      let agentCtx;
      try {
        agentCtx = await fetchLiveAgentContext();
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : `Failed to verify agent "${agentId}" on host.`,
          appendedTimeline: false,
        };
      }
      const state = service.getState();
      const resolved = service.resolveAgentContext(agentCtx, state);
      if (!state.settings.enabled || resolved.mode === "off") {
        const offMsg = !state.settings.enabled
          ? "Shared memory is globally disabled."
          : "Memory mode: off (disabled for this session).";
        return { ok: true, message: offMsg, mode: "off" as const, appendedTimeline: false };
      }

      const scopedCount = service.store
        .getDetailsForScopes(resolved.scopes)
        .filter((d) => effectiveMemoryStatus(d) === "active").length;
      const message = `Memory mode: ${resolved.mode} · Visible active memories: ${scopedCount} · Scopes: ${resolved.scopes.map((s) => (s.id ? `${s.type}:${s.id}` : s.type)).join(", ")}`;
      // Pure read-only status query in ALL modes: never write durable timeline history!
      return { ok: true, message, mode: resolved.mode, appendedTimeline: false };
    }

    const appendNoticeIfAgentWritable = async (
      action: MemoryTimelineNotice["action"],
      summary: string,
    ): Promise<boolean> => {
      let check;
      try {
        check = await paseo.agents.ref(agentId).refresh();
      } catch {
        return false;
      }
      if (!check?.agent) return false;
      const persistedMode = check.agent.metadata
        ? parseAgentMemoryMode(check.agent.metadata)
        : undefined;
      const state = service.getState();
      const resolved = service.resolveAgentContext(
        { agentId, modeOverride: persistedMode },
        state,
      );
      if (!state.settings.enabled || resolved.mode !== "on") {
        return false;
      }
      await appendCommandTimelineNotice(paseo, agentId, {
        action,
        summary,
        titles: [],
      });
      return true;
    };

    const command = parseMemoryCommand(`/memory ${trimmed}`);
    if (!command) {
      const usageMsg = "Usage: /memory status | on | read-only | off | forget [topic|all]";
      const appended = await appendNoticeIfAgentWritable("mode", usageMsg);
      return {
        ok: false,
        message: usageMsg,
        appendedTimeline: appended,
      };
    }

    if (command.type === "set-mode") {
      const mode: MemoryMode = command.mode;
      try {
        await service.enqueueWrite(() =>
          service.store.runWithLockAsync(
            async () => {
              assertWithinRpcBudget();
              let consistent = await resolveConsistentLiveAgentSnapshot({
                agentId,
                paseo,
                projectResolver,
              });
              assertWithinRpcBudget();
              await paseo.agents.ref(agentId).setMetadata({
                [MEMORY_AGENT_ID_METADATA_KEY]: agentId,
                [MEMORY_MODE_METADATA_KEY]: mode,
              });
              const postMeta = await paseo.agents.ref(agentId).refresh().catch(() => null);
              if (
                postMeta?.agent &&
                (postMeta.agent.workspaceId ?? undefined) !== consistent.workspaceId
              ) {
                consistent = await resolveConsistentLiveAgentSnapshot({
                  agentId,
                  paseo,
                  projectResolver,
                });
              }
              await service.applyLiveAgentModeChangeAsync(
                {
                  agentId,
                  projectId: consistent.projectId,
                  workspaceId: consistent.workspaceId,
                  isSubagent: consistent.isSubagent,
                },
                mode,
              );
            },
            { skipInitialReload: true },
          ),
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : `Failed to update agent "${agentId}".`;
        const appended = await appendNoticeIfAgentWritable("mode", errMsg);
        return {
          ok: false,
          message: errMsg,
          appendedTimeline: appended,
        };
      }

      const storeSettings = service.store.getSettings();
      if (!storeSettings.enabled && mode !== "off") {
        const msg = `Session mode saved as ${mode}, but shared memory is currently globally disabled in settings (effective mode: off).`;
        await appendCommandTimelineNotice(paseo, agentId, {
          action: "mode",
          summary: msg,
          titles: [],
        });
        return { ok: true, message: msg, mode: "off" as const, appendedTimeline: true };
      }

      const label =
        mode === "on"
          ? storeSettings.autoExtract
            ? "enabled (read + auto-extract)"
            : "enabled (read + explicit save; auto-extract is off in settings)"
          : mode === "read-only"
            ? "read-only (read only, skip learning)"
            : "disabled";
      await appendCommandTimelineNotice(paseo, agentId, {
        action: "mode",
        summary: `Memory mode switched to ${label}`,
        titles: [],
      });
      return { ok: true, message: `Memory is now ${label}.`, mode, appendedTimeline: true };
    }

    // Pre-check `/memory forget` authorization & mode BEFORE acquiring `.store.lock` so rejected calls in `read-only` / `off` perform ZERO disk or timeline writes!
    try {
      assertWithinRpcBudget();
      const outerCtx = await fetchLiveAgentContext();
      assertWithinRpcBudget();
      const outerState = service.getState();
      const outerResolved = service.resolveAgentContext(outerCtx, outerState);
      if (outerCtx.isSubagent || !outerState.settings.enabled || outerResolved.mode !== "on") {
        const denyMsg = outerCtx.isSubagent
          ? "Subagents cannot forget shared memories."
          : !outerState.settings.enabled
            ? "Cannot forget memories while shared memory is globally disabled."
            : `Cannot forget memories while mode is "${outerResolved.mode}".`;
        let appended = false;
        if (outerState.settings.enabled && outerResolved.mode === "on") {
          await appendCommandTimelineNotice(paseo, agentId, {
            action: "forgot",
            summary: denyMsg,
            titles: [],
          });
          appended = true;
        }
        return { ok: false, message: denyMsg, mode: outerResolved.mode, appendedTimeline: appended };
      }
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : `Failed to verify agent "${agentId}" on host.`;
      const appended = await appendNoticeIfAgentWritable("forgot", errMsg);
      return {
        ok: false,
        message: errMsg,
        appendedTimeline: appended,
      };
    }

    let result;
    try {
      result = await service.enqueueWrite(async () => {
        assertWithinRpcBudget();
        const queuedCtx = await fetchLiveAgentContext();
        assertWithinRpcBudget();
        const queuedState = service.getState();
        const queuedResolved = service.resolveAgentContext(queuedCtx, queuedState);
        if (queuedCtx.isSubagent || !queuedState.settings.enabled || queuedResolved.mode !== "on") {
          return {
            handledCommand: true,
            commandError: true,
            commandReply: queuedCtx.isSubagent
              ? "Subagents cannot forget shared memories."
              : !queuedState.settings.enabled
                ? "Cannot forget memories while shared memory is globally disabled."
                : `Cannot forget memories while mode is "${queuedResolved.mode}".`,
            prompt: `/memory ${trimmed}`,
            indexPath: "",
            systemPrompt: "",
            context: queuedResolved,
          };
        }

        let preLockDenied: PrepareTurnResultLike | null = null;
        type PrepareTurnResultLike = ReturnType<MemoryService["prepareTurn"]>;
        const verifySlashForgetBeforeLock = async () => {
          assertWithinRpcBudget();
          const checkCtx = await fetchLiveAgentContext();
          assertWithinRpcBudget();
          const checkState = service.getState();
          const checkResolved = service.resolveAgentContext(checkCtx, checkState);
          if (checkCtx.isSubagent || !checkState.settings.enabled || checkResolved.mode !== "on") {
            preLockDenied = {
              handledCommand: true,
              commandError: true,
              commandReply: checkCtx.isSubagent
                ? "Subagents cannot forget shared memories."
                : !checkState.settings.enabled
                  ? "Cannot forget memories while shared memory is globally disabled."
                  : `Cannot forget memories while mode is "${checkResolved.mode}".`,
              prompt: `/memory ${trimmed}`,
              indexPath: "",
              systemPrompt: "",
              context: checkResolved,
            };
            throw new Error("__SLASH_PRELOCK_DENIED__");
          }
        };

        try {
          return await service.store.runWithLockAsync(
            async () => {
              assertWithinRpcBudget();
              const liveAgentCtx = await fetchLiveAgentContext();
              assertWithinRpcBudget();
              const preState = service.getState();
              const preResolved = service.resolveAgentContext(liveAgentCtx, preState);
              if (
                !liveAgentCtx.isSubagent &&
                preState.settings.enabled &&
                preResolved.mode === "on"
              ) {
                service.store.reloadForWriteUnderActiveLock();
              }
              return service.prepareTurn(liveAgentCtx, `/memory ${trimmed}`);
            },
            {
              skipInitialReload: true,
              preAcquireCheck: verifySlashForgetBeforeLock,
            },
          );
        } catch (err) {
          if (preLockDenied) {
            return preLockDenied;
          }
          throw err;
        }
      });
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : `Failed to verify agent "${agentId}" on host.`;
      const appended = await appendNoticeIfAgentWritable("forgot", errMsg);
      return {
        ok: false,
        message: errMsg,
        appendedTimeline: appended,
      };
    }
    const reply = result.commandReply ?? "Done.";
    if (result.commandError && result.context.mode !== "on") {
      return { ok: false, message: reply, mode: result.context.mode, appendedTimeline: false };
    }
    await appendCommandTimelineNotice(paseo, agentId, {
      action: "forgot",
      summary: reply,
      titles: [],
    });
    if (result.commandError) {
      return { ok: false, message: reply, mode: result.context.mode, appendedTimeline: true };
    }
    return { ok: true, message: reply, mode: result.context.mode, appendedTimeline: true };
  });

  server.handle(memoryChangesSubscription, (_input, { push, signal }) => {
    try {
      const current = service.getState();
      void push({
        revision: 0,
        updatedAt: new Date().toISOString(),
        activeCount: current.statusCounts.active,
      }).catch(() => undefined);
    } catch {
      // Ignore unreadable store on initial subscription handshake.
    }

    const unsubscribe = broadcaster.subscribe((payload) => {
      void push(payload).catch(() => undefined);
    });
    signal.addEventListener("abort", () => {
      unsubscribe();
    });
  });
}
