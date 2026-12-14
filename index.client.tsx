import {
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginSidebarItemProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { memoryTranslations } from "./client/i18n";
import {
  MEMORY_TIMELINE_KIND,
  MEMORY_TIMELINE_VERSION,
  MemoryTimelineNoticeSchema,
  runSlashCommandRpc,
} from "./shared/contracts";
import {
  emitSlashCommandFeedback,
  MemoryComposerControl,
  MemoryTimelineNoticeRenderer,
} from "./client/ComposerAndTimeline";
import { MemoryScreen } from "./client/MemoryScreen";
import { MemorySettingsScreen } from "./client/SettingsScreen";
import { WorkspaceMemoryPanel } from "./client/WorkspaceMemoryPanel";

function MemorySidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useTranslation(memoryTranslations);
  return (
    <SidebarRow
      icon="Brain"
      label={t("plugin.sidebarLabel")}
      active={currentScreen?.screenId === "memory"}
      onPress={() => openScreen({ screenId: "memory" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const activeStatusPills = new Map<
    string,
    { pill: PluginButtonRegistration; cancelTimer: () => void }
  >();

  const showTransientComposerStatusPill = (
    workspaceId: string,
    agentId: string,
    message: string,
  ) => {
    const existing = activeStatusPills.get(agentId);
    if (existing) {
      existing.cancelTimer();
      existing.pill.remove();
      activeStatusPills.delete(agentId);
    }

    const dismiss = () => {
      const current = activeStatusPills.get(agentId);
      if (!current) return;
      current.cancelTimer();
      current.pill.remove();
      activeStatusPills.delete(agentId);
    };

    const pill = client.addComposerPill({
      id: `memory-slash-status-${agentId}`,
      workspaceId,
      agentId,
      button: {
        title: message,
        label: message,
        icon: "Brain",
        behavior: {
          kind: "action",
          onPress() {
            dismiss();
          },
        },
      },
    });
    const timer = setTimeout(dismiss, 8_000);
    activeStatusPills.set(agentId, {
      pill,
      cancelTimer: () => clearTimeout(timer),
    });
  };

  const cleanups = [
    client.addScreen({
      id: "memory",
      title: memoryTranslations.message("plugin.screenTitle"),
      Component: MemoryScreen,
    }),
    client.addSidebarHeaderItem({
      id: "memory",
      title: memoryTranslations.message("plugin.sidebarLabel"),
      Component: MemorySidebarItem,
    }),
    client.addWorkspacePanel({
      id: "workspace-memory",
      title: memoryTranslations.message("plugin.workspacePanelTitle"),
      icon: "Brain",
      locations: ["workspace", "explorer"],
      Component: WorkspaceMemoryPanel,
    }),
    client.addCommandCenterItem({
      id: "open-memory-screen",
      title: memoryTranslations.message("plugin.cmdOpenMemory"),
      icon: "Brain",
      keywords: ["memory", "记忆", "knowledge"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "memory" });
      },
    }),
    client.addCommandCenterItem({
      id: "open-workspace-memory",
      title: memoryTranslations.message("plugin.cmdOpenWorkspace"),
      icon: "Brain",
      keywords: ["memory", "workspace", "共享记忆"],
      context: "workspace",
      onSelect({ openPanel }) {
        openPanel("workspace-memory");
      },
    }),
    client.addComposerItem({
      id: "memory-mode",
      Component: MemoryComposerControl,
    }),
    client.addSlashCommand({
      name: "memory",
      description: memoryTranslations.message("plugin.slashDescription"),
      argumentHint: "status | on | read-only | off | forget [topic]",
      context: "agent",
      async onSubmit({ agent, workspace, args, rpc }) {
        const res = await rpc(runSlashCommandRpc, {
          agentId: agent.id,
          args,
        });
        if (!res.ok) {
          throw new Error(res.message);
        }
        if (!res.appendedTimeline) {
          emitSlashCommandFeedback(res.message);
          showTransientComposerStatusPill(workspace.id, agent.id, res.message);
        }
      },
    }),
    client.addSettingsScreen({
      id: "personal-memory",
      title: memoryTranslations.message("plugin.screenTitle"),
      icon: "Brain",
      Component: MemorySettingsScreen,
    }),
    client.addTimelineRenderer({
      kind: MEMORY_TIMELINE_KIND,
      version: MEMORY_TIMELINE_VERSION,
      schema: MemoryTimelineNoticeSchema,
      Component: MemoryTimelineNoticeRenderer,
    }),
  ];

  return () => {
    for (const entry of activeStatusPills.values()) {
      entry.cancelTimer();
      entry.pill.remove();
    }
    activeStatusPills.clear();
    for (const remove of cleanups) {
      remove();
    }
  };
}
