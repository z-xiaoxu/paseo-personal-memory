import { createHash } from "node:crypto";
import os from "node:os";
import type { PaseoApi } from "../paseo-types";
import type { MemoryScheduleStatusItem } from "../../shared/contracts";
import type { MemoryDetail, MemoryScope } from "../../shared/memory-types";
import type { MemoryScheduleTask } from "../../shared/settings";
import { effectiveMemoryStatus, memoryScopeKey, normalizeMemoryScope } from "../core/model";
import { describeMemoryScope, resolveScopePolicies } from "../core/policy";
import { isDetailShareableAcrossHosts } from "../core/sync-merge";
import type { ExpectedCompactionSourceVersion } from "../core/store";
import {
  resolvePaseoProviderSlashModel,
  runAgentScopeCompactionPrompt,
  selectCompactionBatch,
} from "./extractor";
import type { MemoryService } from "./memory-service";

// Strictly below Node's signed 32-bit timer cap (2,147,483,647 ms ~= 596.5h) so 720h schedules never overflow to 1ms!
const MAX_SAFE_TIMER_SLICE_MS = 6 * 3_600_000;
const STARTUP_OVERDUE_GRACE_MS = 15_000;
const PASEO_UNREADY_RETRY_MS = 30_000;

export class MemoryScheduleRunner {
  private readonly service: MemoryService;
  private getPaseo: () => PaseoApi | undefined;
  private schedules: MemoryScheduleTask[] = [];
  private readonly activeScheduleIntervals = new Map<string, number>();
  private readonly nextDueAtMs = new Map<string, number>();
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly statuses = new Map<string, MemoryScheduleStatusItem>();
  private readonly inFlightRuns = new Map<
    string,
    { controller: AbortController; trigger: "timer" | "manual" }
  >();
  private readonly scopeBatchCursors = new Map<string, number>();
  private stopped = false;
  private readonly skipScopes?: (paseo?: PaseoApi) => Promise<ReadonlySet<string>>;

  constructor(options: {
    service: MemoryService;
    getPaseo: () => PaseoApi | undefined;
    skipScopes?: (paseo?: PaseoApi) => Promise<ReadonlySet<string>>;
  }) {
    this.skipScopes = options.skipScopes;
    this.service = options.service;
    this.getPaseo = options.getPaseo;
  }

  setPaseoGetter(getter: () => PaseoApi | undefined): void {
    this.getPaseo = getter;
  }

  syncSchedules(nextSchedules: readonly MemoryScheduleTask[]): void {
    if (this.stopped) return;

    const deduped: MemoryScheduleTask[] = [];
    const seenIds = new Set<string>();
    for (const item of nextSchedules) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      deduped.push({ ...item });
    }
    this.schedules = deduped;

    const nextById = new Map(deduped.map((s) => [s.id, s]));
    for (const [runningId, inFlight] of Array.from(this.inFlightRuns.entries())) {
      const updated = nextById.get(runningId);
      if (!updated || (!updated.enabled && inFlight.trigger === "timer")) {
        inFlight.controller.abort();
        this.inFlightRuns.delete(runningId);
        if (updated) {
          const prev = this.statuses.get(runningId);
          if (prev?.running) {
            this.statuses.set(runningId, {
              ...prev,
              running: false,
              lastSummary: "Schedule paused and active run aborted.",
              lastError: null,
            });
          }
        }
      }
    }

    for (const existingId of Array.from(this.statuses.keys())) {
      if (!nextById.has(existingId)) {
        this.statuses.delete(existingId);
      }
    }
    for (const existingId of Array.from(this.nextDueAtMs.keys())) {
      const updated = nextById.get(existingId);
      if (!updated || !updated.enabled) {
        this.nextDueAtMs.delete(existingId);
        this.activeScheduleIntervals.delete(existingId);
      }
    }

    let persistedLastRuns: Record<string, string> = {};
    let fallbackConsolidatedMs = 0;
    try {
      persistedLastRuns = this.service.store.getScheduleLastRunAt();
      const lastConsolidatedAt = this.service.getState().lastConsolidatedAt;
      if (lastConsolidatedAt) {
        const parsed = new Date(lastConsolidatedAt).getTime();
        if (Number.isFinite(parsed)) fallbackConsolidatedMs = parsed;
      }
    } catch {
      // Ignore unreadable store during initial sync.
    }

    const now = Date.now();
    for (const sched of this.schedules) {
      const prevStatus = this.statuses.get(sched.id);
      const persistedRunIso = persistedLastRuns[sched.id] ?? prevStatus?.lastRunAt ?? null;
      if (!prevStatus) {
        this.statuses.set(sched.id, {
          id: sched.id,
          running: false,
          lastRunAt: persistedRunIso,
          lastSummary: null,
          lastError: null,
        });
      } else if (!prevStatus.lastRunAt && persistedRunIso) {
        this.statuses.set(sched.id, { ...prevStatus, lastRunAt: persistedRunIso });
      }

      if (!sched.enabled) continue;

      const intervalMs = Math.max(1, sched.intervalHours) * 3_600_000;
      const prevIntervalMs = this.activeScheduleIntervals.get(sched.id);
      const existingDue = this.nextDueAtMs.get(sched.id);

      // Preserve existing countdown if only name/provider/model changed without altering `intervalHours`!
      if (existingDue !== undefined && prevIntervalMs === intervalMs) {
        continue;
      }

      this.activeScheduleIntervals.set(sched.id, intervalMs);
      const lastRunMs = persistedRunIso
        ? new Date(persistedRunIso).getTime()
        : sched.kind === "lru-gc"
          ? fallbackConsolidatedMs
          : 0;

      if (Number.isFinite(lastRunMs) && lastRunMs > 0) {
        const computedDue = lastRunMs + intervalMs;
        this.nextDueAtMs.set(
          sched.id,
          computedDue <= now ? now + STARTUP_OVERDUE_GRACE_MS : computedDue,
        );
      } else {
        this.nextDueAtMs.set(sched.id, now + intervalMs);
      }
    }

    this.rearmWakeTimer();
  }

  private rearmWakeTimer(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (this.stopped || this.nextDueAtMs.size === 0) return;

    const now = Date.now();
    let earliestDue = Infinity;
    for (const dueMs of this.nextDueAtMs.values()) {
      if (dueMs < earliestDue) earliestDue = dueMs;
    }
    if (!Number.isFinite(earliestDue)) return;

    const delayMs = Math.min(MAX_SAFE_TIMER_SLICE_MS, Math.max(250, earliestDue - now));
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.onWakeTick();
    }, delayMs);
    this.wakeTimer.unref?.();
  }

  private onWakeTick(): void {
    if (this.stopped) return;
    const now = Date.now();
    const dueIds: string[] = [];

    for (const sched of this.schedules) {
      if (!sched.enabled) continue;
      const dueMs = this.nextDueAtMs.get(sched.id);
      if (dueMs !== undefined && dueMs <= now) {
        const intervalMs = Math.max(1, sched.intervalHours) * 3_600_000;
        this.nextDueAtMs.set(sched.id, now + intervalMs);
        dueIds.push(sched.id);
      }
    }

    // Rearm wake clock immediately and dispatch due schedules independently so a slow LLM run never blocks local `lru-gc`!
    this.rearmWakeTimer();

    for (const id of dueIds) {
      if (this.stopped) break;
      void this.executeSchedule(id, undefined, "timer").catch((err) => {
        console.error(`[personal-memory] Scheduled job "${id}" failed:`, err);
      });
    }
  }

  getStatuses(): MemoryScheduleStatusItem[] {
    return this.schedules.map(
      (sched) =>
        this.statuses.get(sched.id) ?? {
          id: sched.id,
          running: false,
          lastRunAt: null,
          lastSummary: null,
          lastError: null,
        },
    );
  }

  private isDetailEligibleForAutoCompaction(detail: MemoryDetail): boolean {
    if (effectiveMemoryStatus(detail) !== "active") return false;
    if (detail.validUntil) return false;
    // Neither `"exclude"` nor `"manual-only"` permits sending sensitive personal memories to background compaction!
    return isDetailShareableAcrossHosts(detail);
  }

  async executeSchedule(
    scheduleId: string,
    overridePaseo?: PaseoApi,
    trigger: "timer" | "manual" = "manual",
  ): Promise<{ ok: boolean; summary: string; status: MemoryScheduleStatusItem | null }> {
    if (this.stopped) {
      return {
        ok: false,
        summary: "Maintenance scheduler is stopped.",
        status: null,
      };
    }

    const sched = this.schedules.find((s) => s.id === scheduleId);
    if (!sched) {
      return {
        ok: false,
        summary: `Schedule "${scheduleId}" not found (save settings first).`,
        status: null,
      };
    }

    // Re-verify `enabled` at actual launch time for timer triggers so pausing a queued schedule prevents execution!
    if (trigger === "timer" && !sched.enabled) {
      return {
        ok: false,
        summary: `Schedule "${sched.name}" is paused.`,
        status: this.statuses.get(sched.id) ?? null,
      };
    }

    const currentStatus = this.statuses.get(sched.id);
    if (currentStatus?.running || this.inFlightRuns.has(sched.id)) {
      return {
        ok: false,
        summary: `Schedule "${sched.name}" is already running.`,
        status: currentStatus ?? null,
      };
    }

    const initialState = this.service.getState();
    if (!initialState.settings.enabled) {
      const skippedSummary = "Shared memory is globally disabled; skipped maintenance (zero disk writes).";
      const skippedStatus: MemoryScheduleStatusItem = {
        id: sched.id,
        running: false,
        lastRunAt: currentStatus?.lastRunAt ?? null,
        lastSummary: skippedSummary,
        lastError: null,
      };
      if (this.schedules.some((s) => s.id === sched.id)) {
        this.statuses.set(sched.id, skippedStatus);
      }
      return { ok: true, summary: skippedSummary, status: skippedStatus };
    }

    const controller = new AbortController();
    this.inFlightRuns.set(sched.id, { controller, trigger });
    this.statuses.set(sched.id, {
      id: sched.id,
      running: true,
      lastRunAt: currentStatus?.lastRunAt ?? null,
      lastSummary: currentStatus?.lastSummary ?? null,
      lastError: null,
    });

    try {
      let mergedGroups = 0;
      let supersededCount = 0;
      let usedModelLabel = "";
      let skippedLongCountTotal = 0;

      if (sched.kind === "agent-compact") {
        const paseo = overridePaseo ?? this.getPaseo();

        // Discover candidate distinct scopes enabled by `scopePolicies` without snapshotting stale memory bodies upfront
        const skipped = await this.skipScopes?.(paseo);
        const rawScopeMap = new Map<string, MemoryScope>();
        for (const d of initialState.details) {
          if (!this.isDetailEligibleForAutoCompaction(d)) continue;
          const normScope = normalizeMemoryScope(d.scope);
          if (skipped?.has(memoryScopeKey(normScope))) continue;
          if (normScope.type === "workspace" && this.service.isWorkspaceArchived(normScope.id)) {
            continue;
          }
          rawScopeMap.set(memoryScopeKey(normScope), normScope);
        }

        const enabledScopes = resolveScopePolicies({
          availableScopes: Array.from(rawScopeMap.values()),
          policies: initialState.scopePolicies,
        }).scopes;

        // Check whether at least one enabled scope currently has >= 4 compactable items
        const hasAnyEligibleScope = enabledScopes.some((sc) => {
          const scKey = memoryScopeKey(sc);
          const count = initialState.details.filter(
            (d) =>
              memoryScopeKey(d.scope) === scKey &&
              this.isDetailEligibleForAutoCompaction(d) &&
              d.content.length <= 1_600,
          ).length;
          return count >= 4;
        });

        if (hasAnyEligibleScope) {
          if (!paseo) {
            if (trigger === "timer") {
              // Host Paseo handle not observed yet after cold boot: retry shortly instead of waiting a full 24h cycle!
              this.nextDueAtMs.set(sched.id, Date.now() + PASEO_UNREADY_RETRY_MS);
              this.rearmWakeTimer();
            }
            throw new Error("Paseo host API is unavailable; cannot launch background compaction agent.");
          }

          const latestSchedForModel =
            this.schedules.find((s) => s.id === sched.id) ?? sched;
          const providerSlashModel = await resolvePaseoProviderSlashModel({
            paseo,
            provider: latestSchedForModel.provider,
            model: latestSchedForModel.model,
          });
          usedModelLabel = providerSlashModel;

          for (const candidateScope of enabledScopes) {
            if (controller.signal.aborted || this.stopped) {
              throw new Error("Schedule canceled.");
            }

            // Re-read LIVE state, global enablement, scopePolicies, workspace archive epoch, and active items RIGHT BEFORE calling the model!
            const liveState = this.service.getState();
            if (!liveState.settings.enabled) {
              break;
            }
            const stillEnabledScope =
              resolveScopePolicies({
                availableScopes: [candidateScope],
                policies: liveState.scopePolicies,
              }).scopes.length > 0;
            if (!stillEnabledScope) {
              continue;
            }
            if (
              candidateScope.type === "workspace" &&
              this.service.isWorkspaceArchived(candidateScope.id)
            ) {
              continue;
            }

            const liveWsEpoch =
              candidateScope.type === "workspace"
                ? this.service.getWorkspaceArchiveEpoch(candidateScope.id)
                : undefined;
            const scopeKey = memoryScopeKey(candidateScope);
            const freshScopeItems = liveState.details.filter(
              (d) =>
                memoryScopeKey(d.scope) === scopeKey &&
                this.isDetailEligibleForAutoCompaction(d),
            );

            const cursor = this.scopeBatchCursors.get(scopeKey) ?? 0;
            const selected = selectCompactionBatch(freshScopeItems, cursor);
            skippedLongCountTotal += selected.skippedLongCount;
            this.scopeBatchCursors.set(scopeKey, selected.nextOffset);

            if (selected.batch.length < 4) {
              continue;
            }

            const expectedVersions = new Map<string, ExpectedCompactionSourceVersion>();
            for (const item of selected.batch) {
              expectedVersions.set(item.id, {
                updatedAt: item.updatedAt,
                contentDigest: createHash("sha256")
                  .update(item.content, "utf8")
                  .digest("hex"),
              });
            }

            const merges = await runAgentScopeCompactionPrompt({
              paseo,
              providerSlashModel,
              cwd: os.homedir(),
              scopeLabel: describeMemoryScope(candidateScope),
              memories: selected.batch,
              signal: controller.signal,
            });
            if (controller.signal.aborted || this.stopped) {
              throw new Error("Schedule canceled.");
            }
            if (merges.some((m) => !isDetailShareableAcrossHosts({ ...m, sensitive: false }))) {
              throw new Error(
                "Compaction output contains restricted data. Sources left unchanged.",
              );
            }
            if (merges.length > 0) {
              const applied = await this.service.enqueueWrite(() =>
                this.service.applyScheduledCompaction(candidateScope, merges, {
                  expectedVersions,
                  expectedWorkspaceEpoch: liveWsEpoch,
                  signal: controller.signal,
                }),
              );
              mergedGroups += applied.mergedGroups;
              supersededCount += applied.supersededCount;
            }
          }
        }
      }

      if (controller.signal.aborted || this.stopped) {
        throw new Error("Schedule canceled.");
      }

      const consolidated = await this.service.enqueueWrite(() =>
        this.service.consolidateAsync(Date.now(), { signal: controller.signal }),
      );

      if (controller.signal.aborted || this.stopped) {
        throw new Error("Schedule canceled.");
      }

      const runFinishedIso = new Date().toISOString();
      if (this.service.getState().settings.enabled) {
        await this.service.enqueueWrite(() =>
          this.service.store.recordScheduleRunAsync(sched.id, runFinishedIso, {
            signal: controller.signal,
          }),
        );
      }

      if (controller.signal.aborted || this.stopped) {
        throw new Error("Schedule canceled.");
      }

      // Use the LATEST configured `intervalHours` in case the user edited the schedule while it was running!
      const latestSched = this.schedules.find((s) => s.id === sched.id);
      if (latestSched?.enabled) {
        const latestIntervalMs = Math.max(1, latestSched.intervalHours) * 3_600_000;
        this.activeScheduleIntervals.set(latestSched.id, latestIntervalMs);
        this.nextDueAtMs.set(latestSched.id, Date.now() + latestIntervalMs);
        this.rearmWakeTimer();
      }

      const parts: string[] = [];
      if (sched.kind === "agent-compact") {
        const longNote =
          skippedLongCountTotal > 0 ? ` (skipped ${skippedLongCountTotal} oversized)` : "";
        parts.push(
          mergedGroups > 0
            ? `Agent (${usedModelLabel}) merged ${supersededCount} into ${mergedGroups}${longNote}`
            : usedModelLabel
              ? `Agent (${usedModelLabel}) found no duplicates in current batch${longNote}`
              : `Fewer than 4 compactable memories per scope (skipped LLM call)${longNote}`,
        );
      }
      parts.push(
        `Expired ${consolidated.expiredCount} · LRU-evicted ${consolidated.evictedCount} · Purged ${consolidated.purgedCount} · Pruned ${consolidated.prunedIndexesCount} indexes`,
      );

      const summary = parts.join("; ");
      const doneStatus: MemoryScheduleStatusItem = {
        id: sched.id,
        running: false,
        lastRunAt: runFinishedIso,
        lastSummary: summary,
        lastError: null,
      };
      if (!this.stopped && this.schedules.some((s) => s.id === sched.id)) {
        this.statuses.set(sched.id, doneStatus);
      }
      return { ok: true, summary, status: doneStatus };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errStatus: MemoryScheduleStatusItem = {
        id: sched.id,
        running: false,
        lastRunAt: new Date().toISOString(),
        lastSummary: null,
        lastError: controller.signal.aborted ? null : message,
      };
      const hasNewerRun =
        this.inFlightRuns.has(sched.id) &&
        this.inFlightRuns.get(sched.id)?.controller !== controller;
      if (!this.stopped && !hasNewerRun && this.schedules.some((s) => s.id === sched.id)) {
        const cur = this.statuses.get(sched.id);
        this.statuses.set(
          sched.id,
          controller.signal.aborted
            ? {
                id: sched.id,
                running: false,
                lastRunAt: cur?.lastRunAt ?? null,
                lastSummary: cur?.lastSummary ?? "Schedule canceled.",
                lastError: null,
              }
            : errStatus,
        );
      }
      return { ok: false, summary: message, status: errStatus };
    } finally {
      if (this.inFlightRuns.get(sched.id)?.controller === controller) {
        this.inFlightRuns.delete(sched.id);
      }
    }
  }

  async triggerScheduleFromRpc(
    scheduleId: string,
    overridePaseo?: PaseoApi,
  ): Promise<{ ok: boolean; summary: string; status: MemoryScheduleStatusItem | null }> {
    const sched = this.schedules.find((s) => s.id === scheduleId);
    if (!sched || sched.kind !== "agent-compact") {
      return this.executeSchedule(scheduleId, overridePaseo, "manual");
    }

    const runPromise = this.executeSchedule(scheduleId, overridePaseo, "manual");
    let settled = false;
    runPromise
      .then(() => {
        settled = true;
      })
      .catch(() => {
        settled = true;
      });

    const QUICK_SETTLE_MS = 350;
    const quickResult = await Promise.race([
      runPromise.then((res) => ({ kind: "done" as const, res })),
      new Promise<{ kind: "running" }>((resolve) => {
        setTimeout(() => resolve({ kind: "running" }), QUICK_SETTLE_MS);
      }),
    ]);

    if (quickResult.kind === "done") {
      return quickResult.res;
    }

    const liveStatus = this.statuses.get(scheduleId) ?? null;
    if (settled && liveStatus && !liveStatus.running) {
      return {
        ok: !liveStatus.lastError,
        summary: liveStatus.lastError ?? liveStatus.lastSummary ?? "Completed.",
        status: liveStatus,
      };
    }

    return {
      ok: true,
      summary: "Background compaction started; progress will refresh automatically.",
      status: liveStatus,
    };
  }

  stop(): void {
    this.stopped = true;
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.nextDueAtMs.clear();
    this.activeScheduleIntervals.clear();
    for (const inFlight of this.inFlightRuns.values()) {
      inFlight.controller.abort();
    }
    this.inFlightRuns.clear();
  }
}
