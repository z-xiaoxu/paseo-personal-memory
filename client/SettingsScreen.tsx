import {
  type PluginSurfaceProps,
  usePaseo,
  useRpc,
  useSettings,
  useSubscription,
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
  getScheduleStatusesRpc,
  getStateRpc,
  memoryChangesSubscription,
  runScheduleNowRpc,
  updateStoreSettingsRpc,
  type MemoryScheduleStatusItem,
} from "../shared/contracts";
import {
  personalMemorySettings,
  type MemoryScheduleKind,
  type MemoryScheduleTask,
  type PersonalMemoryPluginSettings,
} from "../shared/settings";
import { ActionButton, Badge } from "./components";

interface HostProviderOption {
  id: string;
  label: string;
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

const SCHEDULE_INTERVAL_OPTIONS = [
  { label: "每 1 小时", value: "1" },
  { label: "每 6 小时", value: "6" },
  { label: "每 12 小时", value: "12" },
  { label: "每 24 小时（每天）", value: "24" },
  { label: "每 72 小时（每 3 天）", value: "72" },
  { label: "每 168 小时（每周）", value: "168" },
] as const;

export function MemorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const paseo = usePaseo();
  const pluginSettings = useSettings(personalMemorySettings);
  const toast = useToast();
  const queryClient = useQueryClient();

  const getState = useRpc(getStateRpc);
  const updateStoreSettings = useRpc(updateStoreSettingsRpc);
  const getScheduleStatuses = useRpc(getScheduleStatusesRpc);
  const runScheduleNow = useRpc(runScheduleNowRpc);

  const [nameDrafts, setNameDrafts] = useState<NameDraftMap>({});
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
          const statusLabel =
            entry.enabled === false
              ? "已禁用"
              : ready
                ? "可用"
                : entry.status;
          result.push({
            id,
            label: `${id} (${statusLabel})`,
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
            label: `${id} (${item.available ? "可用" : "未就绪"})`,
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
      toast.show("存储配置已更新", { variant: "success" });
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
          插件配置加载失败: {pluginSettings.error}
        </Text>
      </View>
    );
  }

  if (storeStateQuery.isError || !storeStateQuery.data) {
    return (
      <View style={{ flex: 1, padding: 20, backgroundColor: theme.colors.surface0, gap: 10 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 14 }}>
          记忆库状态读取失败:{" "}
          {storeStateQuery.error instanceof Error
            ? storeStateQuery.error.message
            : String(storeStateQuery.error)}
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
            latestPluginSnapRef.current.saveError || "保存配置冲突或失败，请重试。",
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
      toast.error("最多可配置 12 个定时整理任务。");
      return;
    }
    enqueuePluginMutation(
      (cur) => {
        const nextIndex = cur.schedules.length + 1;
        const uniqueSuffix = `${Date.now().toString(36)}-${nextIndex}`;
        const newTask: MemoryScheduleTask = {
          id: `sched-${uniqueSuffix}`,
          name: `定时 Agent 整理 #${nextIndex}`,
          enabled: true,
          kind: "agent-compact",
          intervalHours: 24,
          provider: "auto",
          model: "",
        };
        return { ...cur, schedules: [...cur.schedules, newTask] };
      },
      { successMessage: "已新增定时整理任务" },
    );
  };

  const handleDeleteSchedule = (scheduleId: string) => {
    enqueuePluginMutation(
      (cur) => ({
        ...cur,
        schedules: cur.schedules.filter((item) => item.id !== scheduleId),
      }),
      {
        successMessage: "已删除定时整理任务",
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

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 18,
      }}
    >
      <SettingsSection title="基础行为（纯本地存储）">
        <SettingsCard>
          <SettingsSwitch
            label="启用共享记忆"
            hint="向 Paseo 内的主 Agent 与 Subagent 提供共享记忆读写能力"
            value={storeSettings.enabled}
            disabled={savingAny}
            onValueChange={(enabled) => storeSettingsMutation.mutate({ enabled })}
          />
          <SettingsSwitch
            label="自动实时沉淀与整理记忆"
            hint="开启后直接由当前对话的主 Agent 在对话中实时自整理长期偏好、规范与决策（零额外后台调用，同时保留“请记住”显式口令兜底）；关闭后仅响应手动保存"
            value={storeSettings.autoExtract}
            disabled={savingAny}
            onValueChange={(autoExtract) => storeSettingsMutation.mutate({ autoExtract })}
          />
          <SettingsSwitch
            label="Workspace 归档时自动晋升决策"
            hint="归档工作区时，将显式/高价值协作记忆晋升至所属 Project，其余临时记忆自动过期"
            value={pluginValues.promoteWorkspaceOnArchive}
            disabled={savingAny}
            onValueChange={(promoteWorkspaceOnArchive) =>
              void savePluginPatch({ promoteWorkspaceOnArchive })
            }
          />
          <SettingsSwitch
            label="在对话时间线显示自动沉淀提示"
            hint="自动沉淀出新记忆时在时间线插入轻量提示卡片"
            value={pluginValues.showTimelineNotices}
            disabled={savingAny}
            onValueChange={(showTimelineNotices) =>
              void savePluginPatch({ showTimelineNotices })
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="多定时整理任务（独立配置周期 / Agent / 模型）"
        trailing={
          <ActionButton
            label="新增定时任务"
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
                  暂未配置定时整理任务
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  点击右上角「新增定时任务」，即可按时间与被查询频次定期做多维 LRU 淘汰，或指定特定 Agent 与模型定期合并冗余记忆。
                </Text>
              </View>
            </SettingsCard>
          ) : (
            pluginValues.schedules.map((sched, idx) => {
              const status = statusById[sched.id];
              const isRunning = Boolean(status?.running) ||
                (runScheduleMutation.isPending && runScheduleMutation.variables === sched.id);

              const intervalStr = String(sched.intervalHours);
              const intervalOptions = SCHEDULE_INTERVAL_OPTIONS.some(
                (o) => o.value === intervalStr,
              )
                ? SCHEDULE_INTERVAL_OPTIONS
                : [
                    ...SCHEDULE_INTERVAL_OPTIONS,
                    { label: `每 ${intervalStr} 小时`, value: intervalStr },
                  ];

              const providerValue = sched.provider || "auto";
              const providerOptions = [
                { label: "自动选用当前就绪 Agent (auto)", value: "auto" },
                ...hostProviders.map((p) => ({ label: p.label, value: p.id })),
                ...(providerValue !== "auto" &&
                !hostProviders.some((p) => p.id === providerValue)
                  ? [{ label: `${providerValue} (已保存)`, value: providerValue }]
                  : []),
              ];

              const fetchedModels =
                providerValue !== "auto" ? (modelsByProvider[providerValue] ?? []) : [];
              const defaultModelObj = fetchedModels.find((m) => m.isDefault);
              const defaultModelLabel =
                providerValue === "auto"
                  ? "跟随所选 Agent 的默认模型"
                  : defaultModelObj
                    ? `使用默认模型（${defaultModelObj.label}）`
                    : "使用该 Agent 的默认模型";

              const modelValue = sched.model || "";
              const modelOptions = [
                { label: defaultModelLabel, value: "" },
                ...fetchedModels.map((m) => ({
                  label: m.isDefault ? `${m.label} · 默认` : m.label,
                  value: m.id,
                })),
                ...(modelValue && !fetchedModels.some((m) => m.id === modelValue)
                  ? [{ label: `${modelValue} (自定义/已保存)`, value: modelValue }]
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
                      <Badge label={`定时 #${idx + 1}`} tone="accent" theme={theme} />
                      <Badge
                        label={
                          sched.kind === "agent-compact"
                            ? "Agent 智能合并 + LRU/GC"
                            : "纯本地 LRU 淘汰 + 磁盘 GC"
                        }
                        theme={theme}
                      />
                      <Badge
                        label={isRunning ? "执行中..." : sched.enabled ? "已启用" : "已暂停"}
                        tone={isRunning ? "accent" : sched.enabled ? "success" : "muted"}
                        theme={theme}
                      />
                    </View>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <ActionButton
                        label={isRunning ? "执行中..." : "立即执行"}
                        icon="Play"
                        tone="primary"
                        disabled={isRunning || savingAny}
                        theme={theme}
                        onPress={() => runScheduleMutation.mutate(sched.id)}
                      />
                      <ActionButton
                        label="删除"
                        icon="Trash2"
                        tone="danger"
                        disabled={isRunning || savingAny}
                        theme={theme}
                        onPress={() => handleDeleteSchedule(sched.id)}
                      />
                    </View>
                  </View>

                  <SettingsRow label="任务名称" hint="用于区分不同的周期性记忆维护计划">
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
                            "任务名称已更新",
                            clearDraftIfUnchanged,
                          );
                        } else {
                          clearDraftIfUnchanged();
                        }
                      }}
                      placeholder="输入定时任务名称"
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
                    label="启用此定时任务"
                    hint="开启后由 Paseo 本地守护进程按设定周期自动调度运行"
                    value={sched.enabled}
                    disabled={savingAny}
                    onValueChange={(enabled) =>
                      updateScheduleAt(
                        sched.id,
                        { enabled },
                        enabled ? "已启用定时任务" : "已暂停定时任务",
                      )
                    }
                  />

                  <SettingsSelect<MemoryScheduleKind>
                    label="整理动作"
                    hint={
                      sched.kind === "agent-compact"
                        ? "先唤醒下方指定的 Agent 与模型合并同作用域重复/碎片记忆（保留累计查询次数），再执行多维 LRU 淘汰与物理清理"
                        : "不调用任何大模型，纯本地按「时间 × 被查询频次 × 重要度 × 反馈」执行多维 LRU 淘汰并物理清扫历史残留文件"
                    }
                    value={sched.kind}
                    options={[
                      {
                        label: "纯本地多维 LRU 淘汰 + 物理 GC（零模型调用）",
                        value: "lru-gc",
                      },
                      {
                        label: "指定 Agent 智能合并去重 + 多维 LRU / GC",
                        value: "agent-compact",
                      },
                    ]}
                    disabled={savingAny}
                    onValueChange={(kind) =>
                      updateScheduleAt(sched.id, { kind }, "定时任务类型已更新")
                    }
                  />

                  <SettingsSelect
                    label="执行周期"
                    hint="距离上次整理超过该时长时，也会在守护进程启动后自动补跑"
                    value={intervalStr}
                    options={intervalOptions}
                    disabled={savingAny}
                    onValueChange={(val) =>
                      updateScheduleAt(
                        sched.id,
                        { intervalHours: Math.max(1, Number(val) || 24) },
                        "执行周期已更新",
                      )
                    }
                  />

                  {sched.kind === "agent-compact" ? (
                    <>
                      <SettingsSelect
                        label="执行 Agent（Provider）"
                        hint="选择由本机 Paseo 已接入的哪一个 Agent Provider 负责后台合并（隐藏运行、完成后自动归档）"
                        value={providerValue}
                        options={providerOptions}
                        disabled={savingAny}
                        onValueChange={(provider) =>
                          updateScheduleAt(
                            sched.id,
                            { provider, model: "" },
                            `已切换执行 Agent 为 ${provider}`,
                          )
                        }
                      />
                      <SettingsSelect
                        label="执行模型（Model）"
                        hint={
                          providerValue === "auto"
                            ? "先在上方指定具体的 Agent Provider（例如 antigravity 或 codex），即可精确选择其旗下的轻量/主力模型"
                            : "可为定时整理单独挑选更快或更省额度的模型（如 Flash / Mini 模型）"
                        }
                        value={modelValue}
                        options={modelOptions}
                        disabled={savingAny || providerValue === "auto"}
                        onValueChange={(model) =>
                          updateScheduleAt(
                            sched.id,
                            { model },
                            model ? `已指定模型 ${model}` : "已恢复使用默认模型",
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
                          上次运行: {new Date(status.lastRunAt).toLocaleString()}
                        </Text>
                      ) : null}
                      {status.lastSummary ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          最近结果: {status.lastSummary}
                        </Text>
                      ) : null}
                      {status.lastError ? (
                        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                          执行报错: {status.lastError}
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

      <SettingsSection title="LRU 容量水位线、物理清理与本地加密">
        <SettingsCard>
          <SettingsSelect
            label="自动记忆闲置过期天数"
            hint="按「最后活跃时间 = max(更新时间, 最后被查询/读取时间)」计算；经常被检索命中的记忆会自动续期，显式保存的记忆不因闲置过期"
            value={String(storeSettings.retentionDays)}
            options={[
              { label: "永不因闲置过期", value: "0" },
              { label: "30 天未查询则过期", value: "30" },
              { label: "90 天未查询则过期（推荐）", value: "90" },
              { label: "180 天未查询则过期", value: "180" },
              { label: "365 天未查询则过期", value: "365" },
            ]}
            disabled={savingAny}
            onValueChange={(val) =>
              storeSettingsMutation.mutate({ retentionDays: Number(val) })
            }
          />
          <SettingsSelect
            label="活跃记忆容量上限（多维加权 LRU 水位线）"
            hint="当生效记忆总数超过此上限时，综合「被查询次数、最近访问时间、显式/自动来源、有用反馈、重要度」淘汰最低分条目，防止无限膨胀"
            value={String(storeSettings.maxActiveMemories)}
            options={[
              { label: "100 条（精简）", value: "100" },
              { label: "300 条（推荐）", value: "300" },
              { label: "500 条", value: "500" },
              { label: "1000 条", value: "1000" },
              { label: "2000 条（大容量）", value: "2000" },
            ]}
            disabled={savingAny}
            onValueChange={(val) =>
              storeSettingsMutation.mutate({ maxActiveMemories: Number(val) })
            }
          />
          <SettingsSelect
            label="历史/过期条目物理清理宽限天数（磁盘 GC）"
            hint="已过期、被替代或被标为错误的条目超过宽限期后，彻底从磁盘删除对应 .md 文件与 catalog 记录"
            value={String(storeSettings.inactiveGraceDays)}
            options={[
              { label: "立即物理清理（0 天）", value: "0" },
              { label: "保留 7 天后物理删除", value: "7" },
              { label: "保留 30 天后物理删除（推荐）", value: "30" },
              { label: "保留 90 天后物理删除", value: "90" },
            ]}
            disabled={savingAny}
            onValueChange={(val) =>
              storeSettingsMutation.mutate({ inactiveGraceDays: Number(val) })
            }
          />
          <SettingsSwitch
            label="AES-256-GCM 静态加密"
            hint="开启后，目录、总览与所有细节正文均使用本机 content.key 加密落盘，并清扫遗留明文索引（卸载重装插件不会重置此状态）"
            value={storeSettings.encryptAtRest}
            disabled={savingAny}
            onValueChange={(encryptAtRest) => storeSettingsMutation.mutate({ encryptAtRest })}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
