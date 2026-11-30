import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useSubscription,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  getStateRpc,
  memoryChangesSubscription,
  testExtractorRpc,
  updateStoreSettingsRpc,
} from "../shared/contracts";
import {
  isValidClientLoopbackExtractorUrl,
  personalMemorySettings,
  type PersonalMemoryPluginSettings,
} from "../shared/settings";

export function MemorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const pluginSettings = useSettings(personalMemorySettings);
  const toast = useToast();
  const queryClient = useQueryClient();

  const getState = useRpc(getStateRpc);
  const updateStoreSettings = useRpc(updateStoreSettingsRpc);
  const testExtractor = useRpc(testExtractorRpc);

  const [extractorModeDraft, setExtractorModeDraft] = useState<
    "heuristic" | "openai-compatible"
  >("heuristic");
  const [baseUrlDraft, setBaseUrlDraft] = useState("http://127.0.0.1:3425/v1");
  const [modelDraft, setModelDraft] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [draftDirty, setDraftDirty] = useState(false);

  const baseUrlInputRef = useRef<SettingsInputHandle>(null);
  const modelInputRef = useRef<SettingsInputHandle>(null);
  const apiKeyInputRef = useRef<SettingsInputHandle>(null);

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

  useEffect(() => {
    if (pluginSettings.status === "ready" && !draftDirty) {
      setExtractorModeDraft(pluginSettings.values.extractorMode);
      setBaseUrlDraft(pluginSettings.values.extractorBaseUrl);
      setModelDraft(pluginSettings.values.extractorModel);
      setApiKeyDraft(pluginSettings.values.extractorApiKey);
      baseUrlInputRef.current?.replaceText(pluginSettings.values.extractorBaseUrl);
      modelInputRef.current?.replaceText(pluginSettings.values.extractorModel);
      apiKeyInputRef.current?.replaceText(pluginSettings.values.extractorApiKey);
    }
  }, [pluginSettings, draftDirty]);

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

  const testMutation = useMutation({
    mutationFn: (input: { baseUrl: string; apiKey: string; model: string }) =>
      testExtractor(input),
    onSuccess: (res) => {
      toast.show(res.message, { variant: res.ok ? "success" : "error" });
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

  const savePluginPatch = async (patch: Partial<PersonalMemoryPluginSettings>) => {
    const ok = await pluginSettings.save({ ...pluginValues, ...patch }, pluginSettings.revision);
    if (!ok && pluginSettings.saveError) {
      toast.error(pluginSettings.saveError);
    }
  };

  const handleSaveExtractorConfig = async () => {
    const cleanUrl = baseUrlDraft.trim();
    const cleanModel = modelDraft.trim();
    const cleanKey = apiKeyDraft.trim();

    if (extractorModeDraft === "openai-compatible") {
      if (!isValidClientLoopbackExtractorUrl(cleanUrl)) {
        toast.error(
          "Base URL 必须是严格的本机环回地址（127.x.x.x / localhost / [::1]），且不能包含查询参数、片段或账号密码。",
        );
        return;
      }
      if (!cleanModel) {
        toast.error("开启本机网关模式时必须填写非空 Model ID。");
        return;
      }
    }

    const ok = await pluginSettings.save(
      {
        ...pluginValues,
        extractorMode: extractorModeDraft,
        extractorBaseUrl: cleanUrl,
        extractorModel: cleanModel,
        extractorApiKey: cleanKey,
      },
      pluginSettings.revision,
    );
    if (ok) {
      setDraftDirty(false);
      toast.show("提取器配置已保存生效", { variant: "success" });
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
            label="主 Agent 轮后自动提取"
            hint="仅对主 Agent 对话生效；Subagent 通过 memory_save 工具按需主动写入"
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
            label="在对话时间线显示自动提取提示"
            hint="主 Agent 轮后自动提取出新记忆时在时间线插入轻量提示（手动执行 /memory 命令在开启模式下记录时间线，只读/关闭模式下以弹窗提示展示）"
            value={pluginValues.showTimelineNotices}
            disabled={savingAny}
            onValueChange={(showTimelineNotices) =>
              void savePluginPatch({ showTimelineNotices })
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

      <SettingsSection title="提取引擎（严格本机环回）">
        <SettingsCard>
          <SettingsSelect
            label="提取模式"
            hint="默认本地启发式完全零请求；可选连接本机环回网关（直连 127.x.x.x / ::1，禁代理与重定向）"
            value={extractorModeDraft}
            options={[
              { label: "本地启发式（纯离线零请求）", value: "heuristic" },
              { label: "本机 OpenAI Compatible 网关（仅限环回）", value: "openai-compatible" },
            ]}
            disabled={savingAny}
            onValueChange={(val) => {
              setExtractorModeDraft(val);
              setDraftDirty(true);
            }}
          />
          {extractorModeDraft === "openai-compatible" ? (
            <>
              <SettingsInput
                ref={baseUrlInputRef}
                label="本机 Base URL"
                hint="仅允许 http://127.0.0.1:... / localhost / [::1]，不含查询参数或片段"
                initialValue={baseUrlDraft}
                placeholder="http://127.0.0.1:3425/v1"
                disabled={savingAny}
                onChangeText={(text) => {
                  setBaseUrlDraft(text);
                  setDraftDirty(true);
                }}
              />
              <SettingsInput
                ref={modelInputRef}
                label="Model ID（必填）"
                hint="用于提取结构化记忆的本机网关模型标识"
                initialValue={modelDraft}
                placeholder="填写本机网关模型 ID"
                disabled={savingAny}
                onChangeText={(text) => {
                  setModelDraft(text);
                  setDraftDirty(true);
                }}
              />
              <SettingsInput
                ref={apiKeyInputRef}
                label="API Key（可选）"
                hint="本机免鉴权网关可留空"
                initialValue={apiKeyDraft}
                placeholder="留空或填写 Bearer Token"
                secureTextEntry
                disabled={savingAny}
                onChangeText={(text) => {
                  setApiKeyDraft(text);
                  setDraftDirty(true);
                }}
              />
              <SettingsAction
                label="连通性测试"
                hint="向本机环回端点发送最小测试请求以验证配置"
                actionLabel={testMutation.isPending ? "测试中..." : "测试连通性"}
                disabled={testMutation.isPending}
                onPress={() =>
                  testMutation.mutate({
                    baseUrl: baseUrlDraft,
                    apiKey: apiKeyDraft,
                    model: modelDraft,
                  })
                }
              />
            </>
          ) : null}
          <SettingsAction
            label="应用提取引擎配置"
            hint={draftDirty ? "有未保存的提取引擎修改" : "提取引擎配置已同步"}
            actionLabel={pluginSettings.saving ? "保存中..." : "保存配置"}
            disabled={savingAny || !draftDirty}
            onPress={() => void handleSaveExtractorConfig()}
          />
        </SettingsCard>
      </SettingsSection>

      {pluginSettings.saveError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          保存失败: {pluginSettings.saveError}
        </Text>
      ) : null}
    </ScrollView>
  );
}
