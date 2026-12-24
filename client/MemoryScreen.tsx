import {
  type PluginScreenProps,
  useRpc,
  useSubscription,
  useTranslation,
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
  formatCategoryLabel,
  MEMORY_CATEGORY_VALUES,
  MemoryCard,
  MemoryEditorModal,
  type MemoryEditorValue,
} from "./components";
import { memoryTranslations } from "./i18n";

type ScopeFilter = "all" | "global" | "project" | "workspace" | "assistant";
type CategoryFilter = "all" | MemoryCategory;

export function MemoryScreen({ theme, layout, host }: PluginScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { t } = useTranslation(memoryTranslations);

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
          hostOnly: value.hostOnly,
          appliesToHostId: value.appliesToHostId,
        });
      } else {
        await createMemory({
          title: value.title,
          content: value.content,
          category: value.category,
          keywords: value.keywords,
          scope: value.scope,
          hostOnly: value.hostOnly,
          ...(value.appliesToHostId ? { appliesToHostId: value.appliesToHostId } : {}),
          origin: "explicit",
          sourceAgentId: "user-ui",
        });
      }
    },
    onSuccess: () => {
      setEditorOpen(false);
      setEditingDetail(null);
      invalidateAll();
      toast.show(t("screen.toastSaved"), { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteMemories({ ids: [id] }),
    onSuccess: () => {
      invalidateAll();
      toast.show(t("screen.toastDeleted"), { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const feedbackMutation = useMutation({
    mutationFn: ({ id, value }: { id: string; value: "helpful" | "unhelpful" | "outdated" | "incorrect" }) =>
      feedbackMemory({ id, value }),
    onSuccess: () => {
      invalidateAll();
      toast.show(t("screen.toastFeedback"), { variant: "success" });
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
      toast.show(t("screen.toastSummarySaved"), { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const consolidateMutation = useMutation({
    mutationFn: () => consolidateMemories({}),
    onSuccess: (res) => {
      invalidateAll();
      toast.show(
        t("screen.toastConsolidated", {
          expired: res.expiredCount,
          evicted: res.evictedCount,
          purged: res.purgedCount,
        }),
        { variant: "info" },
      );
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const state = stateQuery.data;
  const items = listQuery.data?.items ?? [];

  const scopeFilters: readonly { value: ScopeFilter; label: string }[] = useMemo(
    () => [
      { value: "all", label: t("common.all") },
      { value: "global", label: t("scope.global") },
      { value: "project", label: t("scope.project") },
      { value: "workspace", label: t("scope.workspace") },
    ],
    [t],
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
            {t("plugin.screenTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("screen.subtitle", { path: state?.rootPath ?? "~/.personal-memory" })}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ActionButton
            label={showSummaryEditor ? t("screen.hideSummary") : t("screen.editSummary")}
            icon="BookOpen"
            theme={theme}
            onPress={() => setShowSummaryEditor((v) => !v)}
          />
          <ActionButton
            label={t("screen.consolidate")}
            icon="RefreshCw"
            disabled={consolidateMutation.isPending}
            theme={theme}
            onPress={() => consolidateMutation.mutate()}
          />
          <ActionButton
            label={t("screen.addMemory")}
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
          <Badge
            label={t("screen.statActive", { count: state.statusCounts.active })}
            tone="success"
            theme={theme}
          />
          <Badge
            label={t("screen.statSuperseded", { count: state.statusCounts.superseded })}
            theme={theme}
          />
          <Badge
            label={t("screen.statExpired", { count: state.statusCounts.expired })}
            tone="warning"
            theme={theme}
          />
          <Badge
            label={
              state.settings.encryptAtRest
                ? t("screen.statEncrypted")
                : t("screen.statPlaintext")
            }
            tone={state.settings.encryptAtRest ? "accent" : "muted"}
            theme={theme}
          />
          <Badge
            label={
              state.settings.autoExtract ? t("screen.statAutoOn") : t("screen.statAutoOff")
            }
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
            {t("screen.summaryTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("screen.summaryHint")}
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
            placeholder={t("screen.summaryPlaceholder")}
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
              label={summaryMutation.isPending ? t("common.saving") : t("screen.saveSummary")}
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
          placeholder={t("screen.searchPlaceholder")}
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
            label={includeInactive ? t("screen.hideInactive") : t("screen.showInactive")}
            tone={includeInactive ? "primary" : "default"}
            theme={theme}
            onPress={() => setIncludeInactive((v) => !v)}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <ActionButton
            label={t("screen.allCategories")}
            tone={categoryFilter === "all" ? "primary" : "default"}
            theme={theme}
            onPress={() => setCategoryFilter("all")}
          />
          {MEMORY_CATEGORY_VALUES.map((item) => (
            <ActionButton
              key={item}
              label={formatCategoryLabel(item, t)}
              tone={categoryFilter === item ? "primary" : "default"}
              theme={theme}
              onPress={() => setCategoryFilter(item)}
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
              {t("screen.loadError", {
                error:
                  listQuery.error instanceof Error
                    ? listQuery.error.message
                    : String(listQuery.error),
              })}
            </Text>
            <ActionButton
              label={t("common.retry")}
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
              {t("screen.emptyTitle")}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
              {t("screen.emptyHint")}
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
        memoryHostId={stateQuery.data?.hostId}
        theme={theme}
        submitting={saveMutation.isPending}
        onSubmit={(value) => saveMutation.mutate(value)}
      />
    </ScrollView>
  );
}
