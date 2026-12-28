import {
  type PluginWorkspacePanelProps,
  useRpc,
  useSubscription,
  useTranslation,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  createMemoryRpc,
  deleteMemoriesRpc,
  editMemoryRpc,
  feedbackMemoryRpc,
  getWorkspaceMemoriesRpc,
  memoryChangesSubscription,
  promoteMemoryRpc,
} from "../shared/contracts";
import type { MemoryDetail } from "../shared/memory-types";
import {
  ActionButton,
  Badge,
  MemoryCard,
  MemoryEditorModal,
  type MemoryEditorValue,
} from "./components";
import { memoryTranslations } from "./i18n";

export function WorkspaceMemoryPanel({
  theme,
  layout,
  host,
  workspaceId,
}: PluginWorkspacePanelProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { t } = useTranslation(memoryTranslations);

  const workspace = useWorkspace(workspaceId, (ws) => ({
    name: ws.name,
    projectId: ws.projectId,
    projectDisplayName: ws.projectDisplayName,
  }));

  const getWorkspaceMemories = useRpc(getWorkspaceMemoriesRpc);
  const createMemory = useRpc(createMemoryRpc);
  const editMemory = useRpc(editMemoryRpc);
  const deleteMemories = useRpc(deleteMemoriesRpc);
  const feedbackMemory = useRpc(feedbackMemoryRpc);
  const promoteMemory = useRpc(promoteMemoryRpc);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingDetail, setEditingDetail] = useState<MemoryDetail | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["personal-memory"] });
  };

  const subState = useSubscription(memoryChangesSubscription, {}, () => {
    invalidate();
  });

  useEffect(() => {
    if (subState.status === "live") {
      invalidate();
    }
  }, [subState.status]);

  const wsQuery = useQuery({
    queryKey: ["personal-memory", "workspace", workspaceId],
    queryFn: () => getWorkspaceMemories({ workspaceId }),
  });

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
          sourceAgentId: "workspace-panel",
        });
      }
    },
    onSuccess: () => {
      setEditorOpen(false);
      setEditingDetail(null);
      invalidate();
      toast.show(t("workspace.toastSaved"), { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const promoteMutation = useMutation({
    mutationFn: async ({ id, projectId }: { id: string; projectId: string }) => {
      const res = await promoteMemory({ id, targetScope: { type: "project", id: projectId } });
      if (!res.promoted) {
        throw new Error(t("workspace.promoteFailed"));
      }
      return res;
    },
    onSuccess: () => {
      invalidate();
      toast.show(t("workspace.toastPromoted"), { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteMemories({ ids: [id] }),
    onSuccess: () => {
      invalidate();
      toast.show(t("workspace.toastDeleted"), { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const feedbackMutation = useMutation({
    mutationFn: ({
      id,
      value,
    }: {
      id: string;
      value: "helpful" | "unhelpful" | "outdated" | "incorrect";
    }) => feedbackMemory({ id, value }),
    onSuccess: () => {
      invalidate();
      toast.show(t("workspace.toastFeedback"), { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  if (wsQuery.isLoading && !wsQuery.data) {
    return <Loading />;
  }

  if (wsQuery.isError) {
    return (
      <View
        style={{
          flex: 1,
          padding: 20,
          backgroundColor: theme.colors.surface0,
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
        }}
      >
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
          {t("workspace.loadError", {
            error: wsQuery.error instanceof Error ? wsQuery.error.message : String(wsQuery.error),
          })}
        </Text>
        <ActionButton
          label={t("common.retry")}
          icon="RefreshCw"
          theme={theme}
          onPress={() => void wsQuery.refetch()}
        />
      </View>
    );
  }

  const data = wsQuery.data;
  const projectId = data?.projectId ?? workspace?.projectId ?? null;
  const activeWs = data?.workspaceMemories ?? [];
  const activeProject = data?.projectMemories ?? [];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 20,
        gap: 16,
      }}
    >
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 10,
        }}
      >
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "700" }}>
            {t("workspace.title")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("workspace.subtitle", { name: workspace?.name ?? workspaceId })}
          </Text>
        </View>
        <ActionButton
          label={t("workspace.addMemory")}
          icon="Plus"
          tone="primary"
          theme={theme}
          onPress={() => {
            setEditingDetail(null);
            setEditorOpen(true);
          }}
        />
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Badge
          label={t("workspace.badgeWorkspace", { count: activeWs.length })}
          tone="accent"
          theme={theme}
        />
        <Badge
          label={
            projectId
              ? t("workspace.badgeProject", {
                  name: workspace?.projectDisplayName ?? projectId,
                  count: activeProject.length,
                })
              : t("workspace.badgeNoProject")
          }
          tone="success"
          theme={theme}
        />
        <Badge
          label={t("workspace.badgeGlobal", { count: data?.globalCount ?? 0 })}
          theme={theme}
        />
      </View>

      {/* Workspace memories */}
      <View style={{ gap: 10 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
          {t("workspace.sectionWorkspace")}
        </Text>
        {activeWs.length === 0 ? (
          <View
            style={{
              padding: 16,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("workspace.emptyWorkspace")}
            </Text>
          </View>
        ) : (
          activeWs.map((detail) => (
            <MemoryCard
              key={detail.id}
              detail={detail}
              scopeName={workspace?.name}
              theme={theme}
              compact={layout.compact}
              canPromoteToProject={Boolean(projectId)}
              onPromoteToProject={(item) => {
                if (projectId) {
                  promoteMutation.mutate({ id: item.id, projectId });
                }
              }}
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

      {/* Project memories */}
      <View style={{ gap: 10 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
          {projectId
            ? t("workspace.sectionProjectNamed", {
                name: workspace?.projectDisplayName ?? projectId,
              })
            : t("workspace.sectionProject")}
        </Text>
        {activeProject.length === 0 ? (
          <View
            style={{
              padding: 16,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("workspace.emptyProject")}
            </Text>
          </View>
        ) : (
          activeProject.map((detail) => (
            <MemoryCard
              key={detail.id}
              detail={detail}
              scopeName={workspace?.projectDisplayName}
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
        defaultScope={{ type: "workspace", id: workspaceId }}
        hostId={host.id}
        availableProjectId={projectId}
        availableWorkspaceId={workspaceId}
        theme={theme}
        submitting={saveMutation.isPending}
        onSubmit={(value) => saveMutation.mutate(value)}
      />
    </ScrollView>
  );
}
