import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  personalMemorySettings,
  PersonalMemorySettingsSchema,
  type PersonalMemoryPluginSettings,
} from "./shared/settings";
import { isLocalLoopbackUrl } from "./server/core/safety";
import { MemoryStore } from "./server/core/store";
import { registerMemoryHooks } from "./server/hooks";
import { WorkspaceProjectResolver } from "./server/project-resolver";
import { createChangeBroadcaster, registerMemoryRpcs } from "./server/rpc";
import {
  HeuristicMemoryExtractor,
  OpenAICompatibleExtractor,
} from "./server/service/extractor";
import { MemoryService } from "./server/service/memory-service";

function resolveMemoryHomeDir(): string {
  return process.env.PMEM_HOME?.trim() || path.join(os.homedir(), ".personal-memory");
}

function applyExtractorFromPluginSettings(
  service: MemoryService,
  settings: PersonalMemoryPluginSettings,
): void {
  if (
    settings.extractorMode === "openai-compatible" &&
    settings.extractorBaseUrl.trim() &&
    settings.extractorModel.trim() &&
    isLocalLoopbackUrl(settings.extractorBaseUrl)
  ) {
    service.setExtractor(
      new OpenAICompatibleExtractor({
        baseUrl: settings.extractorBaseUrl.trim(),
        apiKey: settings.extractorApiKey.trim(),
        model: settings.extractorModel.trim(),
      }),
    );
  } else {
    service.setExtractor(new HeuristicMemoryExtractor());
  }
}

export default function contribute(server: PluginServerContext) {
  const broadcaster = createChangeBroadcaster();
  const projectResolver = new WorkspaceProjectResolver();
  const store = new MemoryStore({ homeDir: resolveMemoryHomeDir() });
  const service = new MemoryService({
    store,
    onChanged: (state) => {
      broadcaster.notify(state.statusCounts.active);
    },
  });

  let activeSettings: PersonalMemoryPluginSettings = PersonalMemorySettingsSchema.parse({});
  const settingsHandle = server.registerSettings(personalMemorySettings);

  const syncSettingsState = (state: Awaited<ReturnType<typeof settingsHandle.read>>) => {
    if (state.status !== "ready") {
      console.error(`[personal-memory] Invalid plugin settings: ${state.error}`);
      service.setExtractor(new HeuristicMemoryExtractor());
      return;
    }
    activeSettings = state.values;
    applyExtractorFromPluginSettings(service, activeSettings);
  };

  void settingsHandle
    .read()
    .then(syncSettingsState)
    .catch((error) => {
      console.error("[personal-memory] Failed to load plugin settings:", error);
    });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    syncSettingsState(state);
  });

  registerMemoryRpcs({
    server,
    service,
    projectResolver,
    broadcaster,
    getSettings: () => activeSettings,
  });

  const cleanupHooks = registerMemoryHooks({
    server,
    service,
    projectResolver,
    getSettings: () => activeSettings,
  });

  return () => {
    cleanupHooks();
    unsubscribeSettings();
  };
}
