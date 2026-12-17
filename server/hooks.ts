import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { PARENT_AGENT_ID_LABEL, type PaseoApi } from "./paseo-types";
import {
  MEMORY_TIMELINE_KIND,
  MEMORY_TIMELINE_VERSION,
  type MemoryTimelineNotice,
} from "../shared/contracts";
import {
  MEMORY_AGENT_ID_METADATA_KEY,
  MEMORY_EXTRACTOR_AGENT_LABEL,
  type PersonalMemoryPluginSettings,
} from "../shared/settings";
import type { WorkspaceProjectResolver } from "./project-resolver";
import type { MemoryService } from "./service/memory-service";
import {
  createMemoryAgentTools,
  parseAgentMemoryMode,
  resolveAgentContextFromToolCall,
} from "./tools";

export function isSubagentOpenRequest(input: {
  background: boolean;
  labels: Readonly<Record<string, string>>;
}): boolean {
  return input.background || Boolean(input.labels[PARENT_AGENT_ID_LABEL]?.trim());
}

export function extractTurnExchangeFromTimeline(
  items: readonly AgentTimelineItem[],
): { prompt: string; answer: string } | null {
  let prompt = "";
  const assistantChunks: string[] = [];

  for (const item of items) {
    if (item.type === "user_message") {
      const text = item.text.trim();
      if (text) {
        prompt = text;
        assistantChunks.length = 0;
      }
    } else if (item.type === "assistant_message") {
      const text = item.text.trim();
      if (text) {
        assistantChunks.push(text);
      }
    }
  }

  if (!prompt) return null;
  return {
    prompt,
    answer: assistantChunks.join("\n\n").trim(),
  };
}

export interface RegisterMemoryHooksOptions {
  server: PluginServerContext;
  service: MemoryService;
  projectResolver: WorkspaceProjectResolver;
  onPaseoObserved?: (paseo: PaseoApi) => void;
  getSettings: () => PersonalMemoryPluginSettings;
}

export function registerMemoryHooks({
  server,
  service,
  projectResolver,
  onPaseoObserved,
  getSettings,
}: RegisterMemoryHooksOptions): () => void {
  const mainMemoryTools = createMemoryAgentTools(service, projectResolver, {
    forSubagent: false,
  });
  const subagentMemoryTools = createMemoryAgentTools(service, projectResolver, {
    forSubagent: true,
  });
  const turnStartRecords = new Map<string, { epoch: number; workspaceId: string | null }>();
  const completedOrRevokedTurnKeys = new Set<string>();
  const rememberHandledTurnKey = (turnKey: string | undefined) => {
    if (!turnKey) return;
    if (completedOrRevokedTurnKeys.size > 10_000) {
      const oldest = completedOrRevokedTurnKeys.keys().next().value;
      if (oldest !== undefined) completedOrRevokedTurnKeys.delete(oldest);
    }
    completedOrRevokedTurnKeys.add(turnKey);
  };
  const cleanups: Array<() => void> = [];

  const installLivePlacementResolver = (paseo: {
    agents?: {
      ref?: (id: string) => {
        refresh: () => Promise<{
          agent?: {
            metadata?: Readonly<Record<string, unknown>>;
            workspaceId?: string | null;
          };
        } | null>;
      };
    };
  }) => {
    if (paseo && typeof (paseo as PaseoApi).agents?.create === "function") {
      onPaseoObserved?.(paseo as PaseoApi);
    }
    if (!paseo?.agents?.ref) return;
    service.setLiveAgentPlacementResolver(async (agentId) => {
      const refreshed = await paseo.agents!.ref!(agentId).refresh();
      if (!refreshed?.agent) {
        throw new Error(`Agent "${agentId}" not found while verifying live mode.`);
      }
      return {
        mode: refreshed.agent.metadata
          ? parseAgentMemoryMode(refreshed.agent.metadata)
          : undefined,
        workspaceId: refreshed.agent.workspaceId ?? null,
      };
    });
  };

  cleanups.push(
    server.addHook("workspace.create.after", async ({ workspace }) => {
      await service.markWorkspaceActiveAsync(workspace.id);
      projectResolver.rememberFromHost(workspace.id, workspace.projectId);
    }),
  );

  cleanups.push(
    server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
      const modeOverride = parseAgentMemoryMode(agent.metadata);
      if (modeOverride === "off" || modeOverride === "read-only") {
        return;
      }
      try {
        if (!service.store.getSettings().enabled) return;
      } catch {
        return;
      }
      if (
        paseo?.agents?.ref &&
        agent.metadata[MEMORY_AGENT_ID_METADATA_KEY] !== agent.id
      ) {
        void paseo.agents
          .ref(agent.id)
          .setMetadata({ [MEMORY_AGENT_ID_METADATA_KEY]: agent.id })
          .catch(() => undefined);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }) => {
      service.removeTrackedAgent(agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }) => {
      service.removeTrackedAgent(agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, hookCtx) => {
      const { paseo, signal } = hookCtx;
      installLivePlacementResolver(paseo);

      if (request.purpose === "history") {
        return;
      }
      if (request.labels[MEMORY_EXTRACTOR_AGENT_LABEL] === "true") {
        // Internal background memory organizer agent: never attach memory tools or prompts to prevent recursion!
        return;
      }

      const isSubagent = isSubagentOpenRequest({
        background: request.background,
        labels: request.labels,
      });
      const toolsToAttach = isSubagent ? subagentMemoryTools : mainMemoryTools;

      // Fault-isolate the waiting `agent.open.before` hook so a corrupted file or missing key NEVER blocks opening an agent!
      try {
        const modeOverride = parseAgentMemoryMode(request.metadata);

        // Fast-path before touching disk or host metadata: if session mode is `off`, perform ZERO disk/metadata writes!
        if (modeOverride === "off") {
          service.syncAgentModeFromMetadata(request.agentId, "off", {
            touchDiskIndexes: false,
          });
          return {
            ...request,
            tools: [...request.tools, ...toolsToAttach],
          };
        }

        const storeSettings = service.store.getSettings();
        if (!storeSettings.enabled) {
          service.syncAgentModeFromMetadata(request.agentId, modeOverride, {
            touchDiskIndexes: false,
          });
          return {
            ...request,
            tools: [...request.tools, ...toolsToAttach],
          };
        }

        const projectId = await projectResolver.resolve({
          workspaceId: request.workspaceId,
          paseo,
        });
        if (signal?.aborted) {
          return {
            ...request,
            tools: [...request.tools, ...toolsToAttach],
          };
        }

        const state = service.getState();
        const previewCtx = service.resolveAgentContext(
          {
            agentId: request.agentId,
            projectId,
            workspaceId: request.workspaceId ?? undefined,
            isSubagent,
            modeOverride,
          },
          state,
        );
        // Activate workspace AND stamp agent ID ONLY when opening in writable `on` mode so `read-only` / `off` opens perform ZERO disk or host writes!
        if (previewCtx.mode === "on") {
          await service.markWorkspaceActiveAsync(request.workspaceId);
          if (
            paseo?.agents?.ref &&
            request.metadata[MEMORY_AGENT_ID_METADATA_KEY] !== request.agentId
          ) {
            void paseo.agents
              .ref(request.agentId)
              .setMetadata({ [MEMORY_AGENT_ID_METADATA_KEY]: request.agentId })
              .catch(() => undefined);
          }
        }

        const refreshed = await service.refreshAgentIndexAsync(
          {
            agentId: request.agentId,
            projectId,
            workspaceId: request.workspaceId ?? undefined,
            isSubagent,
            modeOverride,
          },
          state,
          { signal },
        );

        const existingPrompt = request.appendSystemPrompt ?? [];
        return {
          ...request,
          appendSystemPrompt:
            refreshed.context.mode === "off"
              ? existingPrompt
              : [...existingPrompt, refreshed.systemPrompt],
          tools: [...request.tools, ...toolsToAttach],
        };
      } catch (err) {
        console.error(
          `[personal-memory] Failed to prepare memory index during agent.open.before for "${request.agentId}":`,
          err,
        );
        return {
          ...request,
          tools: [...request.tools, ...toolsToAttach],
        };
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo, signal }) => {
      installLivePlacementResolver(paseo);

      // 1. Evaluate turn-start mode SYNCHRONOUSLY from the exact turn-start event payload BEFORE any `await`:
      //    - Prevents a turn that started in `off` or `read-only` mode from ever becoming eligible if toggled `on` during an await!
      //    - Ensures fast eligible turns record `turnStartRecords` synchronously before `agent.turn.after` can fire!
      const startEventMode = parseAgentMemoryMode(agent.metadata);
      service.syncAgentModeFromMetadata(agent.id, startEventMode, {
        touchDiskIndexes: false,
      });

      if (
        !turnId ||
        agent.parentAgentId !== null ||
        agent.background ||
        startEventMode === "off" ||
        startEventMode === "read-only"
      ) {
        return;
      }

      let startRecord: { epoch: number; workspaceId: string | null };
      const turnKey = `${agent.id}:${turnId}`;
      try {
        const state = service.getState();
        const resolved = service.resolveAgentContext(
          {
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? undefined,
            modeOverride: startEventMode,
          },
          state,
        );
        if (!state.settings.enabled || !state.settings.autoExtract || resolved.mode !== "on") {
          return;
        }
        startRecord = {
          epoch: service.getWorkspaceArchiveEpoch(agent.workspaceId),
          workspaceId: agent.workspaceId ?? null,
        };
      } catch {
        return;
      }

      if (turnStartRecords.size > 10_000) {
        const oldest = turnStartRecords.keys().next().value;
        if (oldest !== undefined) turnStartRecords.delete(oldest);
      }
      turnStartRecords.set(turnKey, startRecord);

      // 2. Also verify live host state so if the session had ALREADY switched off or changed workspace prior to hook delivery,
      //    revoke eligibility before persisting `activeTurnEpochs`!
      if (paseo?.agents?.ref) {
        try {
          const liveSnap = await paseo.agents.ref(agent.id).refresh();
          if (liveSnap?.agent) {
            const liveMode = liveSnap.agent.metadata
              ? parseAgentMemoryMode(liveSnap.agent.metadata)
              : undefined;
            const liveWs = liveSnap.agent.workspaceId ?? null;
            if (
              liveMode === "off" ||
              liveMode === "read-only" ||
              liveWs !== startRecord.workspaceId
            ) {
              turnStartRecords.delete(turnKey);
              service.syncAgentModeFromMetadata(agent.id, liveMode, {
                touchDiskIndexes: false,
              });
              return;
            }
          }
        } catch {
          // Keep synchronous turn-start record if live refresh is unavailable.
        }
      }

      if (signal?.aborted || !turnStartRecords.has(turnKey)) {
        return;
      }

      try {
        await service.enqueueWrite(async () => {
          if (signal?.aborted || !turnStartRecords.has(turnKey)) return;
          await service.store.recordActiveTurnEpochAsync(turnKey, startRecord, { signal });
        });
      } catch {
        // Non-fatal if store is unreadable.
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async (event, context) => {
      // Strictly require a recorded `turn.before` start record (in-memory OR persisted across plugin hot-reload):
      // blocks turns across workspace archives, turns reassigned to another workspace, AND turns that began while memory was `off`/`read-only`!
      const turnEpochKey = event.turnId ? `${event.agent.id}:${event.turnId}` : undefined;
      if (turnEpochKey && completedOrRevokedTurnKeys.has(turnEpochKey)) {
        return;
      }
      let startRecord = turnEpochKey ? turnStartRecords.get(turnEpochKey) : undefined;
      if (turnEpochKey) {
        turnStartRecords.delete(turnEpochKey);
        if (startRecord === undefined) {
          try {
            startRecord = service.store.getActiveTurnRecord(turnEpochKey);
          } catch {
            startRecord = undefined;
          }
        }
      }
      if (!startRecord) {
        return;
      }

      const eventWorkspaceId = event.agent.workspaceId ?? null;
      const currentArchiveEpoch = service.getWorkspaceArchiveEpoch(startRecord.workspaceId);
      if (
        eventWorkspaceId !== startRecord.workspaceId ||
        startRecord.epoch !== currentArchiveEpoch
      ) {
        rememberHandledTurnKey(turnEpochKey);
        return;
      }
      const expectedArchiveEpoch = startRecord.epoch;

      if (context.signal?.aborted) {
        return;
      }

      installLivePlacementResolver(context.paseo);

      const storeSettings = service.store.getSettings();
      if (!storeSettings.enabled || !storeSettings.autoExtract) {
        rememberHandledTurnKey(turnEpochKey);
        return;
      }

      if (event.agent.parentAgentId !== null || event.agent.background) {
        rememberHandledTurnKey(turnEpochKey);
        return;
      }

      if (event.outcome.kind !== "completed" || !event.turnId) {
        rememberHandledTurnKey(turnEpochKey);
        return;
      }

      const agentCtx = await resolveAgentContextFromToolCall(
        event.agent,
        context.paseo,
        projectResolver,
        { verifyLiveHostMetadata: true },
      );
      if (context.signal?.aborted) {
        return;
      }
      if ((agentCtx.workspaceId ?? null) !== startRecord.workspaceId) {
        rememberHandledTurnKey(turnEpochKey);
        return;
      }

      service.syncAgentModeFromMetadata(agentCtx.agentId, agentCtx.modeOverride, {
        touchDiskIndexes: false,
      });
      const resolved = service.resolveAgentContext(agentCtx);
      if (resolved.mode !== "on") {
        if (resolved.mode === "off") {
          await service.syncAgentModeFromMetadataAsync(agentCtx.agentId, "off", {
            signal: context.signal,
          });
        }
        // Do NOT rewrite `catalog.json` when finishing a turn in `read-only` or `off` mode!
        rememberHandledTurnKey(turnEpochKey);
        return;
      }

      const agentHandle = context.paseo.agents.ref(event.agent.id);
      const MAX_TIMELINE_PAGES = 100;
      const paginationDeadlineMs = Date.now() + 10_000;
      let page = await agentHandle.timeline.refetch({
        direction: "tail",
        limit: 100,
        wholeTurns: true,
      });
      if (context.signal?.aborted) {
        return;
      }
      let turnItems = page.entries
        .filter((entry) => entry.turnId === event.turnId)
        .map((entry) => entry.item);

      // Paginate backwards if subsequent activity pushed `event.turnId` past the tail page OR if the turn spans multiple pages!
      let pagesSearched = 1;
      while (
        page.hasOlder &&
        page.startCursor &&
        pagesSearched < MAX_TIMELINE_PAGES &&
        Date.now() < paginationDeadlineMs &&
        (turnItems.length === 0 || page.entries[0]?.turnId === event.turnId)
      ) {
        page = await agentHandle.timeline.refetch({
          direction: "before",
          cursor: page.startCursor,
          limit: 100,
          wholeTurns: true,
        });
        pagesSearched += 1;
        if (context.signal?.aborted) {
          return;
        }
        const olderTurnItems = page.entries
          .filter((entry) => entry.turnId === event.turnId)
          .map((entry) => entry.item);
        if (olderTurnItems.length > 0) {
          turnItems = [...olderTurnItems, ...turnItems];
        } else if (turnItems.length > 0) {
          break;
        }
      }

      const exchange = extractTurnExchangeFromTimeline(turnItems);
      if (!exchange) {
        const stoppedEarlyWithOlderEntries =
          turnItems.length === 0 && Boolean(page.hasOlder && page.startCursor);
        if (!stoppedEarlyWithOlderEntries) {
          rememberHandledTurnKey(turnEpochKey);
          if (turnEpochKey) {
            void service
              .enqueueWrite(() => service.store.consumeActiveTurnEpochAsync(turnEpochKey))
              .catch(() => undefined);
          }
        }
        return;
      }
      rememberHandledTurnKey(turnEpochKey);

      const result = await service.enqueueTurnExtraction({
        agent: agentCtx,
        prompt: exchange.prompt,
        answer: exchange.answer,
        turnId: event.turnId,
        turnEpochKey,
        expectedWorkspaceId: startRecord.workspaceId,
        signal: context.signal,
        expectedArchiveEpoch,
        runtimeContext: {
          paseo: context.paseo,
          sourceProvider: event.agent.provider,
          sourceCwd: event.agent.cwd,
        },
      });

      if (!context.signal?.aborted && result.stored > 0 && getSettings().showTimelineNotices) {
        const notice: MemoryTimelineNotice = {
          action: "extracted",
          summary: `Auto-saved ${result.stored} shared ${result.stored === 1 ? "memory" : "memories"}`,
          titles: [],
        };
        await agentHandle.timeline
          .append({
            type: "plugin",
            id: randomUUID(),
            kind: MEMORY_TIMELINE_KIND,
            version: MEMORY_TIMELINE_VERSION,
            data: notice,
          })
          .catch((error) => {
            console.error("[personal-memory] Failed to append timeline notice:", error);
          });
      }
    }),
  );

  cleanups.push(
    server.addHook("workspace.archive.after", async ({ workspace }, { paseo, signal }) => {
      // Advance in-memory archive epoch immediately (0ms, zero `Atomics.wait` event-loop stall!),
      // then durably persist epoch + snapshot pre-archive memory IDs BEFORE waiting on `writeQueue`!
      const archivedAtIso = new Date().toISOString();
      projectResolver.forget(workspace.id);
      const archiveSession = await service.beginWorkspaceArchiveAsync(workspace.id, signal);

      if (signal?.aborted) {
        return;
      }

      await service.enqueueWrite(() =>
        service.store.runWithLockAsync(
          async () => {
            if (signal?.aborted) {
              return;
            }
            // Idempotently ensure epoch >= archiveSession.epoch WITHOUT double-incrementing or re-archiving a reopened workspace!
            service.store.reloadForWriteUnderActiveLock();
            service.store.recordWorkspaceArchived(workspace.id, archiveSession.epoch, {
              shouldMarkArchived: archiveSession.shouldMarkArchived,
            });

            const settings = getSettings();
            const storeEnabled = service.store.getSettings().enabled;
            if (!storeEnabled) {
              // Global memory is disabled: keep the recorded archive epoch guard, but do NOT expire or mutate historical memories.
              return;
            }
            const shouldPromote = settings.promoteWorkspaceOnArchive;
            const rawProjectId = workspace.projectId?.trim() || undefined;

            let authoritativeProjectId: string | undefined;
            if (rawProjectId && shouldPromote) {
              const projStatus = await projectResolver.verifyHostProjectStatus(rawProjectId, paseo);
              if (signal?.aborted) {
                return;
              }
              if (projStatus === "error") {
                // Fail closed without expiring promotable high-value workspace memories on transient host IPC error!
                throw new Error(
                  `Failed to verify Paseo project "${rawProjectId}" during workspace archive; preserving workspace memories.`,
                );
              }
              if (projStatus === "active") {
                authoritativeProjectId = rawProjectId;
              }
            }

            service.store.reloadForWriteUnderActiveLock();
            service.archiveWorkspaceMemories(workspace.id, authoritativeProjectId, shouldPromote, {
              alreadyIncrementedEpoch: true,
              archivedAtIso,
              preArchiveMemoryIds: archiveSession.preArchiveMemoryIds,
            });
          },
          { signal, skipInitialReload: true },
        ),
      );
    }),
  );

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
