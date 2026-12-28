import {
  type PluginHostProps,
  type ProjectRef,
  type WorkspaceRef,
  useProject,
  useProjects,
  useTranslation,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { type AccessibilityState, Pressable, Text, View } from "react-native";
import {
  categoryForKind,
  MEMORY_KINDS,
  memoryKind,
  type MemoryCategory,
  type MemoryDetail,
  type MemoryFeedbackValue,
  type MemoryKind,
  type MemoryScope,
  type MemoryScopeType,
} from "../shared/memory-types";
import { memoryTranslations } from "./i18n";

type PluginTheme = PluginHostProps["theme"];
type TranslateFn = ReturnType<typeof useTranslation<typeof memoryTranslations.resources.en>>["t"];

function formatScopeLabel(scope: MemoryScope, t: TranslateFn, name?: string | null): string {
  if (scope.type === "global") return t("scope.global");
  if (scope.type === "project") return t("scope.projectWithId", { id: name ?? scope.id ?? "" });
  if (scope.type === "workspace") {
    return t("scope.workspaceWithId", { id: name ?? (scope.id ?? "").slice(0, 12) });
  }
  return t("scope.assistantWithId", { id: scope.id ?? "" });
}

const scopeIcons = { global: "Globe", project: "Folder", workspace: "Layers", assistant: "User" };

export function ActionButton({
  label,
  icon,
  iconOnly,
  compact,
  trailingIcon,
  accessibilityState,
  tone = "default",
  disabled,
  theme,
  onPress,
}: {
  label: string;
  icon?: string;
  iconOnly?: boolean;
  compact?: boolean;
  trailingIcon?: string;
  accessibilityState?: AccessibilityState;
  tone?: "default" | "primary" | "danger" | "accent";
  disabled?: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const bg = tone === "primary" ? theme.colors.accent : theme.colors.surface2;
  const fg = {
    primary: theme.colors.accentForeground,
    danger: theme.colors.statusDanger,
    accent: theme.colors.accent,
    default: theme.colors.foreground,
  }[tone];

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      disabled={disabled}
      onPress={onPress}
      hitSlop={compact || iconOnly ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: compact ? 4 : 6,
        paddingHorizontal: compact ? 8 : 10,
        paddingVertical: compact ? 8 : 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: tone === "primary" || tone === "accent" ? theme.colors.accent : theme.colors.border,
        backgroundColor: bg,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={iconOnly ? 18 : 14} color={fg} /> : null}
      {!iconOnly ? <Text style={{ color: fg, fontSize: 12, fontWeight: "600" }}>{label}</Text> : null}
      {trailingIcon ? <Icon name={trailingIcon} size={13} color={fg} /> : null}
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
  scopeName,
  theme,
  compact,
  onEdit,
  onDelete,
  onFeedback,
  onPromoteToProject,
  canPromoteToProject,
}: {
  detail: MemoryDetail;
  scopeName?: string | null;
  theme: PluginTheme;
  compact: boolean;
  onEdit?: (detail: MemoryDetail) => void;
  onDelete?: (id: string) => void;
  onFeedback?: (id: string, value: MemoryFeedbackValue) => void;
  onPromoteToProject?: (detail: MemoryDetail) => void;
  canPromoteToProject?: boolean;
}) {
  const { t } = useTranslation(memoryTranslations);
  const [expanded, setExpanded] = useState(false);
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
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        style={{ gap: 6 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name={scopeIcons[detail.scope.type]} size={13} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={expanded ? undefined : 1}
            style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 }}
          >
            {formatScopeLabel(detail.scope, t, scopeName)}
          </Text>
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
            {t(`category.${memoryKind(detail.category)}`)}
          </Text>
          {detail.status !== "active" ? (
            <Badge label={t(`status.${detail.status}`)} tone={statusTone} theme={theme} />
          ) : null}
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </View>
        {detail.appliesToHostId || detail.hostOnly ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {detail.appliesToHostId ? (
              <Badge
                label={t("card.appliesToHost", { host: detail.appliesToHostId })}
                tone="accent"
                theme={theme}
              />
            ) : null}
            {detail.hostOnly ? (
              <Badge label={t("card.hostOnly")} tone="warning" theme={theme} />
            ) : null}
          </View>
        ) : null}
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
          {detail.title}
        </Text>
        <Text
          numberOfLines={expanded ? undefined : 2}
          style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }}
        >
          {detail.content}
        </Text>
      </Pressable>

      {expanded ? (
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
            {detail.origin === "explicit" ? t("origin.explicit") : t("origin.automatic")} ·{" "}
            {t("card.meta", {
              sources: detail.sourceAgentIds.slice(0, 2).join(", "),
              uses: detail.useCount,
              helpful: detail.helpfulCount,
            })}
          </Text>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {canPromoteToProject && onPromoteToProject ? (
              <ActionButton
                label={t("card.promoteToProject")}
                icon="ArrowUpRight"
                tone="primary"
                theme={theme}
                onPress={() => onPromoteToProject(detail)}
              />
            ) : null}
            {onFeedback && detail.status === "active" ? (
              <>
                <ActionButton
                  label={t("card.helpful")}
                  icon="ThumbsUp"
                  theme={theme}
                  onPress={() => onFeedback(detail.id, "helpful")}
                />
                <ActionButton
                  label={t("card.outdated")}
                  icon="Clock"
                  theme={theme}
                  onPress={() => onFeedback(detail.id, "outdated")}
                />
              </>
            ) : null}
            {onEdit ? (
              <ActionButton
                label={t("common.edit")}
                icon="Pencil"
                theme={theme}
                onPress={() => onEdit(detail)}
              />
            ) : null}
            {onDelete ? (
              <ActionButton
                label={t("common.delete")}
                icon="Trash2"
                tone="danger"
                theme={theme}
                onPress={() => onDelete(detail.id)}
              />
            ) : null}
          </View>
        </View>
      ) : null}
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
  hostOnly?: boolean;
  appliesToHostId?: string | null;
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
  memoryHostId,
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
  memoryHostId?: string;
  availableProjectId?: string | null;
  availableWorkspaceId?: string | null;
  theme: PluginTheme;
  submitting: boolean;
  onSubmit: (value: MemoryEditorValue) => void;
}) {
  const { t } = useTranslation(memoryTranslations);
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
  const [kind, setKind] = useState<MemoryKind>("knowledge");
  const [keywordsText, setKeywordsText] = useState("");
  const [scopeType, setScopeType] = useState<MemoryScopeType>(defaultScope.type);
  const [scopeId, setScopeId] = useState(defaultScope.id ?? "");
  const [hostOnly, setHostOnly] = useState(false);
  const [appliesToHostId, setAppliesToHostId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (initial) {
      setTitle(initial.title);
      setContent(initial.content);
      setKind(memoryKind(initial.category));
      setKeywordsText(initial.keywords.join(", "));
      setScopeType(initial.scope.type);
      setScopeId(initial.scope.id ?? "");
      setHostOnly(Boolean(initial.hostOnly));
      setAppliesToHostId(initial.appliesToHostId ?? null);
    } else {
      setTitle("");
      setContent("");
      setKind(defaultScope.type === "global" ? "preference" : "knowledge");
      setKeywordsText("");
      setScopeType(defaultScope.type);
      setScopeId(defaultScope.id ?? "");
      setHostOnly(false);
      setAppliesToHostId(null);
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
    { type: "global", label: t("scope.global") },
    {
      type: "project",
      label: t("scope.project"),
      presetId: presetProjectId,
    },
    ...(workspaceRefs.length > 0 || extraWorkspaceIds.length > 0
      ? [
          {
            type: "workspace" as const,
            label: t("scope.workspace"),
            presetId: presetWorkspaceId,
          },
        ]
      : []),
    ...(initial?.scope.type === "assistant" && initial.scope.id
      ? [
          {
            type: "assistant" as const,
            label: t("scope.assistant"),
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
      category: categoryForKind(kind, initial?.category),
      keywords,
      scope: resolvedScope,
      hostOnly: resolvedScope.type === "workspace" ? initial?.hostOnly : hostOnly,
      appliesToHostId:
        resolvedScope.type === "workspace" ? (initial?.appliesToHostId ?? null) : appliesToHostId,
    });
  };

  return (
    <Modal
      title={initial ? t("editor.editTitle") : t("editor.createTitle")}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("editor.titleLabel")}
            </Text>
            <TextInput
              value={title}
              onChangeText={setTitle}
              placeholder={t("editor.titlePlaceholder")}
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
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("editor.scopeLabel")}
            </Text>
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
                    {t("editor.selectProjectHint")}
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
                  {t("editor.noProjectWarning")}
                </Text>
              )
            ) : null}
            {scopeType === "workspace" ? (
              <View style={{ gap: 6, paddingTop: 2 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("editor.selectWorkspaceHint")}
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

          {scopeType !== "workspace" ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("editor.hostModeLabel")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <ActionButton
                  label={t("editor.hostModeAll")}
                  tone={!hostOnly && !appliesToHostId ? "primary" : "default"}
                  theme={theme}
                  onPress={() => {
                    setHostOnly(false);
                    setAppliesToHostId(null);
                  }}
                />
                {memoryHostId ? (
                  <ActionButton
                    label={t("editor.hostModeThis")}
                    tone={!hostOnly && appliesToHostId === memoryHostId ? "primary" : "default"}
                    theme={theme}
                    onPress={() => {
                      setHostOnly(false);
                      setAppliesToHostId(memoryHostId);
                    }}
                  />
                ) : null}
                {appliesToHostId && appliesToHostId !== memoryHostId && !hostOnly ? (
                  <ActionButton
                    label={t("editor.hostModeOther", { host: appliesToHostId })}
                    tone="primary"
                    theme={theme}
                    onPress={() => {
                      setHostOnly(false);
                    }}
                  />
                ) : null}
                <ActionButton
                  label={t("editor.hostModeLocal")}
                  tone={hostOnly ? "primary" : "default"}
                  theme={theme}
                  onPress={() => {
                    setHostOnly(true);
                    if (memoryHostId && !appliesToHostId) {
                      setAppliesToHostId(memoryHostId);
                    }
                  }}
                />
              </View>
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("editor.categoryLabel")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {MEMORY_KINDS.map((item) => (
                <ActionButton
                  key={item}
                  label={t(`category.${item}`)}
                  tone={kind === item ? "primary" : "default"}
                  accessibilityState={{ selected: kind === item }}
                  theme={theme}
                  onPress={() => setKind(item)}
                />
              ))}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("editor.keywordsLabel")}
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
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("editor.contentLabel")}
            </Text>
            <TextInput
              value={content}
              onChangeText={setContent}
              multiline
              numberOfLines={6}
              placeholder={t("editor.contentPlaceholder")}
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
              label={t("common.cancel")}
              theme={theme}
              onPress={() => onOpenChange(false)}
            />
            <ActionButton
              label={submitting ? t("common.saving") : t("common.save")}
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
