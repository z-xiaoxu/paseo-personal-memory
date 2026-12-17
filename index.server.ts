import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "./server/paseo-types";
import {
  DEFAULT_HOST_SYNC_SETTINGS,
  personalMemorySettings,
  PersonalMemorySettingsSchema,
  type PersonalMemoryPluginSettings,
} from "./shared/settings";
import { MemoryStore } from "./server/core/store";
import { registerMemoryHooks } from "./server/hooks";
import { WorkspaceProjectResolver } from "./server/project-resolver";
import { createChangeBroadcaster, registerMemoryRpcs } from "./server/rpc";
import { MemoryService } from "./server/service/memory-service";
import { MemoryScheduleRunner } from "./server/service/scheduler";
import { HostSyncService } from "./server/service/sync-service";

function resolveMemoryHomeDir(): string {
  return process.env.PMEM_HOME?.trim() || path.join(os.homedir(), ".personal-memory");
}

export default function contribute(server: PluginServerContext) {
  const broadcaster = createChangeBroadcaster();
  const projectResolver = new WorkspaceProjectResolver();
  const memoryHomeDir = resolveMemoryHomeDir();
  const store = new MemoryStore({ homeDir: memoryHomeDir });
  const service = new MemoryService({
    store,
    onChanged: (state) => {
      broadcaster.notify(state.statusCounts.active);
    },
  });

  let latestPaseo: PaseoApi | undefined;
  const observePaseo = (paseo?: PaseoApi) => {
    if (paseo) {
      latestPaseo = paseo;
    }
  };

  let activeSettings: PersonalMemoryPluginSettings = PersonalMemorySettingsSchema.parse({
    schedules: [],
  });
  const hostSync = new HostSyncService({
    service,
    homeDir: memoryHomeDir,
    getPaseo: () => latestPaseo,
  });

  const scheduler = new MemoryScheduleRunner({
    service,
    getPaseo: () => latestPaseo,
    skipScopes: (paseo) => hostSync.sharedScopesToSkip(paseo),
  });

  const settingsHandle = server.registerSettings(personalMemorySettings);

  const syncSettingsState = (state: Awaited<ReturnType<typeof settingsHandle.read>>) => {
    if (state.status !== "ready") {
      console.error(`[personal-memory] Invalid plugin settings: ${state.error}`);
      // Do NOT start background schedule timers when persisted settings fail validation!
      scheduler.syncSchedules([]);
      hostSync.applySettings({ ...DEFAULT_HOST_SYNC_SETTINGS });
      return;
    }
    activeSettings = state.values;
    scheduler.syncSchedules(activeSettings.schedules);
    hostSync.applySettings(activeSettings.hostSync);
  };

  void settingsHandle
    .read()
    .then(syncSettingsState)
    .catch((error) => {
      console.error("[personal-memory] Failed to load plugin settings:", error);
      scheduler.syncSchedules([]);
      hostSync.applySettings({ ...DEFAULT_HOST_SYNC_SETTINGS });
    });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    syncSettingsState(state);
  });

  registerMemoryRpcs({
    server,
    service,
    projectResolver,
    broadcaster,
    scheduler,
    hostSync,
    onPaseoObserved: observePaseo,
    getSettings: () => activeSettings,
  });

  const cleanupHooks = registerMemoryHooks({
    server,
    service,
    projectResolver,
    onPaseoObserved: observePaseo,
    getSettings: () => activeSettings,
  });

  return () => {
    scheduler.stop();
    void hostSync.stop();
    cleanupHooks();
    unsubscribeSettings();
  };
}
