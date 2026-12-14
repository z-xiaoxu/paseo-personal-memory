import {
  type PluginTimelineItemProps,
  useComposer,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, Select, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { setComposerModeRpc, type MemoryTimelineNotice } from "../shared/contracts";
import type { MemoryMode } from "../shared/memory-types";
import {
  MEMORY_AGENT_ID_METADATA_KEY,
  MEMORY_LOOKUP_METADATA_PREFIX,
  MEMORY_MODE_METADATA_KEY,
} from "../shared/settings";
import { memoryTranslations } from "./i18n";

const slashToastListeners = new Set<(event: { id: number; message: string }) => void>();
let slashToastSeq = 0;
let lastHandledToastId = 0;

export function emitSlashCommandFeedback(message: string): void {
  slashToastSeq += 1;
  const event = { id: slashToastSeq, message };
  for (const listener of slashToastListeners) {
    listener(event);
  }
}

function createLookupNonce(): string {
  return `pmem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function MemoryComposerControl() {
  const composer = useComposer();
  const setComposerMode = useRpc(setComposerModeRpc);
  const toast = useToast();
  const { t } = useTranslation(memoryTranslations);
  const pendingChainRef = useRef(Promise.resolve());
  const raw = composer.agent.metadata[MEMORY_MODE_METADATA_KEY];
  const currentMode: MemoryMode =
    raw === "read-only" || raw === "off" || raw === "on" ? raw : "on";

  const modeOptions = useMemo(
    (): readonly { value: MemoryMode; label: string; description: string }[] => [
      {
        value: "on",
        label: t("composer.modeOnLabel"),
        description: t("composer.modeOnDesc"),
      },
      {
        value: "read-only",
        label: t("composer.modeReadOnlyLabel"),
        description: t("composer.modeReadOnlyDesc"),
      },
      {
        value: "off",
        label: t("composer.modeOffLabel"),
        description: t("composer.modeOffDesc"),
      },
    ],
    [t],
  );

  useEffect(() => {
    const onFeedback = (ev: { id: number; message: string }) => {
      if (ev.id <= lastHandledToastId) return;
      lastHandledToastId = ev.id;
      toast.show(ev.message, { variant: "success" });
    };
    slashToastListeners.add(onFeedback);
    return () => {
      slashToastListeners.delete(onFeedback);
    };
  }, [toast]);

  const enqueueModeChange = (value: MemoryMode) => {
    const run = async () => {
      if (composer.context !== "agent") {
        await composer.setMetadata({
          [MEMORY_MODE_METADATA_KEY]: value === "on" ? null : value,
        });
        return;
      }

      // Running agent: route through server RPC so `setMetadata` + `setSessionMode` execute atomically inside `.store.lock`!
      try {
        const rawAgentId = composer.agent.metadata[MEMORY_AGENT_ID_METADATA_KEY];
        const knownAgentId = typeof rawAgentId === "string" ? rawAgentId.trim() : "";
        if (knownAgentId) {
          await setComposerMode({ agentId: knownAgentId, mode: value });
          return;
        }

        // Per-nonce metadata key (`personal-memory.lookup.[nonce]`) so rapid sequential toggles never overwrite an in-flight nonce!
        const lookupNonce = createLookupNonce();
        await composer.setMetadata({
          [`${MEMORY_LOOKUP_METADATA_PREFIX}${lookupNonce}`]: true,
        });
        await setComposerMode({ lookupNonce, mode: value });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("composer.modeSwitchFailed"));
      }
    };

    const next = pendingChainRef.current.then(run, run);
    pendingChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
  };

  return (
    <Select
      title={t("composer.modeTitle")}
      icon="Brain"
      value={currentMode}
      options={modeOptions}
      onValueChange={({ value }) => {
        enqueueModeChange(value);
      }}
    />
  );
}

export function MemoryTimelineNoticeRenderer({
  theme,
  item,
}: PluginTimelineItemProps<MemoryTimelineNotice>) {
  const data = item.data;
  return (
    <View
      style={{
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="Brain" size={14} color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {data.summary}
        </Text>
      </View>
      {data.titles.length > 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {data.titles.join(" · ")}
        </Text>
      ) : null}
    </View>
  );
}
