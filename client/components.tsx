import {
  type PluginHostProps,
  type ProjectRef,
  type WorkspaceRef,
  useProject,
  useProjects,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
type PluginTheme = PluginHostProps["theme"];
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  MemoryCategory,
  MemoryDetail,
  MemoryFeedbackValue,
  MemoryScope,
  MemoryScopeType,
} from "../shared/memory-types";

export const MEMORY_CATEGORIES: readonly { value: MemoryCategory; label: string }[] = [
  { value: "preference", label: "偏好" },
  { value: "project", label: "项目" },
  { value: "decision", label: "决策" },
  { value: "procedure", label: "流程" },
  { value: "fact", label: "事实" },
  { value: "other", label: "其他" },
];

export function formatScopeLabel(scope: MemoryScope): string {
  if (scope.type === "global") return "全局";
  if (scope.type === "project") return `项目: ${scope.id ?? ""}`;
  if (scope.type === "workspace") return `工作区: ${(scope.id ?? "").slice(0, 12)}`;
  return `角色: ${scope.id ?? ""}`;
}

export function formatCategoryLabel(category: MemoryCategory): string {
  return MEMORY_CATEGORIES.find((item) => item.value === category)?.label ?? category;
}

export function ActionButton({
  label,
  icon,
  tone = "default",
  disabled,
  theme,
  onPress,
}: {
  label: string;
  icon?: string;
  tone?: "default" | "primary" | "danger";
  disabled?: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const bg =
    tone === "primary"
      ? theme.colors.accent
      : tone === "danger"
        ? theme.colors.surface2
        : theme.colors.surface2;
  const fg =
    tone === "primary"
      ? theme.colors.accentForeground
      : tone === "danger"
        ? theme.colors.statusDanger
        : theme.colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: tone === "primary" ? theme.colors.accent : theme.colors.border,
        backgroundColor: bg,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={14} color={fg} /> : null}
      <Text style={{ color: fg, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

export function Badge({
  label,
  tone = "muted",
  theme,
}: {
  label: string;
  tone?: "muted" | "accent" | "success" | "warning" | "danger";
  theme: PluginTheme;
}) {
  const color =
    tone === "accent"
      ? theme.colors.accent
      : tone === "success"
        ? theme.colors.statusSuccess
        : tone === "warning"
          ? theme.colors.statusWarning
          : tone === "danger"
            ? theme.colors.statusDanger
            : theme.colors.foregroundMuted;

  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <Text style={{ color, fontSize: 11, fontWeight: "500" }}>{label}</Text>
    </View>
  );
}

export function MemoryCard({
  detail,
  theme,
  compact,
  onEdit,
  onDelete,
  onFeedback,
  onPromoteToProject,
  canPromoteToProject,
}: {
  detail: MemoryDetail;
  theme: PluginTheme;
  compact: boolean;
  onEdit?: (detail: MemoryDetail) => void;
  onDelete?: (id: string) => void;
  onFeedback?: (id: string, value: MemoryFeedbackValue) => void;
  onPromoteToProject?: (detail: MemoryDetail) => void;
  canPromoteToProject?: boolean;
}) {
  const statusTone =
    detail.status === "active"
      ? "success"
      : detail.status === "superseded"
        ? "muted"
        : detail.status === "expired"
          ? "warning"
          : "danger";

  return (
    <View
      style={{
        padding: compact ? 12 : 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            {detail.title}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Badge label={formatScopeLabel(detail.scope)} tone="accent" theme={theme} />
            <Badge label={formatCategoryLabel(detail.category)} theme={theme} />
            <Badge
              label={detail.origin === "explicit" ? "显式写入" : "自动提取"}
              theme={theme}
            />
            {detail.status !== "active" ? (
              <Badge label={detail.status} tone={statusTone} theme={theme} />
            ) : null}
          </View>
        </View>
      </View>

      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: 13,
          lineHeight: 19,
        }}
      >
        {detail.content}
      </Text>

      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          paddingTop: 4,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          来源: {detail.sourceAgentIds.slice(0, 2).join(", ")} · 引用 {detail.useCount} 次 · 👍{" "}
          {detail.helpfulCount}
        </Text>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {canPromoteToProject && onPromoteToProject ? (
            <ActionButton
              label="晋升到项目"
              icon="ArrowUpRight"
              tone="primary"
              theme={theme}
              onPress={() => onPromoteToProject(detail)}
            />
          ) : null}
          {onFeedback && detail.status === "active" ? (
            <>
              <ActionButton
                label="有用"
                icon="ThumbsUp"
                theme={theme}
                onPress={() => onFeedback(detail.id, "helpful")}
              />
              <ActionButton
                label="过时"
                icon="Clock"
                theme={theme}
                onPress={() => onFeedback(detail.id, "outdated")}
              />
            </>
          ) : null}
          {onEdit ? (
            <ActionButton
              label="编辑"
              icon="Pencil"
              theme={theme}
              onPress={() => onEdit(detail)}
            />
          ) : null}
          {onDelete ? (
            <ActionButton
              label="删除"
              icon="Trash2"
              tone="danger"
              theme={theme}
              onPress={() => onDelete(detail.id)}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}

export interface MemoryEditorValue {
  id?: string;
  title: string;
  content: string;
  category: MemoryCategory;
  keywords: string[];
  scope: MemoryScope;
}

function ProjectOptionButton({
  projectRef,
  selected,
  theme,
  onSelect,
}: {
  projectRef: ProjectRef;
  selected: boolean;
  theme: PluginTheme;
  onSelect: (projectId: string) => void;
}) {
  const displayName = useProject(projectRef, (p) => p.displayName);
  const label = displayName ? `${displayName} (${projectRef.id})` : projectRef.id;
  return (
    <ActionButton
      label={label}
      tone={selected ? "primary" : "default"}
      theme={theme}
      onPress={() => onSelect(projectRef.id)}
    />
  );
}

function WorkspaceOptionButton({
  workspaceRef,
  selected,
  theme,
  onSelect,
}: {
  workspaceRef: WorkspaceRef;
  selected: boolean;
  theme: PluginTheme;
  onSelect: (workspaceId: string) => void;
}) {
  const name = useWorkspace(workspaceRef, (w) => w.name);
  const label = name ? `${name} (${workspaceRef.id.slice(0, 8)})` : workspaceRef.id;
  return (
    <ActionButton
      label={label}
      tone={selected ? "primary" : "default"}
      theme={theme}
      onPress={() => onSelect(workspaceRef.id)}
    />
  );
}

export function MemoryEditorModal({
  open,
  onOpenChange,
  initial,
  defaultScope,
  hostId,
  availableProjectId,
  availableWorkspaceId,
  theme,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: MemoryDetail | null;
  defaultScope: MemoryScope;
  hostId: string;
  availableProjectId?: string | null;
  availableWorkspaceId?: string | null;
  theme: PluginTheme;
  submitting: boolean;
  onSubmit: (value: MemoryEditorValue) => void;
}) {
  const allProjectRefs = useProjects();
  const allWorkspaceRefs = useWorkspaces();
  const projectRefs = useMemo(
    () => allProjectRefs.filter((ref) => ref.hostId === hostId),
    [allProjectRefs, hostId],
  );
  const workspaceRefs = useMemo(
    () => allWorkspaceRefs.filter((ref) => ref.hostId === hostId),
    [allWorkspaceRefs, hostId],
  );

  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [category, setCategory] = useState<MemoryCategory>("project");
  const [keywordsText, setKeywordsText] = useState("");
  const [scopeType, setScopeType] = useState<MemoryScopeType>(defaultScope.type);
  const [scopeId, setScopeId] = useState(defaultScope.id ?? "");

  useEffect(() => {
    if (!open) return;
    if (initial) {
      setTitle(initial.title);
      setContent(initial.content);
      setCategory(initial.category);
      setKeywordsText(initial.keywords.join(", "));
      setScopeType(initial.scope.type);
      setScopeId(initial.scope.id ?? "");
    } else {
      setTitle("");
      setContent("");
      setCategory(defaultScope.type === "global" ? "preference" : "project");
      setKeywordsText("");
      setScopeType(defaultScope.type);
      setScopeId(defaultScope.id ?? "");
    }
  }, [open, initial, defaultScope.type, defaultScope.id]);

  const presetProjectId =
    availableProjectId ??
    (initial?.scope.type === "project" &&
    projectRefs.some((ref) => ref.id === initial.scope.id)
      ? initial.scope.id
      : undefined) ??
    projectRefs[0]?.id;

  const presetWorkspaceId =
    availableWorkspaceId ??
    (initial?.scope.type === "workspace" &&
    workspaceRefs.some((ref) => ref.id === initial.scope.id)
      ? initial.scope.id
      : undefined) ??
    workspaceRefs[0]?.id;

  const extraProjectIds = [availableProjectId].filter(
    (id): id is string =>
      Boolean(id?.trim()) && !projectRefs.some((ref) => ref.id === id),
  );

  const extraWorkspaceIds = [availableWorkspaceId].filter(
    (id): id is string =>
      Boolean(id?.trim()) && !workspaceRefs.some((ref) => ref.id === id),
  );

  const isSelectedProjectRegistered =
    scopeType !== "project" ||
    projectRefs.some((ref) => ref.id === scopeId) ||
    extraProjectIds.includes(scopeId);

  const scopeOptions: Array<{ type: MemoryScopeType; label: string; presetId?: string }> = [
    { type: "global", label: "全局" },
    {
      type: "project",
      label: "项目",
      presetId: presetProjectId,
    },
    ...(workspaceRefs.length > 0 || extraWorkspaceIds.length > 0
      ? [
          {
            type: "workspace" as const,
            label: "工作区",
            presetId: presetWorkspaceId,
          },
        ]
      : []),
    ...(initial?.scope.type === "assistant" && initial.scope.id
      ? [
          {
            type: "assistant" as const,
            label: "角色",
            presetId: initial.scope.id,
          },
        ]
      : []),
  ];

  const isScopeValid =
    scopeType === "global" ||
    (scopeId.trim().length > 0 && isSelectedProjectRegistered);

  const handleSave = () => {
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    const cleanScopeId = scopeId.trim();
    if (!cleanTitle || !cleanContent) return;
    if (scopeType !== "global" && !cleanScopeId) return;

    const keywords = keywordsText
      .split(/[,，]/u)
      .map((item) => item.trim())
      .filter(Boolean);

    const resolvedScope: MemoryScope =
      scopeType === "global"
        ? { type: "global" }
        : { type: scopeType, id: cleanScopeId };

    onSubmit({
      id: initial?.id,
      title: cleanTitle,
      content: cleanContent,
      category,
      keywords,
      scope: resolvedScope,
    });
  };

  return (
    <Modal
      title={initial ? "编辑记忆" : "新增共享记忆"}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>标题</Text>
            <TextInput
              value={title}
              onChangeText={setTitle}
              placeholder="例如：代码提交前必须跑 typecheck"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                fontSize: 14,
              }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>作用域</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {scopeOptions.map((opt) => {
                const selected = scopeType === opt.type;
                return (
                  <ActionButton
                    key={opt.type}
                    label={opt.label}
                    tone={selected ? "primary" : "default"}
                    theme={theme}
                    onPress={() => {
                      setScopeType(opt.type);
                      setScopeId(opt.presetId ?? "");
                    }}
                  />
                );
              })}
            </View>
            {scopeType === "project" ? (
              projectRefs.length > 0 || extraProjectIds.length > 0 ? (
                <View style={{ gap: 6, paddingTop: 2 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    选择 Paseo 已注册项目（与 Agent 查询的项目标识严格一致）：
                  </Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {projectRefs.map((ref) => (
                      <ProjectOptionButton
                        key={ref.key}
                        projectRef={ref}
                        selected={scopeId === ref.id}
                        theme={theme}
                        onSelect={setScopeId}
                      />
                    ))}
                    {Array.from(new Set(extraProjectIds)).map((id) => (
                      <ActionButton
                        key={id}
                        label={id}
                        tone={scopeId === id ? "primary" : "default"}
                        theme={theme}
                        onPress={() => setScopeId(id)}
                      />
                    ))}
                  </View>
                </View>
              ) : (
                <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                  当前宿主暂无已注册的 Paseo 项目，请先在 Paseo 中关联项目，或改选全局作用域。
                </Text>
              )
            ) : null}
            {scopeType === "workspace" ? (
              <View style={{ gap: 6, paddingTop: 2 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  选择目标工作区：
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {workspaceRefs.map((ref) => (
                    <WorkspaceOptionButton
                      key={ref.key}
                      workspaceRef={ref}
                      selected={scopeId === ref.id}
                      theme={theme}
                      onSelect={setScopeId}
                    />
                  ))}
                  {Array.from(new Set(extraWorkspaceIds)).map((id) => (
                    <ActionButton
                      key={id}
                      label={id.slice(0, 12)}
                      tone={scopeId === id ? "primary" : "default"}
                      theme={theme}
                      onPress={() => setScopeId(id)}
                    />
                  ))}
                </View>
              </View>
            ) : null}
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>分类</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {MEMORY_CATEGORIES.map((item) => (
                <ActionButton
                  key={item.value}
                  label={item.label}
                  tone={category === item.value ? "primary" : "default"}
                  theme={theme}
                  onPress={() => setCategory(item.value)}
                />
              ))}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              关键词（逗号分隔，可选）
            </Text>
            <TextInput
              value={keywordsText}
              onChangeText={setKeywordsText}
              placeholder="typescript, build, convention"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                fontSize: 13,
              }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>正文内容</Text>
            <TextInput
              value={content}
              onChangeText={setContent}
              multiline
              numberOfLines={6}
              placeholder="简洁、事实化的记忆内容（密钥与令牌会自动拦截）"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                fontSize: 13,
                minHeight: 120,
                textAlignVertical: "top",
              }}
            />
          </View>

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
            <ActionButton
              label="取消"
              theme={theme}
              onPress={() => onOpenChange(false)}
            />
            <ActionButton
              label={submitting ? "保存中..." : "保存"}
              tone="primary"
              disabled={submitting || !title.trim() || !content.trim() || !isScopeValid}
              theme={theme}
              onPress={handleSave}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
