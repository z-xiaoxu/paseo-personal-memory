import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useSubscription,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { Text, View } from "react-native";
import {
  getStateRpc,
  memoryChangesSubscription,
  updateStoreSettingsRpc,
} from "../shared/contracts";
import {
  personalMemorySettings,
  type MemoryOrganizerMode,
  type PersonalMemoryPluginSettings,
} from "../shared/settings";

export function MemorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const pluginSettings = useSettings(personalMemorySettings);
  const toast = useToast();
  const queryClient = useQueryClient();

  const getState = useRpc(getStateRpc);
  const updateStoreSettings = useRpc(updateStoreSettingsRpc);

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
  const storeSettings = storeStateQuery.data.settings;
  const savingAny = pluginSettings.saving || storeSettingsMutation.isPending;

  const savePluginPatch = async (
    patch: Partial<PersonalMemoryPluginSettings>,
    successMessage?: string,
  ) => {
    const ok = await pluginSettings.save({ ...pluginValues, ...patch }, pluginSettings.revision);
    if (!ok && pluginSettings.saveError) {
      toast.error(pluginSettings.saveError);
      return;
    }
    if (ok && successMessage) {
      toast.show(successMessage, { variant: "success" });
    }
  };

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
            label="自动整理与沉淀记忆"
            hint="允许主 Agent 在自然对话中自动提炼长期偏好、规范与决策；关闭后仅响应手动保存"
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
            hint="后台自动沉淀出新记忆时在时间线插入轻量提示卡片"
            value={pluginValues.showTimelineNotices}
            disabled={savingAny}
            onValueChange={(showTimelineNotices) =>
              void savePluginPatch({ showTimelineNotices })
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="记忆整理方式（直接复用当前对话 Agent 能力）">
        <SettingsCard>
          <SettingsSelect<MemoryOrganizerMode>
            label="整理模式"
            hint={
              pluginValues.extractorMode === "agent-background"
                ? "主 Agent 对话中可随时保存，且每轮结束后再用当前同款 Agent Provider 拉起隐藏后台会话做异步归纳与修订（完成后自动归档，会多一次该 Provider 调用）"
                : "直接由当前对话的主 Agent 实时判断是否需要调用 memory_save 整理记忆，零额外后台调用，同时保留“请记住”显式口令兜底"
            }
            value={pluginValues.extractorMode}
            options={[
              { label: "当前对话 Agent 实时自整理（推荐，零额外调用）", value: "agent-inline" },
              { label: "后台同款 Agent 轮后异步整理（深度归纳）", value: "agent-background" },
            ]}
            disabled={savingAny}
            onValueChange={(extractorMode) =>
              void savePluginPatch({ extractorMode }, "记忆整理模式已更新")
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="隐私与本地加密（直接持久化于本地记忆库）">
        <SettingsCard>
          <SettingsSwitch
            label="AES-256-GCM 静态加密"
            hint="开启后，目录、总览与所有细节正文均使用本机 content.key 加密落盘，并清扫遗留明文索引（卸载重装插件不会重置此状态）"
            value={storeSettings.encryptAtRest}
            disabled={savingAny}
            onValueChange={(encryptAtRest) => storeSettingsMutation.mutate({ encryptAtRest })}
          />
          <SettingsSelect
            label="自动记忆保留天数"
            hint="整理过期记忆时对自动提取条目生效，显式保存的记忆永不过期"
            value={String(storeSettings.retentionDays)}
            options={[
              { label: "永不过期", value: "0" },
              { label: "30 天", value: "30" },
              { label: "90 天", value: "90" },
              { label: "180 天", value: "180" },
              { label: "365 天", value: "365" },
            ]}
            disabled={savingAny}
            onValueChange={(val) =>
              storeSettingsMutation.mutate({ retentionDays: Number(val) })
            }
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
