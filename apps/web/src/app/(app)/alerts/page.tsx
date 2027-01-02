"use client";

import { CONDITION_LIMITS, CONDITION_TARGETS, ruleNeedsNodes, type RuleCondition as ConditionType, type RuleTarget as TargetType } from "@arcten/core/alert-rules";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, BellPlus, Mail, MessageSquare, Plus, Power, PowerOff, Trash2, Webhook, Zap } from "lucide-react";
import { useState } from "react";
import { Button, cx, EmptyState, ErrorBanner, Modal, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const CONDITION_LABELS: Record<ConditionType, string> = {
  service_down: "Service down",
  service_unhealthy: "Service unhealthy",
  node_offline: "Node offline",
  cpu_threshold: "CPU usage exceeds threshold",
  memory_threshold: "Memory usage exceeds threshold",
  error_log_rate: "Error log rate spike",
  deployment_failed: "Deployment failed",
  database_unhealthy: "Database unhealthy",
  minecraft_tps_low: "Minecraft TPS low",
};

const TARGET_LABELS: Record<TargetType, string> = {
  all: "Everything",
  service: "Services",
  node: "Nodes",
  database: "Databases",
  minecraft_server: "Minecraft servers",
};

const LIMIT_LABELS: Partial<Record<ConditionType, string>> = {
  cpu_threshold: "Alert from this % of the CPU limit",
  memory_threshold: "Alert from this % of the memory limit",
  error_log_rate: "Errors in five minutes",
  minecraft_tps_low: "Alert below this TPS",
};

type NewRule = { name: string; conditionType: ConditionType; targetType: TargetType; targetId?: string; threshold?: { value?: number }; severity?: "info" | "warning" | "critical"; cooldownMinutes?: number; notifyChannels?: string[] };

/** What a rule can be about, one type at a time. Ids are looked up when the form or the list needs their names. */
function useTargets(type: TargetType) {
  const { org } = useOrg();
  const path = { orgId: org.id };
  return useQuery({
    queryKey: ["alert-rule-targets", org.id, type],
    enabled: type !== "all",
    queryFn: async (): Promise<{ id: string; name: string }[]> => {
      const pick = (items: { id: string; name: string }[]) => items.map(({ id, name }) => ({ id, name }));
      if (type === "service") return pick((await unwrap(api.GET("/api/v1/organizations/{orgId}/services", { params: { path } }))).items);
      if (type === "database") return pick((await unwrap(api.GET("/api/v1/organizations/{orgId}/databases", { params: { path } }))).items);
      if (type === "node") return pick((await unwrap(api.GET("/api/v1/nodes"))).items);
      const own = pick((await unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers", { params: { path, query: {} } }))).items);
      // Not everyone may see the servers at a hosting provider.
      const hosted = await unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers", { params: { path } })).catch(() => null);
      return [...own, ...(hosted ?? []).filter((s) => !own.some((o) => o.id === s.id)).map((s) => ({ id: s.id, name: s.name ?? "Unnamed server" }))];
    },
  });
}

function RuleTarget({ type, id }: { type: TargetType; id: string | null }) {
  const targets = useTargets(id ? type : "all");
  if (!id) return <>{type === "all" ? "everything" : `all ${type === "minecraft_server" ? "Minecraft servers" : TARGET_LABELS[type].toLowerCase()}`}</>;
  return <>{targets.data ? targets.data.find((t) => t.id === id)?.name ?? "something that no longer exists" : "..."}</>;
}

const SEVERITY_STYLES: Record<string, string> = {
  info: "bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
  warning: "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  critical: "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-400",
};

const CHANNEL_ICONS: Record<string, typeof Webhook> = { webhook: Webhook, discord: MessageSquare, email: Mail };

type Tab = "rules" | "channels";

export default function AlertsPage() {
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const manage = can("service.operate");
  const [tab, setTab] = useState<Tab>("rules");
  const [showCreate, setShowCreate] = useState(false);
  const [showCreateChannel, setShowCreateChannel] = useState(false);

  // ── Alert rules ───────────────────────────────────────────────────────────

  const rules = useQuery({
    queryKey: ["alert-rules", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/alert-rules", { params: { path: { orgId: org.id } } })),
  });

  const createRule = useMutation({
    mutationFn: (body: NewRule) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/alert-rules", { params: { path: { orgId: org.id } }, body })),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["alert-rules", org.id] }); setShowCreate(false); },
  });

  const toggleRule = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      unwrap(api.PATCH("/api/v1/organizations/{orgId}/alert-rules/{ruleId}", { params: { path: { orgId: org.id, ruleId: id } }, body: { enabled } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["alert-rules", org.id] }),
  });

  const deleteRule = useMutation({
    mutationFn: (id: string) =>
      unwrap(api.DELETE("/api/v1/organizations/{orgId}/alert-rules/{ruleId}", { params: { path: { orgId: org.id, ruleId: id } } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["alert-rules", org.id] }),
  });

  // ── Notification channels ─────────────────────────────────────────────────

  const channels = useQuery({
    queryKey: ["notification-channels"],
    queryFn: () => unwrap(api.GET("/api/v1/settings/notifications/webhooks")),
  });

  const createChannel = useMutation({
    mutationFn: (body: { name: string; channelType: "webhook" | "discord" | "email"; url: string; organizationId: string | null }) =>
      unwrap(api.POST("/api/v1/settings/notifications/webhooks", { body })),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["notification-channels"] }); setShowCreateChannel(false); },
  });

  const deleteChannel = useMutation({
    mutationFn: (id: string) =>
      unwrap(api.DELETE("/api/v1/settings/notifications/webhooks/{webhookId}", { params: { path: { webhookId: id } } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notification-channels"] }),
  });

  const toggleChannel = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      unwrap(api.PATCH("/api/v1/settings/notifications/webhooks/{webhookId}", { params: { path: { webhookId: id } }, body: { enabled } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notification-channels"] }),
  });

  const testChannel = useMutation({
    mutationFn: (id: string) =>
      unwrap(api.POST("/api/v1/settings/notifications/webhooks/{webhookId}/test", { params: { path: { webhookId: id } } })),
  });

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4 md:p-8">
      <PageHeader title="Alerts & Notifications" description="Configure alert rules and notification channels." />

      {/* Tabs */}
      <div className="flex rounded border border-line p-0.5 w-fit" role="group" aria-label="Alert management tabs">
        {([["rules", "Alert Rules"], ["channels", "Notification Channels"]] as const).map(([value, label]) => (
          <button key={value} type="button" aria-pressed={tab === value} onClick={() => setTab(value)}
            className={cx("rounded px-3 py-1.5 text-sm", tab === value ? "bg-raised text-fg font-medium" : "text-muted hover:text-fg")}>
            {label}
          </button>
        ))}
      </div>

      {/* ── Alert Rules Tab ──────────────────────────────────────────────── */}

      {tab === "rules" && (
        <>
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Alert Rules</h2>
            {manage && (
              <Button size="sm" onClick={() => setShowCreate(true)}>
                <Plus className="mr-1 h-3.5 w-3.5" /> Create rule
              </Button>
            )}
          </div>

          <p className="text-xs text-muted">Arcten already alerts on common problems by itself. Rules add to that, with your own limits, severity and channels.</p>

          {rules.error && <ErrorBanner message={errorMessage(rules.error)} />}
          {(toggleRule.error || deleteRule.error) && <ErrorBanner message={errorMessage(toggleRule.error ?? deleteRule.error)} />}

          {rules.isLoading ? (
            <div className="space-y-2">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-16 w-full rounded-md" />)}</div>
          ) : !rules.data?.items.length ? (
            <EmptyState
              icon={<BellPlus className="h-10 w-10" />}
              title="No alert rules"
              body="Create alert rules to get notified when something needs attention."
            />
          ) : (
            <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-700 dark:border-zinc-700">
              {rules.data.items.map((rule) => (
                <div key={rule.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                  <div className="min-w-0 flex-1 basis-48">
                    <div className="flex items-center gap-2">
                      <span className={cx("text-sm font-medium", !rule.enabled && "text-zinc-400 line-through")}>{rule.name}</span>
                      <span className={cx("inline-flex rounded px-1.5 py-0.5 text-xs font-medium", SEVERITY_STYLES[rule.severity])}>
                        {rule.severity}
                      </span>
                      {!rule.enabled && <span className="text-xs text-zinc-400">disabled</span>}
                    </div>
                    <div className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                      {CONDITION_LABELS[rule.conditionType] ?? rule.conditionType}
                      {CONDITION_LIMITS[rule.conditionType] && ` (${Number(rule.threshold.value ?? CONDITION_LIMITS[rule.conditionType]!.default)}${rule.conditionType.endsWith("_threshold") ? "%" : ""})`}
                      {" on "}<RuleTarget type={rule.targetType} id={rule.targetId} />
                      {rule.notifyChannels.length > 0 && ` \u00b7 ${rule.notifyChannels.length} channel${rule.notifyChannels.length === 1 ? "" : "s"}`}
                      {` \u00b7 ${rule.cooldownMinutes}m cooldown`}
                    </div>
                    {rule.lastTriggeredAt && (
                      <div className="mt-0.5 text-xs text-zinc-400">Last triggered {new Date(rule.lastTriggeredAt).toLocaleString()}</div>
                    )}
                  </div>
                  {manage && (
                    <div className="ml-auto flex shrink-0 gap-1.5">
                      <Button size="sm" variant="ghost" onClick={() => toggleRule.mutate({ id: rule.id, enabled: !rule.enabled })} title={rule.enabled ? "Disable" : "Enable"}>
                        {rule.enabled ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => { if (confirm("Delete this alert rule?")) deleteRule.mutate(rule.id); }}>
                        <Trash2 className="h-3.5 w-3.5 text-red-500" />
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <CreateRuleModal channels={(channels.data?.items ?? []).filter((c) => !c.organizationId || c.organizationId === org.id)} open={showCreate} onOpenChange={setShowCreate} onSubmit={(data) => createRule.mutate(data)} error={createRule.error ? errorMessage(createRule.error) : null} />
        </>
      )}

      {/* ── Notification Channels Tab ────────────────────────────────────── */}

      {tab === "channels" && (
        <>
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Notification Channels</h2>
            {manage && (
              <Button size="sm" onClick={() => setShowCreateChannel(true)}>
                <Plus className="mr-1 h-3.5 w-3.5" /> Add channel
              </Button>
            )}
          </div>

          {channels.error && <ErrorBanner message={errorMessage(channels.error)} />}

          {channels.isLoading ? (
            <div className="space-y-2">{Array.from({ length: 2 }).map((_, i) => <Skeleton key={i} className="h-16 w-full rounded-md" />)}</div>
          ) : !channels.data?.items.length ? (
            <EmptyState
              icon={<Bell className="h-10 w-10" />}
              title="No notification channels"
              body="Add a webhook, Discord, or email channel to receive alert notifications."
            />
          ) : (
            <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-700 dark:border-zinc-700">
              {channels.data.items.map((ch) => {
                const Icon = CHANNEL_ICONS[ch.channelType] ?? Bell;
                return (
                  <div key={ch.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                    <Icon className="h-5 w-5 text-zinc-400 shrink-0" />
                    <div className="min-w-0 flex-1 basis-48">
                      <div className="flex items-center gap-2">
                        <span className={cx("text-sm font-medium", !ch.enabled && "text-zinc-400 line-through")}>{ch.name}</span>
                        <span className="text-xs text-zinc-400">{ch.channelType}</span>
                        <span className="text-xs text-zinc-400">{ch.organizationName ?? "all organisations"}</span>
                        {!ch.enabled && <span className="text-xs text-zinc-400">paused</span>}
                      </div>
                      <div className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                        {ch.hostname}
                        {ch.failedDeliveries > 0 && <span className="ml-2 text-red-500">{ch.failedDeliveries} failed</span>}
                        {ch.lastDelivery && (
                          <span className="ml-2">
                            Last: {ch.lastDelivery.status}
                            {ch.lastDelivery.deliveredAt && ` at ${new Date(ch.lastDelivery.deliveredAt).toLocaleString()}`}
                          </span>
                        )}
                      </div>
                    </div>
                    {manage && (
                      <div className="ml-auto flex shrink-0 gap-1.5">
                        <Button size="sm" variant="ghost" onClick={() => testChannel.mutate(ch.id)} disabled={!ch.enabled} title="Send test event">
                          <Zap className="h-3.5 w-3.5" />
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => toggleChannel.mutate({ id: ch.id, enabled: !ch.enabled })} title={ch.enabled ? "Pause" : "Enable"}>
                          {ch.enabled ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => { if (confirm("Delete this channel?")) deleteChannel.mutate(ch.id); }}>
                          <Trash2 className="h-3.5 w-3.5 text-red-500" />
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <CreateChannelModal open={showCreateChannel} onOpenChange={setShowCreateChannel} onSubmit={(data) => createChannel.mutate(data)} error={createChannel.error ? errorMessage(createChannel.error) : null} />
        </>
      )}
    </div>
  );
}

function CreateRuleModal({ open, onOpenChange, onSubmit, error, channels }: { open: boolean; onOpenChange: (o: boolean) => void; onSubmit: (data: NewRule) => void; error: string | null; channels: { id: string; name: string; enabled: boolean }[] }) {
  const { user } = useOrg();
  const admin = user.platformRole !== "none";
  const [name, setName] = useState("");
  const [conditionType, setConditionType] = useState<ConditionType>("service_down");
  const [targetType, setTargetType] = useState<TargetType>("all");
  const [targetId, setTargetId] = useState("");
  const [value, setValue] = useState("");
  const [severity, setSeverity] = useState("warning");
  const [cooldown, setCooldown] = useState("15");
  const [chosen, setChosen] = useState<string[]>([]);
  const targets = useTargets(open ? targetType : "all");
  const limit = CONDITION_LIMITS[conditionType];
  const input = "mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900";

  function chooseCondition(next: ConditionType) {
    setConditionType(next);
    setValue("");
    if (!CONDITION_TARGETS[next].includes(targetType)) { setTargetType("all"); setTargetId(""); }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    onSubmit({
      name, conditionType, targetType,
      ...(targetId ? { targetId } : {}),
      ...(limit && value ? { threshold: { value: Number(value) } } : {}),
      severity: severity as "warning", cooldownMinutes: Number(cooldown), notifyChannels: chosen,
    });
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Create alert rule" description="Configure when and how to alert.">
      <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
        {error && <ErrorBanner message={error} />}

        <label className="block">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Name</span>
          <input className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} placeholder="e.g. Production service down" />
        </label>

        <label className="block">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Condition</span>
          <select className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={conditionType} onChange={(e) => chooseCondition(e.target.value as ConditionType)}>
            {Object.entries(CONDITION_LABELS).filter(([k]) => admin || !ruleNeedsNodes(k as ConditionType, "all")).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>

        <label className="block">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Applies to</span>
          <select className={input} value={targetType} onChange={(e) => { setTargetType(e.target.value as TargetType); setTargetId(""); }}>
            {CONDITION_TARGETS[conditionType].filter((t) => admin || t !== "node").map((t) => <option key={t} value={t}>{TARGET_LABELS[t]}</option>)}
          </select>
        </label>

        {targetType !== "all" && (
          <label className="block">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Which one</span>
            <select className={input} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              <option value="">All of them</option>
              {targets.data?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            {targets.error && <span className="mt-1 block text-xs text-red-500">{errorMessage(targets.error)}</span>}
          </label>
        )}

        {limit && (
          <label className="block">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">{LIMIT_LABELS[conditionType]}</span>
            <input type="number" step="any" min={limit.min} max={limit.max} className={input} value={value} onChange={(e) => setValue(e.target.value)} placeholder={String(limit.default)} />
          </label>
        )}

        <div className="grid grid-cols-2 gap-4">
          <label className="block">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Severity</span>
            <select className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={severity} onChange={(e) => setSeverity(e.target.value)}>
              <option value="info">Info</option>
              <option value="warning">Warning</option>
              <option value="critical">Critical</option>
            </select>
          </label>
          <label className="block">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Cooldown (minutes)</span>
            <input type="number" min={1} max={1440} className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={cooldown} onChange={(e) => setCooldown(e.target.value)} />
          </label>
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">After raising an alert, the rule waits this long before raising another about the same thing.</p>

        {channels.length > 0 && (
          <fieldset>
            <legend className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Send to</legend>
            <div className="mt-1 space-y-1">
              {channels.map((c) => (
                <label key={c.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" className="accent-accent" checked={chosen.includes(c.id)} onChange={(e) => setChosen((prev) => e.target.checked ? [...prev, c.id] : prev.filter((id) => id !== c.id))} />
                  {c.name}{!c.enabled && " (paused)"}
                </label>
              ))}
            </div>
            <span className="mt-1 block text-xs text-zinc-500 dark:text-zinc-400">Choose none to send to all of them.</span>
          </fieldset>
        )}

        <div className="flex justify-end gap-2 border-t border-zinc-200 pt-4 dark:border-zinc-700">
          <Button variant="ghost" onClick={() => onOpenChange(false)} type="button">Cancel</Button>
          <Button type="submit" disabled={!name.trim()}>Create rule</Button>
        </div>
      </form>
    </Modal>
  );
}

function CreateChannelModal({ open, onOpenChange, onSubmit, error }: { open: boolean; onOpenChange: (o: boolean) => void; onSubmit: (data: { name: string; channelType: "webhook" | "discord" | "email"; url: string; organizationId: string | null }) => void; error: string | null }) {
  const { orgs } = useOrg();
  const [organizationId, setOrganizationId] = useState("");
  const [name, setName] = useState("");
  const [channelType, setChannelType] = useState<"webhook" | "discord" | "email">("webhook");
  const [url, setUrl] = useState("");

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    onSubmit({ name, channelType, url, organizationId: organizationId || null });
  }

  const urlLabel = channelType === "email" ? "Email address" : channelType === "discord" ? "Discord webhook URL" : "Webhook URL";
  const urlPlaceholder = channelType === "email" ? "alerts@example.com" : channelType === "discord" ? "https://discord.com/api/webhooks/..." : "https://example.com/webhook";

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Add notification channel" description="Where to send alert notifications.">
      <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
        {error && <ErrorBanner message={error} />}

        <label className="block">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Name</span>
          <input className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="e.g. Team Slack alerts" />
        </label>

        <label className="block">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Channel type</span>
          <select className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={channelType} onChange={(e) => setChannelType(e.target.value as "webhook")}>
            <option value="webhook">Webhook</option>
            <option value="discord">Discord</option>
            <option value="email">Email</option>
          </select>
        </label>

        <label className="block">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">{urlLabel}</span>
          <input className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={url} onChange={(e) => setUrl(e.target.value)} required placeholder={urlPlaceholder} />
        </label>

        <label className="block">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Alerts from</span>
          <select className="mt-1 block w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}>
            <option value="">All organisations</option>
            {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <span className="mt-1 block text-xs text-zinc-500 dark:text-zinc-400">Alerts about nodes don&apos;t belong to an organisation. Only a channel for all organisations gets them.</span>
        </label>

        <div className="flex justify-end gap-2 border-t border-zinc-200 pt-4 dark:border-zinc-700">
          <Button variant="ghost" onClick={() => onOpenChange(false)} type="button">Cancel</Button>
          <Button type="submit" disabled={!name.trim() || !url.trim()}>Add channel</Button>
        </div>
      </form>
    </Modal>
  );
}
