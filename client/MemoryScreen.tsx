import {
  type PluginScreenProps,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  consolidateMemoriesRpc,
  createMemoryRpc,
  deleteMemoriesRpc,
  editMemoryRpc,
  feedbackMemoryRpc,
  getStateRpc,
  memoryChangesSubscription,
  searchMemoriesRpc,
  updateSummaryRpc,
} from "../shared/contracts";
import type { MemoryCategory, MemoryDetail } from "../shared/memory-types";
import {
  ActionButton,
  Badge,
  MEMORY_CATEGORIES,
  MemoryCard,
  MemoryEditorModal,
  type MemoryEditorValue,
} from "./components";

type ScopeFilter = "all" | "global" | "project" | "workspace" | "assistant";
type CategoryFilter = "all" | MemoryCategory;

export function MemoryScreen({ theme, layout, host }: PluginScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();

  const getState = useRpc(getStateRpc);
  const searchMemories = useRpc(searchMemoriesRpc);
  const createMemory = useRpc(createMemoryRpc);
  const editMemory = useRpc(editMemoryRpc);
  const deleteMemories = useRpc(deleteMemoriesRpc);
  const feedbackMemory = useRpc(feedbackMemoryRpc);
  const updateSummary = useRpc(updateSummaryRpc);
  const consolidateMemories = useRpc(consolidateMemoriesRpc);

  const [queryText, setQueryText] = useState("");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [includeInactive, setIncludeInactive] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingDetail, setEditingDetail] = useState<MemoryDetail | null>(null);
  const [summaryDraft, setSummaryDraft] = useState("");
  const summaryDraftRef = useRef("");
  const [summaryDirty, setSummaryDirty] = useState(false);
  const [showSummaryEditor, setShowSummaryEditor] = useState(false);

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["personal-memory"] });
  };

  const subState = useSubscription(memoryChangesSubscription, {}, () => {
    invalidateAll();
  });

  useEffect(() => {
    if (subState.status === "live") {
      invalidateAll();
    }
  }, [subState.status]);

  const stateQuery = useQuery({
    queryKey: ["personal-memory", "state"],
    queryFn: () => getState({}),
  });

  const listQuery = useQuery({
    queryKey: [
      "personal-memory",
      "search",
      queryText,
      scopeFilter,
      categoryFilter,
      includeInactive,
    ],
    queryFn: () =>
      searchMemories({
        query: queryText,
        scopeType: scopeFilter,
        category: categoryFilter,
        includeInactive,
      }),
  });

  useEffect(() => {
    if (stateQuery.data && !summaryDirty) {
      setSummaryDraft(stateQuery.data.summary);
      summaryDraftRef.current = stateQuery.data.summary;
    }
  }, [stateQuery.data, summaryDirty]);

  const saveMutation = useMutation({
    mutationFn: async (value: MemoryEditorValue) => {
      if (value.id) {
        await editMemory({
          id: value.id,
          title: value.title,
          content: value.content,
          category: value.category,
          keywords: value.keywords,
          scope: value.scope,
        });
      } else {
        await createMemory({
          title: value.title,
          content: value.content,
          category: value.category,
          keywords: value.keywords,
          scope: value.scope,
          origin: "explicit",
          sourceAgentId: "user-ui",
        });
      }
    },
    onSuccess: () => {
      setEditorOpen(false);
      setEditingDetail(null);
      invalidateAll();
      toast.show("记忆已保存", { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteMemories({ ids: [id] }),
    onSuccess: () => {
      invalidateAll();
      toast.show("已删除记忆", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const feedbackMutation = useMutation({
    mutationFn: ({ id, value }: { id: string; value: "helpful" | "unhelpful" | "outdated" | "incorrect" }) =>
      feedbackMemory({ id, value }),
    onSuccess: () => {
      invalidateAll();
      toast.show("已更新反馈", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const summaryMutation = useMutation({
    mutationFn: async (submittedSummary: string) => {
      const updatedState = await updateSummary({ summary: submittedSummary });
      return { submittedSummary, updatedState };
    },
    onSuccess: ({ submittedSummary, updatedState }) => {
      // Seed cache immediately BEFORE clearing dirty flag so the effect never reverts to stale pre-save text!
      queryClient.setQueryData(["personal-memory", "state"], updatedState);
      if (summaryDraftRef.current === submittedSummary) {
        setSummaryDirty(false);
      }
      invalidateAll();
      toast.show("全局总览已保存", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const consolidateMutation = useMutation({
    mutationFn: () => consolidateMemories({}),
    onSuccess: (res) => {
      invalidateAll();
      toast.show(
        `整理完成：闲置过期 ${res.expiredCount} 条 · LRU 淘汰 ${res.evictedCount} 条 · 物理清理 ${res.purgedCount} 条`,
        { variant: "info" },
      );
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const state = stateQuery.data;
  const items = listQuery.data?.items ?? [];

  const scopeFilters: readonly { value: ScopeFilter; label: string }[] = useMemo(
    () => [
      { value: "all", label: "全部" },
      { value: "global", label: "全局" },
      { value: "project", label: "项目" },
      { value: "workspace", label: "工作区" },
    ],
    [],
  );

  if (stateQuery.isLoading && !state) {
    return <Loading />;
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 16,
      }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 10,
        }}
      >
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: layout.compact ? 20 : 24, fontWeight: "700" }}>
            Personal Memory
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            纯本地多 Agent 共享记忆 · 存储目录 {state?.rootPath ?? "~/.personal-memory"}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ActionButton
            label={showSummaryEditor ? "收起个人说明书" : "编辑个人说明书"}
            icon="BookOpen"
            theme={theme}
            onPress={() => setShowSummaryEditor((v) => !v)}
          />
          <ActionButton
            label="LRU 整理清理"
            icon="RefreshCw"
            disabled={consolidateMutation.isPending}
            theme={theme}
            onPress={() => consolidateMutation.mutate()}
          />
          <ActionButton
            label="新增记忆"
            icon="Plus"
            tone="primary"
            theme={theme}
            onPress={() => {
              setEditingDetail(null);
              setEditorOpen(true);
            }}
          />
        </View>
      </View>

      {/* Stats */}
      {state ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Badge label={`生效中: ${state.statusCounts.active}`} tone="success" theme={theme} />
          <Badge label={`已修订: ${state.statusCounts.superseded}`} theme={theme} />
          <Badge label={`已过期: ${state.statusCounts.expired}`} tone="warning" theme={theme} />
          <Badge
            label={state.settings.encryptAtRest ? "AES-256-GCM 静态加密" : "本地明文 Markdown"}
            tone={state.settings.encryptAtRest ? "accent" : "muted"}
            theme={theme}
          />
          <Badge
            label={state.settings.autoExtract ? "主 Agent 自动提取: 开" : "自动提取: 关"}
            theme={theme}
          />
        </View>
      ) : null}

      {/* Editable summary.md */}
      {showSummaryEditor ? (
        <View
          style={{
            padding: 14,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 10,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            个人说明书（summary.md）
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            所有主 Agent 与 Subagent 在需要了解你的长期背景与通用习惯时，可两跳按需查阅此总览。
          </Text>
          <TextInput
            value={summaryDraft}
            onChangeText={(text) => {
              setSummaryDraft(text);
              summaryDraftRef.current = text;
              setSummaryDirty(true);
            }}
            multiline
            numberOfLines={6}
            placeholder="写下你的技术栈偏好、回复习惯、通用约束等..."
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              color: theme.colors.foreground,
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              minHeight: 110,
              fontSize: 13,
              textAlignVertical: "top",
            }}
          />
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <ActionButton
              label={summaryMutation.isPending ? "保存中..." : "保存总览"}
              tone="primary"
              disabled={!summaryDirty || summaryMutation.isPending}
              theme={theme}
              onPress={() => summaryMutation.mutate(summaryDraft)}
            />
          </View>
        </View>
      ) : null}

      {/* Search & Filters */}
      <View style={{ gap: 10 }}>
        <TextInput
          value={queryText}
          onChangeText={setQueryText}
          placeholder="搜索记忆标题、关键词或正文..."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            color: theme.colors.foreground,
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            fontSize: 13,
          }}
        />

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {scopeFilters.map((item) => (
            <ActionButton
              key={item.value}
              label={item.label}
              tone={scopeFilter === item.value ? "primary" : "default"}
              theme={theme}
              onPress={() => setScopeFilter(item.value)}
            />
          ))}
          <ActionButton
            label={includeInactive ? "隐藏历史/过期" : "显示历史/过期"}
            tone={includeInactive ? "primary" : "default"}
            theme={theme}
            onPress={() => setIncludeInactive((v) => !v)}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <ActionButton
            label="全部分类"
            tone={categoryFilter === "all" ? "primary" : "default"}
            theme={theme}
            onPress={() => setCategoryFilter("all")}
          />
          {MEMORY_CATEGORIES.map((item) => (
            <ActionButton
              key={item.value}
              label={item.label}
              tone={categoryFilter === item.value ? "primary" : "default"}
              theme={theme}
              onPress={() => setCategoryFilter(item.value)}
            />
          ))}
        </View>
      </View>

      {/* Memory List */}
      <View style={{ gap: 10 }}>
        {listQuery.isError ? (
          <View
            style={{
              padding: 20,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
              加载记忆失败: {listQuery.error instanceof Error ? listQuery.error.message : String(listQuery.error)}
            </Text>
            <ActionButton
              label="重试"
              icon="RefreshCw"
              theme={theme}
              onPress={() => void listQuery.refetch()}
            />
          </View>
        ) : items.length === 0 ? (
          <View
            style={{
              padding: 24,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              暂无匹配的记忆
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
              主 Agent 完成对话后会自动提取，Subagent 可通过 memory_save 主动共享，或点击右上角手动新增。
            </Text>
          </View>
        ) : (
          items.map((detail) => (
            <MemoryCard
              key={detail.id}
              detail={detail}
              theme={theme}
              compact={layout.compact}
              onEdit={(item) => {
                setEditingDetail(item);
                setEditorOpen(true);
              }}
              onDelete={(id) => deleteMutation.mutate(id)}
              onFeedback={(id, value) => feedbackMutation.mutate({ id, value })}
            />
          ))
        )}
      </View>

      <MemoryEditorModal
        open={editorOpen}
        onOpenChange={setEditorOpen}
        initial={editingDetail}
        defaultScope={{ type: "global" }}
        hostId={host.id}
        theme={theme}
        submitting={saveMutation.isPending}
        onSubmit={(value) => saveMutation.mutate(value)}
      />
    </ScrollView>
  );
}
