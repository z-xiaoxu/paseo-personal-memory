import {
  type PluginSurfaceProps,
  usePaseo,
  useRpc,
  useSettings,
  useSubscription,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  formatHostSyncPairingInvite,
  generateHostSyncKeyRpc,
  getHostSyncStatusRpc,
  getScheduleStatusesRpc,
  getStateRpc,
  memoryChangesSubscription,
  parseHostSyncImportInput,
  runHostSyncNowRpc,
  runScheduleNowRpc,
  setHostSyncKeyRpc,
  updateStoreSettingsRpc,
  type MemoryScheduleStatusItem,
} from "../shared/contracts";
import {
  personalMemorySettings,
  type HostSyncSettings,
  type MemoryScheduleKind,
  type MemoryScheduleTask,
  type PersonalMemoryPluginSettings,
} from "../shared/settings";
import { ActionButton, Badge } from "./components";
import { memoryTranslations } from "./i18n";
import { copyTextToClipboard } from "./web";

interface HostProviderOption {
  id: string;
  statusKind: "ready" | "disabled" | "unavailable" | "other";
  rawStatus: string;
  ready: boolean;
}

interface HostModelOption {
  id: string;
  label: string;
  isDefault: boolean;
}

type StringKey = string;
type HostModelMap = Record<StringKey, readonly HostModelOption[]>;
type NameDraftMap = Record<StringKey, StringKey>;
type ScheduleStatusMap = Record<StringKey, MemoryScheduleStatusItem>;

type RevisionListener = (nextRevision: string) => void;

export function MemorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const paseo = usePaseo();
  const pluginSettings = useSettings(personalMemorySettings);
  const toast = useToast();
  const queryClient = useQueryClient();
  const { t } = useTranslation(memoryTranslations);

  const scheduleIntervalOptions = useMemo(
    () =>
      [
        { label: t("settings.interval1h"), value: "1" },
        { label: t("settings.interval6h"), value: "6" },
        { label: t("settings.interval12h"), value: "12" },
        { label: t("settings.interval24h"), value: "24" },
        { label: t("settings.interval72h"), value: "72" },
        { label: t("settings.interval168h"), value: "168" },
      ] as const,
    [t],
  );

  const getState = useRpc(getStateRpc);
  const updateStoreSettings = useRpc(updateStoreSettingsRpc);
  const getScheduleStatuses = useRpc(getScheduleStatusesRpc);
  const runScheduleNow = useRpc(runScheduleNowRpc);
  const getHostSyncStatus = useRpc(getHostSyncStatusRpc);
  const generateHostSyncKey = useRpc(generateHostSyncKeyRpc);
  const setHostSyncKey = useRpc(setHostSyncKeyRpc);
  const runHostSyncNow = useRpc(runHostSyncNowRpc);

  const [nameDrafts, setNameDrafts] = useState<NameDraftMap>({});
  const [peerUrlDraft, setPeerUrlDraft] = useState<string | null>(null);
  const [listenHostDraft, setListenHostDraft] = useState<string | null>(null);
  const [listenPortDraft, setListenPortDraft] = useState<string | null>(null);
  const [importKeyDraft, setImportKeyDraft] = useState("");
  const [revealedPairingKey, setRevealedPairingKey] = useState<string | null>(null);
  const nameDraftsRef = useRef<NameDraftMap>({});
  const saveChainRef = useRef(Promise.resolve());
  const revisionListenersRef = useRef<RevisionListener[]>([]);
  const currentRevision =
    pluginSettings.status === "ready" || pluginSettings.status === "invalid"
      ? pluginSettings.revision
      : "";
  const latestPluginSnapRef = useRef<{
    values: PersonalMemoryPluginSettings | null;
    revision: string;
    saveError: string | null;
  }>({ values: null, revision: "", saveError: null });

  useEffect(() => {
    if (!currentRevision) return;
    const waiting = revisionListenersRef.current.splice(0);
    for (const notify of waiting) {
      notify(currentRevision);
    }
  }, [currentRevision]);

  const invalidateStoreState = () => {
    void queryClient.invalidateQueries({ queryKey: ["personal-memory"] });
  };

  const subState = useSubscription(memoryChangesSubscription, {}, () => {
    invalidateStoreState();
  });

  useEffect(() => {
    if (subState.status === "live") {
      invalidateStoreState();
    }
  }, [subState.status]);

  const storeStateQuery = useQuery({
    queryKey: ["personal-memory", "state"],
    queryFn: () => getState({}),
  });

  const providersQuery = useQuery({
    queryKey: ["personal-memory", "host-providers"],
    queryFn: async () => {
      const result: HostProviderOption[] = [];
      const seen = new Set<StringKey>();
      if (typeof paseo.providers?.snapshot === "function") {
        const snap = await paseo.providers.snapshot();
        for (const entry of snap.entries ?? []) {
          const id = entry.provider.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const ready = entry.enabled !== false && entry.status === "ready";
          const statusKind =
            entry.enabled === false ? "disabled" : ready ? "ready" : "other";
          result.push({
            id,
            statusKind,
            rawStatus: entry.status,
            ready,
          });
        }
      }
      if (result.length === 0 && typeof paseo.providers?.listAvailable === "function") {
        const avail = await paseo.providers.listAvailable();
        for (const item of avail.providers ?? []) {
          const id = item.provider.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          result.push({
            id,
            statusKind: item.available ? "ready" : "unavailable",
            rawStatus: item.available ? "ready" : "unavailable",
            ready: item.available,
          });
        }
      }
      return result;
    },
  });

  const schedulesFromSettings =
    pluginSettings.status === "ready" ? pluginSettings.values.schedules : [];

  const activeProviderIdsKey = useMemo(() => {
    const ids = new Set<StringKey>();
    for (const p of providersQuery.data ?? []) {
      if (p.ready) ids.add(p.id);
    }
    for (const s of schedulesFromSettings) {
      if (s.provider && s.provider !== "auto") {
        ids.add(s.provider);
      }
    }
    return Array.from(ids).sort().join(",");
  }, [providersQuery.data, schedulesFromSettings]);

  const modelsMapQuery = useQuery({
    queryKey: ["personal-memory", "provider-models", activeProviderIdsKey],
    enabled: activeProviderIdsKey.length > 0,
    queryFn: async () => {
      const map: HostModelMap = {};
      const providerIds = activeProviderIdsKey.split(",").filter(Boolean);
      await Promise.all(
        providerIds.map(async (providerId) => {
          try {
            if (typeof paseo.providers?.listModels !== "function") {
              map[providerId] = [];
              return;
            }
            const res = await paseo.providers.listModels(providerId);
            const models = (res.models ?? [])
              .filter((m) => m.isSelectable !== false)
              .map((m) => ({
                id: m.id,
                label: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id,
                isDefault: Boolean(m.isDefault),
              }));
            map[providerId] = models;
          } catch {
            map[providerId] = [];
          }
        }),
      );
      return map;
    },
  });

  const scheduleStatusesQuery = useQuery({
    queryKey: ["personal-memory", "schedule-statuses"],
    queryFn: () => getScheduleStatuses({}),
    refetchInterval: (query) => {
      const anyRunning = query.state.data?.statuses.some((s) => s.running);
      return anyRunning ? 3000 : false;
    },
  });

  const hostSyncStatusQuery = useQuery({
    queryKey: ["personal-memory", "host-sync-status"],
    queryFn: () => getHostSyncStatus({}),
    refetchInterval: (query) => (query.state.data?.running ? 2000 : false),
  });

  const generateHostSyncKeyMutation = useMutation({
    mutationFn: () => generateHostSyncKey({}),
    onSuccess: (res) => {
      setRevealedPairingKey(res.pairingKey);
      void queryClient.invalidateQueries({ queryKey: ["personal-memory", "host-sync-status"] });
      toast.show(t("settings.hostSyncToastKeyGenerated"), { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const importHostSyncKeyMutation = useMutation({
    mutationFn: async (rawInput: string) => {
      const parsed = parseHostSyncImportInput(rawInput);
      if (!parsed.pairingKey) {
        throw new Error(t("settings.hostSyncToastInvalidInvite"));
      }
      const res = await setHostSyncKey({ pairingKey: parsed.pairingKey });
      return { res, importedPeerUrl: parsed.peerUrl };
    },
    onSuccess: ({ importedPeerUrl }) => {
      setImportKeyDraft("");
      setRevealedPairingKey(null);
      void queryClient.invalidateQueries({ queryKey: ["personal-memory", "host-sync-status"] });
      if (importedPeerUrl) {
        setPeerUrlDraft(null);
        updateHostSyncPatch(
          { enabled: true, peerUrl: importedPeerUrl },
          t("settings.hostSyncToastKeyAndUrlImported", { url: importedPeerUrl }),
        );
      } else {
        toast.show(t("settings.hostSyncToastKeyImported"), { variant: "success" });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const runHostSyncMutation = useMutation({
    mutationFn: () => runHostSyncNow({}),
    onSuccess: (res) => {
      invalidateStoreState();
      if (res.ok) {
        toast.show(res.summary, { variant: "success" });
      } else {
        toast.error(res.summary);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const runScheduleMutation = useMutation({
    mutationFn: (scheduleId: string) => runScheduleNow({ scheduleId }),
    onSuccess: (res) => {
      invalidateStoreState();
      if (res.ok) {
        toast.show(res.summary, { variant: "success" });
      } else {
        toast.error(res.summary);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const storeSettingsMutation = useMutation({
    mutationFn: updateStoreSettings,
    onSuccess: () => {
      invalidateStoreState();
      toast.show(t("settings.toastStoreUpdated"), { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  if (pluginSettings.status === "loading" || (storeStateQuery.isLoading && !storeStateQuery.data)) {
    return <Loading />;
  }

  if (pluginSettings.status === "error" || pluginSettings.status === "invalid") {
    return (
      <View style={{ flex: 1, padding: 20, backgroundColor: theme.colors.surface0, gap: 10 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 14 }}>
          {t("settings.loadPluginError", { error: pluginSettings.error })}
        </Text>
      </View>
    );
  }

  if (storeStateQuery.isError || !storeStateQuery.data) {
    return (
      <View style={{ flex: 1, padding: 20, backgroundColor: theme.colors.surface0, gap: 10 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 14 }}>
          {t("settings.loadStoreError", {
            error:
              storeStateQuery.error instanceof Error
                ? storeStateQuery.error.message
                : String(storeStateQuery.error),
          })}
        </Text>
      </View>
    );
  }

  const pluginValues = pluginSettings.values;
  latestPluginSnapRef.current = {
    values: pluginValues,
    revision: pluginSettings.revision,
    saveError: pluginSettings.saveError,
  };
  const storeSettings = storeStateQuery.data.settings;
  const savingAny = pluginSettings.saving || storeSettingsMutation.isPending;

  const statusById: ScheduleStatusMap = {};
  for (const item of scheduleStatusesQuery.data?.statuses ?? []) {
    statusById[item.id] = item;
  }

  const enqueuePluginMutation = (
    updater: (current: PersonalMemoryPluginSettings) => PersonalMemoryPluginSettings,
    options?: { successMessage?: string; onCommitted?: () => void },
  ) => {
    saveChainRef.current = saveChainRef.current
      .then(async () => {
        const snap = latestPluginSnapRef.current;
        if (!snap.values || !snap.revision) return;
        const prevRevision = snap.revision;
        const nextValues = updater(snap.values);
        let sawUpdatedRevision = false;
        const waitNextRevision = new Promise((resolve) => {
          const timer = setTimeout(() => resolve(undefined), 150);
          revisionListenersRef.current.push((rev) => {
            if (rev !== prevRevision) {
              sawUpdatedRevision = true;
              clearTimeout(timer);
              resolve(undefined);
            }
          });
        });
        const ok = await pluginSettings.save(nextValues, prevRevision);
        if (!ok) {
          await new Promise((r) => setTimeout(r, 0));
          toast.error(
            latestPluginSnapRef.current.saveError || t("settings.toastSaveConflict"),
          );
          return;
        }
        await waitNextRevision;
        if (
          !sawUpdatedRevision &&
          latestPluginSnapRef.current.revision === prevRevision
        ) {
          await pluginSettings.reload();
          await new Promise((r) => setTimeout(r, 0));
        }
        options?.onCommitted?.();
        void queryClient.invalidateQueries({
          queryKey: ["personal-memory", "schedule-statuses"],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-memory", "host-sync-status"],
        });
        if (options?.successMessage) {
          toast.show(options.successMessage, { variant: "success" });
        }
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err));
      });
  };

  const savePluginPatch = (
    patch: Partial<PersonalMemoryPluginSettings>,
    successMessage?: string,
  ) => {
    enqueuePluginMutation((cur) => ({ ...cur, ...patch }), { successMessage });
  };

  const updateHostSyncPatch = (
    patch: Partial<HostSyncSettings>,
    successMessage?: string,
    onCommitted?: () => void,
  ) => {
    enqueuePluginMutation(
      (cur) => ({
        ...cur,
        hostSync: { ...cur.hostSync, ...patch },
      }),
      { successMessage: successMessage ?? t("settings.hostSyncToastUpdated"), onCommitted },
    );
  };

  const hostSyncValues = pluginValues.hostSync;
  const hostSyncStatus = hostSyncStatusQuery.data;
  const hostSyncRunning = Boolean(hostSyncStatus?.running) || runHostSyncMutation.isPending;
  const suggestedListenHosts = hostSyncStatus?.suggestedListenHosts ?? [];
  const isLoopbackListenHost =
    hostSyncValues.listenHost === "127.0.0.1" ||
    hostSyncValues.listenHost === "::1" ||
    hostSyncValues.listenHost.toLowerCase() === "localhost";
  const shareableListenEndpoint =
    hostSyncValues.listenEnabled && !isLoopbackListenHost
      ? `http://${hostSyncValues.listenHost}:${hostSyncValues.listenPort}`
      : hostSyncValues.listenEnabled && suggestedListenHosts.length > 0
        ? `http://${suggestedListenHosts[0]!.host}:${hostSyncValues.listenPort}`
        : null;
  const revealedInviteText = revealedPairingKey
    ? formatHostSyncPairingInvite({
        pairingKey: revealedPairingKey,
        peerUrl: shareableListenEndpoint,
      })
    : null;

  const commitPeerUrlDraft = () => {
    if (peerUrlDraft === null || savingAny || !hostSyncValues.enabled) return;
    const nextUrl = peerUrlDraft.trim();
    if (nextUrl === hostSyncValues.peerUrl) {
      setPeerUrlDraft(null);
      return;
    }
    updateHostSyncPatch({ peerUrl: nextUrl }, undefined, () => setPeerUrlDraft(null));
  };

  const commitListenHostDraft = () => {
    if (listenHostDraft === null || savingAny || !hostSyncValues.enabled) return;
    const nextHost = listenHostDraft.trim();
    if (!nextHost || nextHost === hostSyncValues.listenHost) {
      setListenHostDraft(null);
      return;
    }
    updateHostSyncPatch({ listenHost: nextHost }, undefined, () => setListenHostDraft(null));
  };

  const commitListenPortDraft = () => {
    if (listenPortDraft === null || savingAny || !hostSyncValues.enabled) return;
    const trimmed = listenPortDraft.trim();
    if (trimmed === String(hostSyncValues.listenPort)) {
      setListenPortDraft(null);
      return;
    }
    const parsedPort = Number(trimmed);
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      toast.error(t("settings.hostSyncToastInvalidPort"));
      return;
    }
    updateHostSyncPatch({ listenPort: parsedPort }, undefined, () => setListenPortDraft(null));
  };

  const handleCopyHostSyncText = async (text: string) => {
    const copied = await copyTextToClipboard(text);
    if (copied) {
      toast.show(t("settings.hostSyncToastCopied"), { variant: "success" });
    } else {
      toast.show(t("settings.hostSyncToastCopyFallback"), { variant: "info" });
    }
  };

  const hostSyncGuide: { text: string; tone: "muted" | "warning" | "success" } = !hostSyncValues.enabled
    ? { text: t("settings.hostSyncGuideDisabled"), tone: "muted" }
    : !hostSyncStatus?.keyConfigured
      ? { text: t("settings.hostSyncGuideNeedKey"), tone: "warning" }
      : hostSyncValues.listenEnabled && isLoopbackListenHost && suggestedListenHosts.length > 0
        ? { text: t("settings.hostSyncGuideLoopbackWarn"), tone: "warning" }
        : hostSyncValues.peerUrl.trim()
          ? {
              text: t("settings.hostSyncGuideReadyToSync", {
                peerUrl: hostSyncValues.peerUrl.trim(),
              }),
              tone: "success",
            }
          : hostSyncValues.listenEnabled && hostSyncStatus?.listenAddress
            ? {
                text: t("settings.hostSyncGuideListenerReady", {
                  address: hostSyncStatus.listenAddress,
                }),
                tone: "success",
              }
            : { text: t("settings.hostSyncGuideNeedPeerUrl"), tone: "warning" };
  const hostSyncIntervalStr = String(hostSyncValues.intervalHours);
  const baseHostSyncIntervalOptions = [
    { label: t("settings.interval1h"), value: "1" },
    { label: t("settings.hostSyncInterval2h"), value: "2" },
    { label: t("settings.hostSyncInterval4h"), value: "4" },
    { label: t("settings.interval6h"), value: "6" },
    { label: t("settings.interval12h"), value: "12" },
    { label: t("settings.interval24h"), value: "24" },
  ];
  const hostSyncIntervalOptions = baseHostSyncIntervalOptions.some(
    (o) => o.value === hostSyncIntervalStr,
  )
    ? baseHostSyncIntervalOptions
    : [
        ...baseHostSyncIntervalOptions,
        {
          label: t("settings.intervalCustom", { hours: hostSyncIntervalStr }),
          value: hostSyncIntervalStr,
        },
      ];

  const updateScheduleAt = (
    scheduleId: string,
    patch: Partial<MemoryScheduleTask>,
    successMessage?: string,
    onCommitted?: () => void,
  ) => {
    enqueuePluginMutation(
      (cur) => ({
        ...cur,
        schedules: cur.schedules.map((item) =>
          item.id === scheduleId ? { ...item, ...patch } : item,
        ),
      }),
      { successMessage, onCommitted },
    );
  };

  const handleAddSchedule = () => {
    if (pluginValues.schedules.length >= 12) {
      toast.error(t("settings.toastMaxSchedules"));
      return;
    }
    enqueuePluginMutation(
      (cur) => {
        const nextIndex = cur.schedules.length + 1;
        const uniqueSuffix = `${Date.now().toString(36)}-${nextIndex}`;
        const newTask: MemoryScheduleTask = {
          id: `sched-${uniqueSuffix}`,
          name: t("settings.newScheduleName", { index: nextIndex }),
          enabled: true,
          kind: "agent-compact",
          intervalHours: 24,
          provider: "auto",
          model: "",
        };
        return { ...cur, schedules: [...cur.schedules, newTask] };
      },
      { successMessage: t("settings.toastScheduleAdded") },
    );
  };

  const handleDeleteSchedule = (scheduleId: string) => {
    enqueuePluginMutation(
      (cur) => ({
        ...cur,
        schedules: cur.schedules.filter((item) => item.id !== scheduleId),
      }),
      {
        successMessage: t("settings.toastScheduleDeleted"),
        onCommitted: () => {
          delete nameDraftsRef.current[scheduleId];
          setNameDrafts((prev) => {
            const copy = { ...prev };
            delete copy[scheduleId];
            return copy;
          });
        },
      },
    );
  };

  const hostProviders = providersQuery.data ?? [];
  const modelsByProvider = modelsMapQuery.data ?? {};

  const formatProviderOptionLabel = (provider: HostProviderOption): string => {
    const statusLabel =
      provider.statusKind === "disabled"
        ? t("settings.providerDisabled")
        : provider.statusKind === "ready"
          ? t("settings.providerReady")
          : provider.statusKind === "unavailable"
            ? t("settings.providerUnavailable")
            : provider.rawStatus;
    return `${provider.id} (${statusLabel})`;
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 18,
      }}
    >
      <SettingsSection title={t("settings.sectionCore")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.enableLabel")}
            hint={t("settings.enableHint")}
            value={storeSettings.enabled}
            disabled={savingAny}
            onValueChange={(enabled) => storeSettingsMutation.mutate({ enabled })}
          />
          <SettingsSwitch
            label={t("settings.autoExtractLabel")}
            hint={t("settings.autoExtractHint")}
            value={storeSettings.autoExtract}
            disabled={savingAny}
            onValueChange={(autoExtract) => storeSettingsMutation.mutate({ autoExtract })}
          />
          <SettingsSwitch
            label={t("settings.promoteLabel")}
            hint={t("settings.promoteHint")}
            value={pluginValues.promoteWorkspaceOnArchive}
            disabled={savingAny}
            onValueChange={(promoteWorkspaceOnArchive) =>
              void savePluginPatch({ promoteWorkspaceOnArchive })
            }
          />
          <SettingsSwitch
            label={t("settings.noticesLabel")}
            hint={t("settings.noticesHint")}
            value={pluginValues.showTimelineNotices}
            disabled={savingAny}
            onValueChange={(showTimelineNotices) =>
              void savePluginPatch({ showTimelineNotices })
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t("settings.sectionSchedules")}
        trailing={
          <ActionButton
            label={t("settings.addSchedule")}
            icon="Plus"
            tone="primary"
            disabled={savingAny || pluginValues.schedules.length >= 12}
            theme={theme}
            onPress={handleAddSchedule}
          />
        }
      >
        <View style={{ gap: 12 }}>
          {pluginValues.schedules.length === 0 ? (
            <SettingsCard>
              <View style={{ padding: 16, gap: 6 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {t("settings.emptySchedulesTitle")}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("settings.emptySchedulesHint")}
                </Text>
              </View>
            </SettingsCard>
          ) : (
            pluginValues.schedules.map((sched, idx) => {
              const status = statusById[sched.id];
              const isRunning = Boolean(status?.running) ||
                (runScheduleMutation.isPending && runScheduleMutation.variables === sched.id);

              const intervalStr = String(sched.intervalHours);
              const intervalOptions = scheduleIntervalOptions.some(
                (o) => o.value === intervalStr,
              )
                ? scheduleIntervalOptions
                : [
                    ...scheduleIntervalOptions,
                    { label: t("settings.intervalCustom", { hours: intervalStr }), value: intervalStr },
                  ];

              const providerValue = sched.provider || "auto";
              const providerOptions = [
                { label: t("settings.providerAuto"), value: "auto" },
                ...hostProviders.map((p) => ({
                  label: formatProviderOptionLabel(p),
                  value: p.id,
                })),
                ...(providerValue !== "auto" &&
                !hostProviders.some((p) => p.id === providerValue)
                  ? [{ label: t("settings.providerSaved", { provider: providerValue }), value: providerValue }]
                  : []),
              ];

              const fetchedModels =
                providerValue !== "auto" ? (modelsByProvider[providerValue] ?? []) : [];
              const defaultModelObj = fetchedModels.find((m) => m.isDefault);
              const defaultModelLabel =
                providerValue === "auto"
                  ? t("settings.modelFollowAuto")
                  : defaultModelObj
                    ? t("settings.modelDefaultNamed", { label: defaultModelObj.label })
                    : t("settings.modelDefaultGeneric");

              const modelValue = sched.model || "";
              const modelOptions = [
                { label: defaultModelLabel, value: "" },
                ...fetchedModels.map((m) => ({
                  label: m.isDefault
                    ? t("settings.modelDefaultSuffix", { label: m.label })
                    : m.label,
                  value: m.id,
                })),
                ...(modelValue && !fetchedModels.some((m) => m.id === modelValue)
                  ? [{ label: t("settings.modelSaved", { model: modelValue }), value: modelValue }]
                  : []),
              ];

              const draftName = nameDrafts[sched.id] ?? sched.name;

              return (
                <SettingsCard key={sched.id}>
                  <View
                    style={{
                      paddingHorizontal: 16,
                      paddingTop: 14,
                      paddingBottom: 8,
                      flexDirection: "row",
                      flexWrap: "wrap",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      <Badge
                        label={t("settings.badgeSchedule", { index: idx + 1 })}
                        tone="accent"
                        theme={theme}
                      />
                      <Badge
                        label={
                          sched.kind === "agent-compact"
                            ? t("settings.badgeCompact")
                            : t("settings.badgeLruGc")
                        }
                        theme={theme}
                      />
                      <Badge
                        label={
                          isRunning
                            ? t("settings.badgeRunning")
                            : sched.enabled
                              ? t("settings.badgeEnabled")
                              : t("settings.badgePaused")
                        }
                        tone={isRunning ? "accent" : sched.enabled ? "success" : "muted"}
                        theme={theme}
                      />
                    </View>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <ActionButton
                        label={isRunning ? t("settings.running") : t("settings.runNow")}
                        icon="Play"
                        tone="primary"
                        disabled={isRunning || savingAny}
                        theme={theme}
                        onPress={() => runScheduleMutation.mutate(sched.id)}
                      />
                      <ActionButton
                        label={t("common.delete")}
                        icon="Trash2"
                        tone="danger"
                        disabled={isRunning || savingAny}
                        theme={theme}
                        onPress={() => handleDeleteSchedule(sched.id)}
                      />
                    </View>
                  </View>

                  <SettingsRow label={t("settings.nameLabel")} hint={t("settings.nameHint")}>
                    <TextInput
                      value={draftName}
                      editable={!savingAny}
                      onChangeText={(text) => {
                        nameDraftsRef.current[sched.id] = text;
                        setNameDrafts((prev) => ({ ...prev, [sched.id]: text }));
                      }}
                      onBlur={() => {
                        const rawDraft = nameDraftsRef.current[sched.id];
                        if (rawDraft === undefined) return;
                        const trimmed = rawDraft.trim();
                        const clearDraftIfUnchanged = () => {
                          if (nameDraftsRef.current[sched.id] !== rawDraft) {
                            return;
                          }
                          delete nameDraftsRef.current[sched.id];
                          setNameDrafts((prev) => {
                            if (prev[sched.id] !== rawDraft) return prev;
                            const copy = { ...prev };
                            delete copy[sched.id];
                            return copy;
                          });
                        };
                        if (trimmed && trimmed !== sched.name) {
                          updateScheduleAt(
                            sched.id,
                            { name: trimmed },
                            t("settings.toastScheduleNameUpdated"),
                            clearDraftIfUnchanged,
                          );
                        } else {
                          clearDraftIfUnchanged();
                        }
                      }}
                      placeholder={t("settings.namePlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={{
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        borderWidth: 1,
                        borderRadius: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        minWidth: layout.compact ? 150 : 220,
                        fontSize: 13,
                      }}
                    />
                  </SettingsRow>

                  <SettingsSwitch
                    label={t("settings.enableScheduleLabel")}
                    hint={t("settings.enableScheduleHint")}
                    value={sched.enabled}
                    disabled={savingAny}
                    onValueChange={(enabled) =>
                      updateScheduleAt(
                        sched.id,
                        { enabled },
                        enabled ? t("settings.toastScheduleEnabled") : t("settings.toastSchedulePaused"),
                      )
                    }
                  />

                  <SettingsSelect<MemoryScheduleKind>
                    label={t("settings.kindLabel")}
                    hint={
                      sched.kind === "agent-compact"
                        ? t("settings.kindHintCompact")
                        : t("settings.kindHintLru")
                    }
                    value={sched.kind}
                    options={[
                      {
                        label: t("settings.kindOptionLru"),
                        value: "lru-gc",
                      },
                      {
                        label: t("settings.kindOptionCompact"),
                        value: "agent-compact",
                      },
                    ]}
                    disabled={savingAny}
                    onValueChange={(kind) =>
                      updateScheduleAt(sched.id, { kind }, t("settings.toastScheduleKindUpdated"))
                    }
                  />

                  <SettingsSelect
                    label={t("settings.intervalLabel")}
                    hint={t("settings.intervalHint")}
                    value={intervalStr}
                    options={intervalOptions}
                    disabled={savingAny}
                    onValueChange={(val) =>
                      updateScheduleAt(
                        sched.id,
                        { intervalHours: Math.max(1, Number(val) || 24) },
                        t("settings.toastScheduleIntervalUpdated"),
                      )
                    }
                  />

                  {sched.kind === "agent-compact" ? (
                    <>
                      <SettingsSelect
                        label={t("settings.providerLabel")}
                        hint={t("settings.providerHint")}
                        value={providerValue}
                        options={providerOptions}
                        disabled={savingAny}
                        onValueChange={(provider) =>
                          updateScheduleAt(
                            sched.id,
                            { provider, model: "" },
                            t("settings.toastProviderUpdated", { provider }),
                          )
                        }
                      />
                      <SettingsSelect
                        label={t("settings.modelLabel")}
                        hint={
                          providerValue === "auto"
                            ? t("settings.modelHintAuto")
                            : t("settings.modelHintPick")
                        }
                        value={modelValue}
                        options={modelOptions}
                        disabled={savingAny || providerValue === "auto"}
                        onValueChange={(model) =>
                          updateScheduleAt(
                            sched.id,
                            { model },
                            model
                              ? t("settings.toastModelUpdated", { model })
                              : t("settings.toastModelDefault"),
                          )
                        }
                      />
                    </>
                  ) : null}

                  {status?.lastRunAt || status?.lastSummary || status?.lastError ? (
                    <View
                      style={{
                        paddingHorizontal: 16,
                        paddingVertical: 10,
                        borderTopWidth: 1,
                        borderTopColor: theme.colors.border,
                        gap: 4,
                      }}
                    >
                      {status.lastRunAt ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {t("settings.lastRunAt", {
                            time: new Date(status.lastRunAt).toLocaleString(),
                          })}
                        </Text>
                      ) : null}
                      {status.lastSummary ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          {t("settings.lastSummary", { summary: status.lastSummary })}
                        </Text>
                      ) : null}
                      {status.lastError ? (
                        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                          {t("settings.lastError", { error: status.lastError })}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </SettingsCard>
              );
            })
          )}
        </View>
      </SettingsSection>

      <SettingsSection
        title={t("settings.sectionHostSync")}
        trailing={
          <ActionButton
            label={hostSyncRunning ? t("settings.hostSyncSyncing") : t("settings.hostSyncSyncNow")}
            icon="RefreshCw"
            tone="primary"
            disabled={
              hostSyncRunning ||
              savingAny ||
              !hostSyncValues.enabled ||
              !hostSyncValues.peerUrl.trim() ||
              !hostSyncStatus?.keyConfigured
            }
            theme={theme}
            onPress={() => runHostSyncMutation.mutate()}
          />
        }
      >
        <SettingsCard>
          <View
            style={{
              paddingHorizontal: 16,
              paddingTop: 14,
              paddingBottom: 6,
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            <Badge
              label={
                hostSyncValues.enabled
                  ? t("settings.hostSyncBadgeOn")
                  : t("settings.hostSyncBadgeOff")
              }
              tone={hostSyncValues.enabled ? "success" : "muted"}
              theme={theme}
            />
            <Badge
              label={
                hostSyncStatus?.keyConfigured
                  ? t("settings.hostSyncBadgeKeyReady")
                  : t("settings.hostSyncBadgeKeyMissing")
              }
              tone={hostSyncStatus?.keyConfigured ? "accent" : "warning"}
              theme={theme}
            />
            {hostSyncStatus?.listening ? (
              <Badge
                label={t("settings.hostSyncBadgeListening")}
                tone="success"
                theme={theme}
              />
            ) : null}
          </View>

          <View
            style={{
              marginHorizontal: 16,
              marginBottom: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor:
                hostSyncGuide.tone === "warning"
                  ? theme.colors.statusWarning
                  : hostSyncGuide.tone === "success"
                    ? theme.colors.statusSuccess
                    : theme.colors.border,
            }}
          >
            <Text
              style={{
                color:
                  hostSyncGuide.tone === "warning"
                    ? theme.colors.statusWarning
                    : hostSyncGuide.tone === "success"
                      ? theme.colors.statusSuccess
                      : theme.colors.foregroundMuted,
                fontSize: 12,
                lineHeight: 17,
              }}
            >
              {hostSyncGuide.text}
            </Text>
          </View>

          <SettingsSwitch
            label={t("settings.hostSyncEnableLabel")}
            hint={t("settings.hostSyncEnableHint")}
            value={hostSyncValues.enabled}
            disabled={savingAny}
            onValueChange={(enabled) => updateHostSyncPatch({ enabled })}
          />

          <SettingsSwitch
            label={t("settings.hostSyncAutoLabel")}
            hint={t("settings.hostSyncAutoHint")}
            value={hostSyncValues.autoSyncEnabled}
            disabled={savingAny || !hostSyncValues.enabled}
            onValueChange={(autoSyncEnabled) => updateHostSyncPatch({ autoSyncEnabled })}
          />

          <SettingsSelect
            label={t("settings.hostSyncIntervalLabel")}
            hint={t("settings.hostSyncIntervalHint")}
            value={hostSyncIntervalStr}
            options={hostSyncIntervalOptions}
            disabled={savingAny || !hostSyncValues.enabled}
            onValueChange={(val) =>
              updateHostSyncPatch({ intervalHours: Number(val) })
            }
          />

          <SettingsRow
            label={t("settings.hostSyncPeerUrlLabel")}
            hint={t("settings.hostSyncPeerUrlHint")}
          >
            <View style={{ flexDirection: "row", gap: 8, alignItems: "center", flex: 1 }}>
              <View style={{ flex: 1 }}>
                <TextInput
                  value={peerUrlDraft ?? hostSyncValues.peerUrl}
                  onChangeText={setPeerUrlDraft}
                  onSubmitEditing={commitPeerUrlDraft}
                  onBlur={commitPeerUrlDraft}
                  placeholder={t("settings.hostSyncPeerUrlPlaceholder")}
                  editable={!savingAny && hostSyncValues.enabled}
                />
              </View>
              <ActionButton
                label={t("common.save")}
                icon="Check"
                tone="primary"
                disabled={
                  savingAny ||
                  !hostSyncValues.enabled ||
                  peerUrlDraft === null ||
                  peerUrlDraft.trim() === hostSyncValues.peerUrl
                }
                theme={theme}
                onPress={commitPeerUrlDraft}
              />
            </View>
          </SettingsRow>

          <SettingsSwitch
            label={t("settings.hostSyncListenLabel")}
            hint={t("settings.hostSyncListenHint")}
            value={hostSyncValues.listenEnabled}
            disabled={savingAny || !hostSyncValues.enabled}
            onValueChange={(listenEnabled) => updateHostSyncPatch({ listenEnabled })}
          />

          {hostSyncValues.listenEnabled ? (
            <>
              <SettingsRow
                label={t("settings.hostSyncListenHostLabel")}
                hint={t("settings.hostSyncListenHostHint")}
              >
                <View style={{ gap: 8, flex: 1 }}>
                  <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                    <View style={{ flex: 1 }}>
                      <TextInput
                        value={listenHostDraft ?? hostSyncValues.listenHost}
                        onChangeText={setListenHostDraft}
                        onSubmitEditing={commitListenHostDraft}
                        onBlur={commitListenHostDraft}
                        placeholder="127.0.0.1"
                        editable={!savingAny && hostSyncValues.enabled}
                      />
                    </View>
                    <ActionButton
                      label={t("common.save")}
                      icon="Check"
                      disabled={
                        savingAny ||
                        !hostSyncValues.enabled ||
                        listenHostDraft === null ||
                        listenHostDraft.trim() === hostSyncValues.listenHost
                      }
                      theme={theme}
                      onPress={commitListenHostDraft}
                    />
                  </View>
                  {suggestedListenHosts.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {t("settings.hostSyncQuickPickListenHost")}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {suggestedListenHosts.map((item) => (
                          <ActionButton
                            key={item.host}
                            label={item.label}
                            icon="Network"
                            tone={hostSyncValues.listenHost === item.host ? "primary" : "default"}
                            disabled={savingAny || hostSyncValues.listenHost === item.host}
                            theme={theme}
                            onPress={() => {
                              setListenHostDraft(null);
                              updateHostSyncPatch({ listenHost: item.host });
                            }}
                          />
                        ))}
                        <ActionButton
                          label={t("settings.hostSyncLoopbackOption")}
                          icon="Laptop"
                          tone={hostSyncValues.listenHost === "127.0.0.1" ? "primary" : "default"}
                          disabled={savingAny || hostSyncValues.listenHost === "127.0.0.1"}
                          theme={theme}
                          onPress={() => {
                            setListenHostDraft(null);
                            updateHostSyncPatch({ listenHost: "127.0.0.1" });
                          }}
                        />
                      </View>
                    </View>
                  ) : null}
                </View>
              </SettingsRow>

              <SettingsRow
                label={t("settings.hostSyncListenPortLabel")}
                hint={t("settings.hostSyncListenPortHint")}
              >
                <View style={{ flexDirection: "row", gap: 8, alignItems: "center", flex: 1 }}>
                  <View style={{ flex: 1 }}>
                    <TextInput
                      value={listenPortDraft ?? String(hostSyncValues.listenPort)}
                      onChangeText={setListenPortDraft}
                      onSubmitEditing={commitListenPortDraft}
                      onBlur={commitListenPortDraft}
                      placeholder="38421"
                      editable={!savingAny && hostSyncValues.enabled}
                    />
                  </View>
                  <ActionButton
                    label={t("common.save")}
                    icon="Check"
                    disabled={
                      savingAny ||
                      !hostSyncValues.enabled ||
                      listenPortDraft === null ||
                      listenPortDraft.trim() === String(hostSyncValues.listenPort)
                    }
                    theme={theme}
                    onPress={commitListenPortDraft}
                  />
                </View>
              </SettingsRow>
            </>
          ) : null}

          <SettingsRow
            label={t("settings.hostSyncKeyLabel")}
            hint={t("settings.hostSyncKeyHint")}
          >
            <View style={{ gap: 8, flex: 1 }}>
              <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <ActionButton
                  label={t("settings.hostSyncGenerateKey")}
                  icon="KeyRound"
                  tone="primary"
                  disabled={savingAny || generateHostSyncKeyMutation.isPending}
                  theme={theme}
                  onPress={() => generateHostSyncKeyMutation.mutate()}
                />
                {revealedPairingKey && shareableListenEndpoint && revealedInviteText ? (
                  <ActionButton
                    label={t("settings.hostSyncCopyInvite")}
                    icon="Copy"
                    tone="primary"
                    theme={theme}
                    onPress={() => void handleCopyHostSyncText(revealedInviteText)}
                  />
                ) : null}
                {revealedPairingKey ? (
                  <ActionButton
                    label={t("settings.hostSyncCopyKeyOnly")}
                    icon="Copy"
                    theme={theme}
                    onPress={() => void handleCopyHostSyncText(revealedPairingKey)}
                  />
                ) : null}
              </View>
              {revealedPairingKey ? (
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    gap: 6,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {t("settings.hostSyncGeneratedNotice")}
                  </Text>
                  <Text
                    selectable
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 12,
                      fontFamily: "monospace",
                    }}
                  >
                    {revealedInviteText ?? revealedPairingKey}
                  </Text>
                </View>
              ) : null}
              <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                <View style={{ flex: 1 }}>
                  <TextInput
                    value={importKeyDraft}
                    onChangeText={setImportKeyDraft}
                    onSubmitEditing={() => {
                      const trimmed = importKeyDraft.trim();
                      if (!trimmed || savingAny || importHostSyncKeyMutation.isPending) return;
                      importHostSyncKeyMutation.mutate(trimmed);
                    }}
                    placeholder={t("settings.hostSyncKeyPlaceholder")}
                    editable={!savingAny && !importHostSyncKeyMutation.isPending}
                  />
                </View>
                <ActionButton
                  label={t("settings.hostSyncImportKey")}
                  icon="Download"
                  tone={importKeyDraft.trim().length > 0 ? "primary" : "default"}
                  disabled={
                    savingAny ||
                    importHostSyncKeyMutation.isPending ||
                    importKeyDraft.trim().length === 0
                  }
                  theme={theme}
                  onPress={() => importHostSyncKeyMutation.mutate(importKeyDraft.trim())}
                />
              </View>
            </View>
          </SettingsRow>

          {hostSyncStatus ? (
            <View style={{ paddingHorizontal: 16, paddingBottom: 14, gap: 4 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("settings.hostSyncReplicaMeta", { replicaId: hostSyncStatus.replicaId })}
              </Text>
              {hostSyncStatus.listenAddress ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("settings.hostSyncListenMeta", { address: hostSyncStatus.listenAddress })}
                </Text>
              ) : null}
              {hostSyncStatus.nextScheduledAt ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("settings.hostSyncNextRun", {
                    time: new Date(hostSyncStatus.nextScheduledAt).toLocaleString(),
                  })}
                </Text>
              ) : null}
              {hostSyncStatus.lastSyncAt ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("settings.lastRunAt", {
                    time: new Date(hostSyncStatus.lastSyncAt).toLocaleString(),
                  })}
                </Text>
              ) : null}
              {hostSyncStatus.lastSummary ? (
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("settings.lastSummary", { summary: hostSyncStatus.lastSummary })}
                </Text>
              ) : null}
              {hostSyncStatus.listenError ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                  {t("settings.lastError", { error: hostSyncStatus.listenError })}
                </Text>
              ) : null}
              {hostSyncStatus.lastError ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                  {t("settings.lastError", { error: hostSyncStatus.lastError })}
                </Text>
              ) : null}
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionStorage")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.retentionLabel")}
            hint={t("settings.retentionHint")}
            value={String(storeSettings.retentionDays)}
            options={[
              { label: t("settings.retentionNever"), value: "0" },
              { label: t("settings.retention30d"), value: "30" },
              { label: t("settings.retention90d"), value: "90" },
              { label: t("settings.retention180d"), value: "180" },
              { label: t("settings.retention365d"), value: "365" },
            ]}
            disabled={savingAny}
            onValueChange={(val) =>
              storeSettingsMutation.mutate({ retentionDays: Number(val) })
            }
          />
          <SettingsSelect
            label={t("settings.capLabel")}
            hint={t("settings.capHint")}
            value={String(storeSettings.maxActiveMemories)}
            options={[
              { label: t("settings.cap100"), value: "100" },
              { label: t("settings.cap300"), value: "300" },
              { label: t("settings.cap500"), value: "500" },
              { label: t("settings.cap1000"), value: "1000" },
              { label: t("settings.cap2000"), value: "2000" },
            ]}
            disabled={savingAny}
            onValueChange={(val) =>
              storeSettingsMutation.mutate({ maxActiveMemories: Number(val) })
            }
          />
          <SettingsSelect
            label={t("settings.graceLabel")}
            hint={t("settings.graceHint")}
            value={String(storeSettings.inactiveGraceDays)}
            options={[
              { label: t("settings.grace0d"), value: "0" },
              { label: t("settings.grace7d"), value: "7" },
              { label: t("settings.grace30d"), value: "30" },
              { label: t("settings.grace90d"), value: "90" },
            ]}
            disabled={savingAny}
            onValueChange={(val) =>
              storeSettingsMutation.mutate({ inactiveGraceDays: Number(val) })
            }
          />
          <SettingsSwitch
            label={t("settings.encryptLabel")}
            hint={t("settings.encryptHint")}
            value={storeSettings.encryptAtRest}
            disabled={savingAny}
            onValueChange={(encryptAtRest) => storeSettingsMutation.mutate({ encryptAtRest })}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
