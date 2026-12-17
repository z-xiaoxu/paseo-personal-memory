import { type PluginSurfaceProps, useRpc, useTranslation } from "@getpaseo/plugin/client";
import {
  copyText,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  formatHostSyncPairingInvite,
  generateHostSyncKeyRpc,
  getHostSyncStatusRpc,
  inviteEndpoint,
  parseHostSyncImportInput,
  preparePairingRpc,
  previewHostSyncRpc,
  runHostSyncNowRpc,
  type HostSyncRunStats,
  type SyncPreview,
} from "../shared/contracts";
import { HostSyncSettingsSchema, ProjectAliasSchema, type HostSyncSettings } from "../shared/settings";
import { ActionButton, Badge } from "./components";
import { memoryTranslations } from "./i18n";

type Props = {
  theme: PluginSurfaceProps["theme"] & { fontSize?: { base?: number } };
  config: HostSyncSettings;
  enabled: boolean;
  saving: boolean;
  save: (patch: Partial<HostSyncSettings>, message?: string, onCommitted?: () => void) => void;
};

export function HostSyncSettingsPanel({ theme, config, enabled, saving, save }: Props) {
  const { t } = useTranslation(memoryTranslations);
  const toast = useToast();
  const cache = useQueryClient();
  const getStatus = useRpc(getHostSyncStatusRpc);
  const preview = useRpc(previewHostSyncRpc);
  const generateKey = useRpc(generateHostSyncKeyRpc);
  const prepare = useRpc(preparePairingRpc);
  const runSync = useRpc(runHostSyncNowRpc);
  const [advanced, setAdvanced] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [links, setLinks] = useState(false);
  const [aliasDrafts, setAliases] = useState<Record<string, string>>({});
  const [confirmKey, setConfirmKey] = useState(false);
  const [invite, setInvite] = useState("");
  const [newKey, setNewKey] = useState("");
  const [url, setUrl] = useState<string | null>(null);
  const [listen, setListen] = useState<string | null>(null);
  const [port, setPort] = useState<string | null>(null);
  const [fallback, setFallback] = useState("");
  const enabledHere = enabled && config.enabled;
  const asSender = !!config.peerUrl;
  const asReceiver = config.listenEnabled;
  const statusQuery = useQuery({
    queryKey: ["personal-memory", "host-sync-status"],
    queryFn: () => getStatus({}),
    refetchInterval: (q) => (q.state.data?.running ? 2000 : enabledHere ? 15000 : false),
  });
  const status = statusQuery.data;
  const local = useQuery({
    queryKey: ["personal-memory", "sync-preview", config.projectLinks],
    queryFn: () => preview({ peer: false }),
    enabled: enabledHere,
  });
  const refresh = () => void cache.invalidateQueries({ queryKey: ["personal-memory"] });
  const reportError = (error: Error) => toast.error(describeError(error.message));
  const verify = useMutation({ mutationFn: () => preview({ peer: true }), onError: reportError });
  const generate = useMutation({
    mutationFn: () => generateKey({}),
    onError: reportError,
    onSuccess: (r) => {
      setConfirmKey(false);
      setNewKey(r.pairingKey);
      setFallback("");
      verify.reset();
      refresh();
    },
  });
  const connect = useMutation({
    mutationFn: async () => {
      const parsed = parseHostSyncImportInput(invite);
      const peerUrl = parsed.peerUrl ?? (url ?? config.peerUrl).trim();
      if (!peerUrl || !HostSyncSettingsSchema.shape.peerUrl.safeParse(peerUrl).success)
        throw new Error(t("sync.needUrl"));
      const { ticket } = await prepare({ pairingKey: parsed.pairingKey, peerUrl });
      return { peerUrl, ticket };
    },
    onError: reportError,
    onSuccess: ({ peerUrl, ticket }) => {
      save({ enabled: true, peerUrl, pairingTicket: ticket }, t("sync.paired"), () => {
        setInvite("");
        setPairing(false);
        setNewKey("");
        setFallback("");
        setUrl(null);
        verify.reset();
        refresh();
      });
    },
  });
  const run = useMutation({
    mutationFn: () => runSync({}),
    onError: reportError,
    onSuccess: (r) => {
      verify.reset();
      refresh();
      if (!r.ok) toast.error(r.summary);
      else toast.show(t("sync.finished"), { variant: "success" });
    },
  });
  const busy =
    saving ||
    run.isPending ||
    !!status?.running ||
    generate.isPending ||
    connect.isPending ||
    verify.isPending;
  const locked = busy || !enabledHere;
  const colors = theme.colors;
  const note = { color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 };
  const inputProps = {
    placeholderTextColor: colors.foregroundMuted,
    style: {
      color: colors.foreground,
      backgroundColor: colors.surface0,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 8,
      fontSize: theme.fontSize?.base ?? 14,
    },
  };
  const row = {
    flexDirection: "row" as const,
    flexWrap: "wrap" as const,
    alignItems: "center" as const,
    gap: 8,
  };
  const block = { padding: 14, gap: 10 };
  const actualAddress = inviteEndpoint(status);
  const canSend = enabledHere && asSender && !!status?.keyConfigured && !statusQuery.isError;
  const setup = enabledHere && !asReceiver && !asSender;
  const needsInvite = pairing || (asSender && status && !status.keyConfigured);
  const error =
    statusQuery.error?.message ||
    status?.listenError ||
    verify.error?.message ||
    (!verify.data && status?.lastError);
  const describeError = (msg: string) => {
    if (/HTTP 401|Invalid pairing key|Invalid pairing invitation/i.test(msg)) return t("sync.wrongKey");
    if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|timed out/i.test(msg))
      return t("sync.unreachable");
    return msg;
  };
  const role =
    asReceiver && asSender ? t("sync.both") : asReceiver ? t("sync.receiver") : t("sync.sender");
  const summary = (value: SyncPreview) =>
    t("sync.scope", {
      global: value.globals,
      project: value.projects,
      total: value.projectTotal,
      active: value.active,
      history: value.globals + value.projects - value.active,
      sensitive: value.sensitive,
    });
  const receipt = (s: HostSyncRunStats) =>
    t("sync.receipt", {
      added: s.importedCount,
      changed: s.updatedCount,
      removed: s.deletedCount,
      unmatched: s.skippedUnmatchedProjects + s.skippedAmbiguousProjects,
      skipped: s.skippedLocalProjectMemories ?? 0,
      sensitive: s.excludedSensitiveCount,
    }) + (s.projectsUnavailable ? " · " + t("sync.noProjects") : "");
  const copy = async (text: string) => {
    try {
      await copyText(text);
      toast.show(t("sync.copied"), { variant: "success" });
      setFallback("");
    } catch {
      setFallback(text);
    }
  };
  const changeUrl = (text: string) => {
    const raw = text.trim();
    if (/^pmem-sync:/i.test(raw) || /^[A-Za-z0-9_-]{43}=?$/.test(raw)) {
      setInvite(raw);
      setPairing(true);
      toast.show(t("sync.redirected"), { variant: "info" });
      return;
    }
    setUrl(text);
  };
  const commitConnection = () => {
    const next = {
      ...config,
      peerUrl: (url ?? config.peerUrl).trim(),
      listenHost: (listen ?? config.listenHost).trim(),
      listenPort: Number(port ?? config.listenPort),
    };
    const result = HostSyncSettingsSchema.safeParse(next);
    if (!result.success) {
      toast.error(t("sync.invalidAddress"));
      return;
    }
    save(
      {
        peerUrl: next.peerUrl,
        listenHost: next.listenHost,
        listenPort: next.listenPort,
        autoSyncEnabled: !!next.peerUrl && config.autoSyncEnabled,
        ...(next.peerUrl !== config.peerUrl ? { pairingTicket: undefined } : {}),
      },
      undefined,
      () => {
        setPort(null);
        setListen(null);
        setUrl(null);
        setFallback("");
        verify.reset();
      },
    );
  };
  const commitAlias = (id: string) => {
    const name = aliasDrafts[id]?.trim();
    const projectLinks = { ...config.projectLinks };
    if (name) {
      if (
        !ProjectAliasSchema.safeParse(name).success ||
        Object.entries(projectLinks).some(([k, v]) => k !== id && v === name)
      ) {
        toast.error(t("sync.aliasError"));
        return;
      }
      projectLinks[id] = name;
    } else delete projectLinks[id];
    save({ projectLinks }, undefined, () => {
      verify.reset();
      setAliases((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    });
  };
  const intervals = [...new Set([1, 2, 4, 6, 12, 24, config.intervalHours])].map((hours) => ({
    label: t("settings.intervalCustom", { hours }),
    value: String(hours),
  }));

  return (
    <SettingsSection title={t("sync.title")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("sync.enable")}
          hint={t("sync.enableHint")}
          disabled={busy || !enabled}
          value={config.enabled}
          onValueChange={(value) => {
            save({ enabled: value });
            setFallback("");
            setNewKey("");
            verify.reset();
          }}
        />
        {!enabled && (
          <View style={block}>
            <Text style={note}>{t("sync.disabled")}</Text>
          </View>
        )}
        {enabledHere && (
          <>
            <View style={block}>
              {setup ? (
                <>
                  <Text style={note}>{t("sync.choose")}</Text>
                  <View style={row}>
                    <ActionButton
                      theme={theme}
                      label={t("sync.join")}
                      icon="Link"
                      tone="primary"
                      disabled={busy}
                      onPress={() => setPairing(true)}
                    />
                    <ActionButton
                      theme={theme}
                      label={t("sync.receive")}
                      icon="Server"
                      disabled={busy}
                      onPress={() => save({ listenEnabled: true }, undefined, () => setPairing(false))}
                    />
                  </View>
                </>
              ) : (
                <>
                  <View style={row}>
                    <Badge label={role} theme={theme} tone="accent" />
                    {status?.listening && (
                      <Badge label={t("sync.listening")} theme={theme} tone="success" />
                    )}
                    {status && (
                      <Badge
                        label={status.keyConfigured ? t("sync.keySet") : t("sync.keyMissing")}
                        theme={theme}
                        tone={status.keyConfigured ? "muted" : "warning"}
                      />
                    )}
                  </View>
                  {asSender && (
                    <Text selectable style={{ ...note, color: colors.foreground }}>
                      {config.peerUrl}
                    </Text>
                  )}
                  {asReceiver && status?.listenAddress && (
                    <Text selectable style={note}>
                      {status.listenAddress}
                    </Text>
                  )}
                  {status && (
                    <Text style={note}>
                      {status.lastSyncAt
                        ? t("sync.last", { time: new Date(status.lastSyncAt).toLocaleString() })
                        : t("sync.never")}
                    </Text>
                  )}
                  {status?.lastStats && (
                    <Text style={note}>
                      {t("sync.local")} · {receipt(status.lastStats)}
                    </Text>
                  )}
                  {status?.peerStats && (
                    <Text style={note}>
                      {t("sync.peer")} · {receipt(status.peerStats)}
                    </Text>
                  )}
                  {!status?.lastStats && status?.lastSummary && (
                    <Text style={note}>
                      {status.lastSummary.startsWith("Peer offline")
                        ? t("sync.offline")
                        : status.lastSummary}
                    </Text>
                  )}
                </>
              )}
              {!!error && (
                <Text selectable style={{ ...note, color: colors.statusDanger }}>
                  {describeError(error)}
                </Text>
              )}
              {asSender && (
                <View style={row}>
                  <ActionButton
                    label={verify.isPending ? t("sync.checking") : t("sync.preview")}
                    theme={theme}
                    icon="ScanEye"
                    disabled={!canSend || busy}
                    onPress={() => verify.mutate()}
                  />
                  <ActionButton
                    label={run.isPending || status?.running ? t("sync.running") : t("sync.now")}
                    theme={theme}
                    icon="RefreshCw"
                    tone="primary"
                    disabled={!canSend || busy}
                    onPress={() => run.mutate()}
                  />
                </View>
              )}
            </View>
            {asSender && (
              <>
                <SettingsSwitch
                  label={t("sync.auto")}
                  hint={
                    status?.nextScheduledAt
                      ? t("sync.next", { time: new Date(status.nextScheduledAt).toLocaleString() })
                      : t("sync.autoHint")
                  }
                  value={config.autoSyncEnabled}
                  disabled={locked || !status?.keyConfigured}
                  onValueChange={(autoSyncEnabled) => save({ autoSyncEnabled })}
                />
                {config.autoSyncEnabled && (
                  <SettingsSelect
                    label={t("sync.frequency")}
                    value={String(config.intervalHours)}
                    options={intervals}
                    disabled={locked}
                    onValueChange={(v) => save({ intervalHours: Number(v) })}
                  />
                )}
              </>
            )}
            {asReceiver && (!actualAddress || !status?.keyConfigured || advanced || newKey) && (
              <View style={block}>
                {!actualAddress && !status?.listenError && (
                  <Text style={{ ...note, color: colors.statusWarning }}>{t("sync.loopback")}</Text>
                )}
                <View style={row}>
                  {status?.suggestedListenHosts.map((item) => (
                    <ActionButton
                      key={item.host}
                      label={item.label}
                      theme={theme}
                      tone={config.listenHost === item.host ? "primary" : "default"}
                      disabled={locked || config.listenHost === item.host}
                      onPress={() =>
                        save({ listenHost: item.host }, undefined, () => {
                          setListen(null);
                          setFallback("");
                        })
                      }
                    />
                  ))}
                </View>
                {confirmKey && (
                  <Text style={{ ...note, color: colors.statusDanger }}>{t("sync.rotateWarn")}</Text>
                )}
                <View style={row}>
                  {!newKey && (
                    <ActionButton
                      label={
                        confirmKey
                          ? t("sync.confirmRotate")
                          : status?.keyConfigured
                            ? t("sync.rotate")
                            : t("sync.create")
                      }
                      theme={theme}
                      tone={confirmKey ? "danger" : "default"}
                      icon="KeyRound"
                      disabled={locked || !status?.listening || !!status.listenError}
                      onPress={() =>
                        status?.keyConfigured && !confirmKey ? setConfirmKey(true) : generate.mutate()
                      }
                    />
                  )}
                  {confirmKey && (
                    <ActionButton
                      theme={theme}
                      label={t("common.cancel")}
                      onPress={() => setConfirmKey(false)}
                    />
                  )}
                  {!!newKey && actualAddress && (
                    <ActionButton
                      theme={theme}
                      label={t("sync.copyInvite")}
                      icon="Copy"
                      tone="primary"
                      disabled={locked}
                      onPress={() =>
                        void copy(
                          formatHostSyncPairingInvite({ pairingKey: newKey, peerUrl: actualAddress }),
                        )
                      }
                    />
                  )}
                  {!!newKey && (
                    <>
                      <ActionButton
                        theme={theme}
                        label={t("sync.keyOnly")}
                        icon="Copy"
                        disabled={locked}
                        onPress={() => void copy(newKey)}
                      />
                      <ActionButton
                        theme={theme}
                        label={t("sync.hide")}
                        onPress={() => {
                          setNewKey("");
                          setFallback("");
                        }}
                      />
                    </>
                  )}
                </View>
                {!!fallback && (
                  <Text style={note} selectable>
                    {fallback}
                  </Text>
                )}
              </View>
            )}
            {(needsInvite || advanced) && (
              <View style={block}>
                <Text style={note}>{t("sync.inviteHint")}</Text>
                <TextInput
                  {...inputProps}
                  value={invite}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={t("sync.invite")}
                  editable={!locked}
                  onChangeText={setInvite}
                />
                <View style={row}>
                  <ActionButton
                    theme={theme}
                    label={connect.isPending ? t("sync.checking") : t("sync.verify")}
                    tone="primary"
                    disabled={locked || !invite.trim()}
                    onPress={() => connect.mutate()}
                  />
                  {pairing && (
                    <ActionButton
                      theme={theme}
                      label={t("common.cancel")}
                      onPress={() => {
                        setPairing(false);
                        setInvite("");
                      }}
                    />
                  )}
                </View>
              </View>
            )}
          </>
        )}
      </SettingsCard>
      {enabledHere && (
        <SettingsCard>
          <View style={block}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
              {t("sync.scopeTitle")}
            </Text>
            {local.isError && (
              <Text style={{ ...note, color: colors.statusDanger }}>{local.error.message}</Text>
            )}
            {local.data && (
              <Text style={note}>
                {t("sync.local")} · {summary(local.data.local)}
              </Text>
            )}
            {verify.data?.peer && (
              <Text style={{ ...note, color: colors.statusSuccess }}>{t("sync.verified")}</Text>
            )}
            {verify.data?.peer && (
              <Text style={note}>
                {t("sync.peer")} · {summary(verify.data.peer)}
              </Text>
            )}
            {(local.data?.local.unavailable || verify.data?.peer?.unavailable) && (
              <Text style={{ ...note, color: colors.statusWarning }}>{t("sync.noProjects")}</Text>
            )}
            {!!local.data?.directories.length && (
              <>
                {local.data.directories.some((p) => p.count && !config.projectLinks?.[p.id]) && (
                  <Text style={{ ...note, color: colors.statusWarning }}>{t("sync.unlinked")}</Text>
                )}
                <View style={row}>
                  <ActionButton
                    label={links ? t("sync.collapse") : t("sync.link")}
                    theme={theme}
                    icon="Folder"
                    onPress={() => setLinks(!links)}
                  />
                </View>
                {links && (
                  <>
                    <Text style={note}>{t("sync.linkHint")}</Text>
                    {local.data.directories.map((p) => (
                      <View key={p.id} style={{ gap: 5 }}>
                        <Text style={note}>
                          {p.name} · {p.count}
                        </Text>
                        <View style={row}>
                          <View style={{ flex: 1, minWidth: 110 }}>
                            <TextInput
                              {...inputProps}
                              value={aliasDrafts[p.id] ?? config.projectLinks?.[p.id] ?? ""}
                              editable={!locked}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder={t("sync.alias")}
                              onChangeText={(s) => setAliases((prev) => ({ ...prev, [p.id]: s }))}
                            />
                          </View>
                          <ActionButton
                            label={t("common.save")}
                            theme={theme}
                            disabled={locked || aliasDrafts[p.id] === undefined}
                            onPress={() => commitAlias(p.id)}
                          />
                        </View>
                      </View>
                    ))}
                  </>
                )}
              </>
            )}
            <View style={row}>
              <ActionButton
                label={advanced ? t("sync.less") : t("sync.advanced")}
                icon="Settings2"
                theme={theme}
                onPress={() => {
                  setAdvanced(!advanced);
                  setConfirmKey(false);
                }}
              />
              {asSender && !pairing && !advanced && (
                <ActionButton
                  label={t("sync.reconnect")}
                  theme={theme}
                  onPress={() => setPairing(true)}
                />
              )}
            </View>
          </View>
          {advanced && (
            <>
              <SettingsSwitch
                label={t("sync.receive")}
                hint={t("sync.receiverHint")}
                value={asReceiver}
                disabled={locked}
                onValueChange={(listenEnabled) => save({ listenEnabled })}
              />
              <View style={block}>
                <Text style={note}>{t("sync.peerUrl")}</Text>
                <TextInput
                  {...inputProps}
                  value={url ?? config.peerUrl}
                  editable={!locked}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChangeText={changeUrl}
                  placeholder="http://127.0.0.1:38421"
                />
                {asReceiver && (
                  <>
                    <Text style={note}>{t("sync.listen")}</Text>
                    <View style={row}>
                      <View style={{ flex: 2, minWidth: 130 }}>
                        <TextInput
                          {...inputProps}
                          value={listen ?? config.listenHost}
                          autoCapitalize="none"
                          autoCorrect={false}
                          editable={!locked}
                          onChangeText={setListen}
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 70 }}>
                        <TextInput
                          {...inputProps}
                          value={port ?? String(config.listenPort)}
                          keyboardType="number-pad"
                          editable={!locked}
                          onChangeText={setPort}
                        />
                      </View>
                    </View>
                  </>
                )}
                <View style={row}>
                  <ActionButton
                    label={t("common.save")}
                    theme={theme}
                    disabled={locked || [url, port, listen].every((x) => x === null)}
                    onPress={commitConnection}
                  />
                </View>
              </View>
            </>
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
