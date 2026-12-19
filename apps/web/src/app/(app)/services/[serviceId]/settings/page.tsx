"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderInput, Trash2 } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Badge, Button, DangerConfirm, ErrorBanner, Field, Modal, timeAgo } from "@/components/ui";
import { useConfirmedAction } from "@/components/confirm-action";
import { TransferService } from "@/components/transfer-service";
import { ReviewChangesModal, toKeyValueText } from "@/components/line-diff";
import { SaveBar } from "@/components/save-bar";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

function RegistryCredentialsCard({ orgId, serviceId }: { orgId: string; serviceId: string }) {
  const qc = useQueryClient();
  const access = useResourceAccess("service", serviceId);
  const [host, setHost] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const query = useQuery({
    queryKey: ["service-registry-credentials", orgId, serviceId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/registry-credentials", { params: { path: { orgId, serviceId } } })),
  });
  useEffect(() => {
    if (query.data) { setHost(query.data.host ?? ""); setUsername(query.data.username ?? ""); }
  }, [query.data]);

  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(null); setSaved(false);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/registry-credentials", {
        params: { path: { orgId, serviceId } }, body: { host, username, password },
      }));
      setPassword(""); setSaved(true);
      await qc.invalidateQueries({ queryKey: ["service-registry-credentials", orgId, serviceId] });
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function remove() {
    setBusy(true); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/registry-credentials", { params: { path: { orgId, serviceId } } }));
      setPassword(""); setHost(""); setUsername(""); setRemoveOpen(false);
      await qc.invalidateQueries({ queryKey: ["service-registry-credentials", orgId, serviceId] });
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <section className="card p-4">
      <h2 className="text-[13px] font-semibold">Private image registry</h2>
      <p className="mt-1 text-xs text-muted">Credentials are encrypted at rest and sent only to the matching service deployment. The password is never shown again. Changes apply on the next deploy or rollback.</p>
      {query.isError && <div className="mt-3"><ErrorBanner message={errorMessage(query.error)} /></div>}
      {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
      {saved && <div className="mt-3 rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">Registry credentials saved.</div>}
      {query.data?.configured && <p className="mt-3 text-xs text-ok">Credentials configured for <span className="font-mono">{query.data.host}</span> as <span className="font-mono">{query.data.username}</span>.</p>}
      <form onSubmit={save} className="mt-4 grid gap-3 sm:grid-cols-2">
        <Field label="Registry host" htmlFor="registry-host" hint="For example registry.example.com:5000. Do not include https:// or a repository path.">
          <input id="registry-host" className="input font-mono text-xs" value={host} onChange={(event) => setHost(event.target.value)} required maxLength={255} disabled={!access.has("service.secrets.manage")} />
        </Field>
        <Field label="Username" htmlFor="registry-username"><input id="registry-username" className="input" value={username} onChange={(event) => setUsername(event.target.value)} required maxLength={256} autoComplete="username" disabled={!access.has("service.secrets.manage")} /></Field>
        <Field label="Password or access token" htmlFor="registry-password" hint="Re-enter to replace the saved credential."><input id="registry-password" className="input" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required maxLength={4096} autoComplete="new-password" disabled={!access.has("service.secrets.manage")} /></Field>
        {access.has("service.secrets.manage") && <div className="flex items-end gap-2">
          <Button variant="primary" type="submit" loading={busy} disabled={query.isLoading || query.isError || !host.trim() || !username.trim() || !password}>Save credential</Button>
          {query.data?.configured && <Button type="button" variant="danger" disabled={busy} onClick={() => setRemoveOpen(true)}>Remove</Button>}
        </div>}
      </form>
      {!access.has("service.secrets.manage") && <p className="mt-3 text-xs text-subtle">You need the service secrets permission to change registry credentials.</p>}
      <Modal open={removeOpen} onOpenChange={setRemoveOpen} title="Remove registry credentials?" description="The next deployment will use public access or matching platform registry credentials.">
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setRemoveOpen(false)}>Cancel</Button><Button variant="danger" loading={busy} onClick={() => void remove()}>Remove credentials</Button></div>
      </Modal>
    </section>
  );
}

function PersistentVolumeBackups({ orgId, serviceId, nodeId, persistentMountPath, status }: { orgId: string; serviceId: string; nodeId: string | null; persistentMountPath: string | null; status: string }) {
  const qc = useQueryClient();
  const access = useResourceAccess("service", serviceId);
  const [targetId, setTargetId] = useState("");
  const [recoveryNodeId, setRecoveryNodeId] = useState("");
  const [sourceFenced, setSourceFenced] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleSettings, setScheduleSettings] = useState({ enabled: false, intervalHours: 24 as 24 | 168, retentionCount: 7 });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const backups = useQuery({
    queryKey: ["service-volume-backups", orgId, serviceId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/volume/backups", { params: { path: { orgId, serviceId } } })),
    enabled: !!persistentMountPath && access.has("backups.view"),
    refetchInterval: (query) => query.state.data?.items.some((backup) => backup.status === "running" || backup.status === "deleting") || query.state.data?.restores.some((restore) => restore.status === "pending") ? 5000 : false,
  });
  useEffect(() => {
    if (backups.data?.backupSchedule) setScheduleSettings({ enabled: backups.data.backupSchedule.enabled, intervalHours: backups.data.backupSchedule.intervalHours === 168 ? 168 : 24, retentionCount: backups.data.backupSchedule.retentionCount });
  }, [backups.data?.backupSchedule]);
  const services = useQuery({
    queryKey: ["services", orgId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services", { params: { path: { orgId }, query: {} } })),
    enabled: !!persistentMountPath && access.has("backups.restore"),
  });
  const failover = useQuery({
    queryKey: ["service-failover", orgId, serviceId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/failover", { params: { path: { orgId, serviceId } } })),
    enabled: !!persistentMountPath && access.has("backups.restore"),
  });
  const targets = (services.data?.items ?? []).filter((target) => target.id !== serviceId && !!target.persistentMountPath && target.status === "stopped" && !!target.node?.connected && target.node.id !== nodeId);

  async function createBackup() {
    setBusyId("create"); setError(null); setNotice(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/volume/backups", { params: { path: { orgId, serviceId } } }));
      setNotice("Backup queued. It will appear here when the node finishes uploading it.");
      await qc.invalidateQueries({ queryKey: ["service-volume-backups", orgId, serviceId] });
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusyId(""); }
  }

  async function saveSchedule(enabled = scheduleSettings.enabled) {
    setScheduleBusy(true); setError(null); setNotice(null);
    try {
      const result = await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/volume/backup-schedule", {
        params: { path: { orgId, serviceId } }, body: { ...scheduleSettings, enabled },
      }));
      setScheduleSettings({ enabled: result.enabled, intervalHours: result.intervalHours === 168 ? 168 : 24, retentionCount: result.retentionCount });
      setNotice(result.enabled ? "Automatic backups enabled. Arcten creates the next recovery point when the service is stopped." : "Automatic backups paused.");
      await qc.invalidateQueries({ queryKey: ["service-volume-backups", orgId, serviceId] });
    } catch (cause) { setError(errorMessage(cause)); } finally { setScheduleBusy(false); }
  }

  async function deleteBackup(backupId: string) {
    setBusyId(backupId); setError(null); setNotice(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/volume/backups/{backupId}", { params: { path: { orgId, serviceId, backupId } } }));
      await qc.invalidateQueries({ queryKey: ["service-volume-backups", orgId, serviceId] });
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusyId(""); }
  }

  async function protectBackup(backupId: string, protect: boolean) {
    setBusyId(backupId); setError(null); setNotice(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/volume/backups/{backupId}/protection", {
        params: { path: { orgId, serviceId, backupId } }, body: { protected: protect },
      }));
      await qc.invalidateQueries({ queryKey: ["service-volume-backups", orgId, serviceId] });
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusyId(""); }
  }

  async function restoreBackup(backupId: string) {
    const target = targets.find((item) => item.id === targetId);
    if (!target || !window.confirm(`Restore this backup into ${target.name}? The target must be stopped and its persistent volume must be empty.`)) return;
    setBusyId(backupId); setError(null); setNotice(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/volume/restore", { params: { path: { orgId, serviceId: target.id } }, body: { backupId, confirm: true } }));
      setNotice(`Recovery queued for ${target.name}. Keep it stopped until the operation succeeds and you have checked the restored data.`);
      await qc.invalidateQueries({ queryKey: ["service-volume-backups", orgId, serviceId] });
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusyId(""); }
  }

  async function recoverServiceOnNode(backupId: string) {
    const target = failover.data?.recoveryNodes.find((item) => item.id === recoveryNodeId);
    if (!target || !sourceFenced || !window.confirm(`Restore this recovery point and start the service on ${target.name}? The source volume will be preserved.`)) return;
    setBusyId(`failover:${backupId}`); setError(null); setNotice(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/failover/restore-from-backup", {
        params: { path: { orgId, serviceId } }, body: { backupId, targetNodeId: target.id, confirm: true, sourceFenced: true },
      }));
      setNotice(`Recovery queued for ${target.name}. Arcten will restore the volume before starting the last healthy revision.`);
      setSourceFenced(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["service-volume-backups", orgId, serviceId] }),
        qc.invalidateQueries({ queryKey: ["service-failover", orgId, serviceId] }),
      ]);
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusyId(""); }
  }

  if (!persistentMountPath) return null;
  return (
    <section className="card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 className="text-[13px] font-semibold">Persistent data backups</h2><p className="mt-1 max-w-2xl text-xs text-muted">Create a checksum-verified off-node copy while this service is stopped, then recover it to an empty persistent volume on another node. Recovery leaves the source volume untouched.</p></div>
        {access.has("backups.manage") && <Button size="sm" variant="secondary" loading={busyId === "create"} disabled={status !== "stopped" || backups.isLoading || backups.isError} onClick={() => void createBackup()}>Back up data</Button>}
      </div>
      {access.has("backups.manage") && <div className="mt-4 rounded border border-line p-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex items-center gap-2 pb-2 text-xs"><input type="checkbox" checked={scheduleSettings.enabled} onChange={(event) => setScheduleSettings((current) => ({ ...current, enabled: event.target.checked }))} /> Enable automatic backups</label>
          <Field label="Frequency" htmlFor="volume-backup-frequency"><select id="volume-backup-frequency" className="input" value={scheduleSettings.intervalHours} onChange={(event) => setScheduleSettings((current) => ({ ...current, intervalHours: Number(event.target.value) as 24 | 168 }))}><option value={24}>Daily</option><option value={168}>Weekly</option></select></Field>
          <Field label="Keep recovery points" htmlFor="volume-backup-retention"><input id="volume-backup-retention" className="input w-24" type="number" min={1} max={100} value={scheduleSettings.retentionCount} onChange={(event) => setScheduleSettings((current) => ({ ...current, retentionCount: Number(event.target.value) }))} /></Field>
          <Button size="sm" variant="secondary" loading={scheduleBusy} disabled={backups.isLoading || backups.isError || scheduleSettings.retentionCount < 1 || scheduleSettings.retentionCount > 100} onClick={() => void saveSchedule()}>{backups.data?.backupSchedule ? "Save schedule" : "Save backup settings"}</Button>
          <Button size="sm" variant={scheduleSettings.enabled ? "secondary" : "primary"} loading={scheduleBusy} disabled={backups.isLoading || backups.isError} onClick={() => void saveSchedule(!scheduleSettings.enabled)}>{scheduleSettings.enabled ? "Pause" : "Enable"}</Button>
        </div>
        {backups.data?.backupSchedule?.nextRunAt && <p className="mt-2 text-2xs text-subtle">Next eligible backup {new Date(backups.data.backupSchedule.nextRunAt).toLocaleString()}. The service must already be stopped; Arcten will defer the backup while it is running.</p>}
        {backups.data?.backupSchedule?.lastError && <p className="mt-1 text-xs text-danger">{backups.data.backupSchedule.lastError}</p>}
      </div>}
      {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
      {notice && <p className="mt-3 text-xs text-ok">{notice}</p>}
      {backups.isError && <div className="mt-3"><ErrorBanner message={errorMessage(backups.error)} /></div>}
      <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <Field label="Recovery target service" htmlFor="volume-recovery-target" hint="Choose a stopped service with persistent storage on another connected node. Its volume must be empty.">
          <select id="volume-recovery-target" className="input" value={targetId} onChange={(event) => setTargetId(event.target.value)} disabled={!access.has("backups.restore") || services.isLoading || targets.length === 0}>
            <option value="">Select a recovery target</option>
            {targets.map((target) => <option key={target.id} value={target.id}>{target.name} · {target.node?.name}</option>)}
          </select>
        </Field>
        {services.isError && <p className="text-xs text-danger">{errorMessage(services.error)}</p>}
      </div>
      {failover.data?.recoveryNodes.length ? <div className="mt-4 rounded border border-amber-500/30 bg-amber-500/[.04] p-3">
        <h3 className="text-xs font-medium">Recover this service onto another node</h3>
        <p className="mt-1 text-xs text-muted">Arcten restores onto the recovery node before starting the last healthy revision. This is a manual cutover; automatic failover does not replicate persistent data.</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_1fr]">
          <Field label="Recovery node" htmlFor="service-recovery-node">
            <select id="service-recovery-node" className="input" value={recoveryNodeId} onChange={(event) => setRecoveryNodeId(event.target.value)}>
              <option value="">Select a connected node</option>
              {failover.data.recoveryNodes.map((target) => <option key={target.id} value={target.id}>{target.name} · {target.roles.filter((role) => role === "web" || role === "general").join(", ")}</option>)}
            </select>
          </Field>
          <label className="flex items-center gap-2 self-end pb-2 text-xs"><input type="checkbox" checked={sourceFenced} onChange={(event) => setSourceFenced(event.target.checked)} /> I have stopped or externally fenced the source.</label>
        </div>
        <p className="mt-2 text-2xs text-subtle">For a connected source, Arcten verifies the service is stopped. For a disconnected source, this records your external fencing attestation. The original volume remains in place.</p>
      </div> : null}
      {failover.isError && <div className="mt-3"><ErrorBanner message={errorMessage(failover.error)} /></div>}
      <div className="mt-3 divide-y divide-line rounded border border-line">
        {!access.has("backups.view") ? <p className="px-3 py-4 text-center text-xs text-muted">You need backup view access to see recovery points.</p>
          : !backups.data ? <p className="px-3 py-4 text-center text-xs text-muted">Loading backups…</p>
            : backups.data.items.length === 0 ? <p className="px-3 py-4 text-center text-xs text-muted">No off-node backups yet.</p>
          : backups.data.items.map((backup) => (
            <div key={backup.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-xs">
              <Badge tone="neutral">{backup.source}</Badge>
              <Badge tone={backup.status === "succeeded" ? "ok" : backup.status === "failed" ? "danger" : "neutral"}>{backup.status}</Badge>
              {backup.protectedAt && <Badge tone="accent">protected</Badge>}
              <span className="text-subtle">{timeAgo(backup.createdAt)}</span>
              <span className="font-mono text-subtle">{backup.sha256 ? `${backup.sha256.slice(0, 12)}…` : "checksum pending"}</span>
              {backup.sizeBytes != null && <span className="text-subtle">{(backup.sizeBytes / 1024 / 1024).toFixed(1)} MiB</span>}
              {backup.error && <span className="basis-full text-danger">{backup.error}</span>}
              <span className="flex-1" />
              {backup.status === "succeeded" && access.has("backups.restore") && <Button size="sm" variant="secondary" disabled={!targetId || busyId === backup.id} loading={busyId === backup.id} onClick={() => void restoreBackup(backup.id)}>Recover</Button>}
              {backup.status === "succeeded" && access.has("backups.restore") && !!failover.data?.recoveryNodes.length && <Button size="sm" variant="primary" disabled={!recoveryNodeId || !sourceFenced || busyId === `failover:${backup.id}`} loading={busyId === `failover:${backup.id}`} onClick={() => void recoverServiceOnNode(backup.id)}>Recover service</Button>}
              {backup.status === "succeeded" && backup.source === "scheduled" && access.has("backups.manage") && <Button size="sm" variant="ghost" disabled={busyId === backup.id} loading={busyId === backup.id} onClick={() => void protectBackup(backup.id, !backup.protectedAt)}>{backup.protectedAt ? "Release" : "Protect"}</Button>}
              {backup.status === "succeeded" && access.has("backups.manage") && <Button size="sm" variant="ghost" disabled={busyId === backup.id || !!backup.protectedAt} loading={busyId === backup.id} onClick={() => void deleteBackup(backup.id)}>Delete</Button>}
            </div>
          ))}
      </div>
      {!!backups.data?.restores.length && <div className="mt-4 space-y-2">
        <h3 className="text-xs font-medium">Recovery history</h3>
        {backups.data.restores.map((restore) => <div key={restore.id} className="flex flex-wrap items-center gap-2 text-xs">
          <Badge tone={restore.status === "succeeded" ? "ok" : restore.status === "failed" ? "danger" : "neutral"}>{restore.status}</Badge>
          <span>to {restore.targetServiceName}</span><span className="text-subtle">{timeAgo(restore.createdAt)}</span>
          {restore.error && <span className="basis-full text-danger">{restore.error}</span>}
        </div>)}
      </div>}
      <p className="mt-3 text-2xs text-subtle">Backup and recovery storage must be configured in Settings → Backup storage. Recovery refuses to write into a target volume that already contains files.</p>
    </section>
  );
}

function MoveToProjectCard({ orgId, service, onMoved }: { orgId: string; service: { id: string; name: string; projectId: string; projectName: string; resourceVersion: number }; onMoved: () => void }) {
  const projects = useQuery({
    queryKey: ["projects", orgId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId } } })),
  });
  const others = projects.data?.items.filter((p) => p.id !== service.projectId) ?? [];
  const [targetId, setTargetId] = useState("");
  const move = useMutation({
    mutationFn: () => unwrap(api.PATCH("/api/v1/organizations/{orgId}/services/{serviceId}", { params: { path: { orgId, serviceId: service.id } }, body: { resourceVersion: service.resourceVersion, projectId: targetId } })),
    onSuccess: () => { setTargetId(""); onMoved(); },
  });
  if (!others.length && !projects.isLoading) return null;
  return (
    <section className="card p-4">
      <h2 className="flex items-center gap-2 text-[13px] font-semibold"><FolderInput className="h-4 w-4" /> Move to project</h2>
      <p className="mt-1 text-xs text-muted">Move <strong>{service.name}</strong> from <strong>{service.projectName}</strong> to another project in this organization.</p>
      {move.error && <div className="mt-2"><ErrorBanner message={errorMessage(move.error)} /></div>}
      <div className="mt-3 flex items-end gap-2">
        <Field label="Target project" htmlFor="mv-proj">
          <select id="mv-proj" className="input text-sm" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">Select a project</option>
            {others.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
        <Button variant="secondary" loading={move.isPending} disabled={!targetId} onClick={() => move.mutate()}>Move</Button>
      </div>
    </section>
  );
}

const SETTING_LABELS: Record<string, string> = {
  name: "Name", branch: "Branch", dockerfilePath: "Dockerfile path", port: "Port", portAuto: "Detect port automatically", healthPath: "Health check path",
  healthTimeout: "Health check timeout (s)", cpu: "CPU (vCPU)", mem: "Memory (MiB)", diskGiB: "Disk reservation (GiB)",
  persistentMountPath: "Persistent mount path", persistentDataGiB: "Persistent data limit (GiB)", persistentDataInodes: "Persistent inode limit",
  startCommand: "Start command", autoDeploy: "Auto-deploy on push", autoUpdate: "Check for new commits (min)",
};
function settingsLines(f: Record<string, string | boolean>) {
  return Object.fromEntries(Object.entries(f).map(([k, v]) => [SETTING_LABELS[k] ?? k, typeof v === "boolean" ? (v ? "on" : "off") : v === "" ? "(none)" : v]));
}

export default function SettingsTab() {
  const { service: s, refresh } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", s.id);
  const router = useRouter();
  const qc = useQueryClient();
  const editable = access.has("service.settings.edit");
  const canRetryFailover = access.has("service.deploy");
  const failover = useQuery({
    queryKey: ["service-failover", org.id, s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/failover", { params: { path: { orgId: org.id, serviceId: s.id } } })),
    refetchInterval: (query) => query.state.data?.enabled ? 5000 : false,
  });
  const ghInstallationId = s.source.githubInstallationId;
  const ghRepoFullName = s.source.repoFullName;
  const branches = useQuery({
    queryKey: ["gh-branches", org.id, ghInstallationId, ghRepoFullName],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/github/installations/{installationId}/branches", { params: { path: { orgId: org.id, installationId: ghInstallationId! }, query: { repo: ghRepoFullName! } } })),
    enabled: !!ghInstallationId && !!ghRepoFullName,
  });
  const [failoverDelay, setFailoverDelay] = useState("2");
  const [failoverBusy, setFailoverBusy] = useState(false);
  useEffect(() => { if (failover.data) setFailoverDelay(String(failover.data.delayMinutes)); }, [failover.data?.delayMinutes]);
  const init = () => ({
    name: s.name, branch: s.source.branch ?? "", dockerfilePath: s.source.dockerfilePath, port: String(s.port ?? 3000), portAuto: s.portAuto,
    healthPath: s.healthPath, healthTimeout: String(s.healthTimeoutSeconds), strategy: s.deployStrategy, stabilisation: String(s.stabilisationSeconds), scanPolicy: s.imageScanPolicy, cpu: String(s.cpuMillis / 1000), mem: String(Math.round(s.memoryBytes / 1048576)), diskGiB: String(s.diskBytes / 1024 ** 3),
    persistentMountPath: s.persistentMountPath ?? "", persistentDataGiB: String((s.persistentDataLimitBytes ?? 10 * 1024 ** 3) / 1024 ** 3), persistentDataInodes: String(s.persistentDataLimitInodes ?? 100000),
    startCommand: s.startCommand ?? "", autoDeploy: s.source.autoDeploy,
    autoUpdate: s.source.autoUpdateIntervalMinutes == null ? "" : String(s.source.autoUpdateIntervalMinutes),
  });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [s.resourceVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState(false);
  const [review, setReview] = useState(false);
  const base = useMemo(init, [s.resourceVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const changedKeys = (Object.keys(f) as (keyof typeof f)[]).filter((k) => f[k] !== base[k]);
  const dirty = editable && changedKeys.length > 0;

  const set = (k: keyof ReturnType<typeof init>) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });

  function requestSave(e?: FormEvent) {
    e?.preventDefault();
    if (!dirty) return;
    setError(null); setReview(true);
  }

  async function save() {
    setBusy(true); setErrors({}); setError(null); setSaved(false);
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}/services/{serviceId}", {
        params: { path: { orgId: org.id, serviceId: s.id } },
        body: {
          resourceVersion: s.resourceVersion, name: f.name, branch: f.branch, dockerfilePath: f.dockerfilePath, port: Number(f.port), portAuto: f.portAuto,
          healthPath: f.healthPath, healthTimeoutSeconds: Number(f.healthTimeout), deployStrategy: f.strategy, stabilisationSeconds: Number(f.stabilisation), imageScanPolicy: f.scanPolicy, cpuMillis: Math.round(Number(f.cpu) * 1000),
          memoryBytes: Math.round(Number(f.mem) * 1048576), startCommand: f.startCommand.trim() || null, autoDeploy: f.autoDeploy,
          ...(s.source.type !== "image" ? { autoUpdateIntervalMinutes: f.autoUpdate ? Number(f.autoUpdate) : null } : {}),
          diskBytes: Math.round(Number(f.diskGiB) * 1024 ** 3),
          persistentMountPath: f.persistentMountPath.trim() || null,
          ...(f.persistentMountPath.trim() ? { persistentDataLimitBytes: Math.round(Number(f.persistentDataGiB) * 1024 ** 3), persistentDataLimitInodes: Number(f.persistentDataInodes) } : {}),
        },
      }));
      refresh();
      setSaved(true);
      setReview(false);
    } catch (err) {
      setReview(false);
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
    } finally { setBusy(false); }
  }

  const removeAction = useConfirmedAction(async ({ confirmed }) => {
    await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}", {
      params: { path: { orgId: org.id, serviceId: s.id }, query: confirmed ? { confirmed: "true" } : {} }, body: { confirmSlug: s.slug },
    }));
    await qc.invalidateQueries({ queryKey: ["services", org.id] });
    setDel(false);
    router.replace("/services");
  }, { actionLabel: "Delete service" });

  async function saveFailover(enabled: boolean) {
    setFailoverBusy(true); setError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/failover", {
        params: { path: { orgId: org.id, serviceId: s.id } }, body: { enabled, delayMinutes: Number(failoverDelay) },
      }));
      await qc.invalidateQueries({ queryKey: ["service-failover", org.id, s.id] });
    } catch (err) { setError(errorMessage(err)); } finally { setFailoverBusy(false); }
  }

  async function retryFailover() {
    setFailoverBusy(true); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/failover/retry", { params: { path: { orgId: org.id, serviceId: s.id } } }));
      await qc.invalidateQueries({ queryKey: ["service-failover", org.id, s.id] });
    } catch (err) { setError(errorMessage(err)); } finally { setFailoverBusy(false); }
  }

  return (
    <div className="max-w-3xl space-y-6">
      {error && <ErrorBanner message={error} />}
      {saved && <div className="rounded-md border border-ok/30 bg-ok/[.07] px-3 py-2.5 text-[13px]">Saved. Build settings apply on the next deploy; runtime settings on the next deploy or redeploy.</div>}
      {(s.kind === "web_application" || s.kind === "static_site") && <section className="card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div><h2 className="text-[13px] font-semibold">Cold failover</h2><p className="mt-1 max-w-2xl text-xs text-muted">Arcten can recover the last published image after this node disconnects or a connected service stays unhealthy. For an unhealthy service, Arcten confirms the source container is stopped before starting it elsewhere.</p></div>
          {failover.data && <Badge tone={failover.data.enabled ? "ok" : "neutral"}>{failover.data.enabled ? "Enabled" : "Disabled"}</Badge>}
        </div>
        {failover.isError && <div className="mt-3"><ErrorBanner message={errorMessage(failover.error)} /></div>}
        {failover.data && <>
          <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <Field label="Failover delay (minutes)" htmlFor="failover-delay" hint="For node loss, this confirms the disconnect. For an unhealthy service, this waits from its first consecutive failed health probe.">
              <input id="failover-delay" className="input max-w-40" type="number" min={1} max={60} value={failoverDelay} onChange={(e) => setFailoverDelay(e.target.value)} disabled={!editable} />
            </Field>
            {editable && <Button variant={failover.data.enabled ? "secondary" : "primary"} loading={failoverBusy} disabled={!failover.data.enabled && !failover.data.eligible} onClick={() => void saveFailover(!failover.data!.enabled)}>{failover.data.enabled ? "Disable failover" : "Enable failover"}</Button>}
          </div>
          {!failover.data.eligible && !failover.data.enabled && <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-muted">{failover.data.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
          {failover.data.volumeRecovery && <div className="mt-3 rounded border border-line bg-surface-2 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">Persistent-volume recovery point</span>
              <Badge tone={!failover.data.volumeRecovery.backupScheduleEnabled ? "neutral" : failover.data.volumeRecovery.withinSchedule ? "ok" : "danger"}>
                {!failover.data.volumeRecovery.backupScheduleEnabled ? "Schedule disabled" : failover.data.volumeRecovery.withinSchedule ? "Within schedule" : "Stale or missing"}
              </Badge>
            </div>
            <p className="mt-1 text-muted">
              {failover.data.volumeRecovery.latestBackupAt ? `Last verified off-node copy ${timeAgo(failover.data.volumeRecovery.latestBackupAt)}.` : "No verified off-node copy yet."}
              {failover.data.volumeRecovery.backupScheduleEnabled && failover.data.volumeRecovery.intervalHours != null
                ? ` Scheduled every ${failover.data.volumeRecovery.intervalHours === 24 ? "day" : "week"}.`
                : " Automatic backups are not enabled."}
              {" Automatic cold failover still does not restore persistent volumes."}
            </p>
          </div>}
          {failover.data.attempts.length > 0 && <div className="mt-4 space-y-2 border-t border-line pt-3">
            <h3 className="text-xs font-medium">Recent recovery attempts</h3>
            {failover.data.attempts.map((attempt) => <div key={attempt.id} className="flex flex-wrap items-center gap-2 text-xs"><Badge tone={attempt.status === "succeeded" ? "ok" : attempt.status === "failed" || attempt.status === "needs_operator" ? "danger" : "neutral"}>{attempt.status.replace("_", " ")}</Badge><Badge tone="neutral">{attempt.mode === "persistent_recovery" ? "volume recovery" : "stateless"}</Badge><span>{attempt.stage}</span><span className="text-subtle">{attempt.sourceNode ?? "Unknown source"} → {attempt.targetNode ?? "No target"} · {timeAgo(attempt.startedAt)}</span>{attempt.error && <span className="basis-full text-danger">{attempt.error}</span>}{attempt.mode === "stateless" && (attempt.status === "needs_operator" || attempt.status === "failed") && canRetryFailover && <Button size="sm" variant="secondary" loading={failoverBusy} onClick={() => void retryFailover()}>Retry after fixing</Button>}</div>)}
          </div>}
        </>}
      </section>}
      {s.source.type === "image" && <RegistryCredentialsCard orgId={org.id} serviceId={s.id} />}
      <PersistentVolumeBackups orgId={org.id} serviceId={s.id} nodeId={s.node?.id ?? null} persistentMountPath={s.persistentMountPath} status={s.status} />
      <form onSubmit={requestSave} className="card divide-y divide-line">
        <fieldset className="grid gap-4 p-4 sm:grid-cols-2" disabled={!editable}>
          <legend className="sr-only">General</legend>
          <Field label="Name" htmlFor="st-name" error={errors.name}><input id="st-name" className="input" value={f.name} onChange={set("name")} /></Field>
          {s.source.type === "github" && branches.data ? (
            <Field label="Branch" htmlFor="st-branch" error={errors.branch}>
              <select id="st-branch" className="input font-mono text-xs" value={f.branch} onChange={(e) => setF({ ...f, branch: e.target.value })}>
                {!branches.data.items.some((b) => b.name === f.branch) && <option value={f.branch}>{f.branch}</option>}
                {branches.data.items.map((b) => <option key={b.name} value={b.name}>{b.name}{b.isDefault ? " (default)" : ""}</option>)}
              </select>
            </Field>
          ) : (
            <Field label="Branch" htmlFor="st-branch" error={errors.branch} hint={s.source.type === "github" && branches.isLoading ? "Loading branches\u2026" : undefined}><input id="st-branch" className="input font-mono text-xs" value={f.branch} onChange={set("branch")} /></Field>
          )}
          <Field label="Dockerfile path" htmlFor="st-df" error={errors.dockerfilePath}><input id="st-df" className="input font-mono text-xs" value={f.dockerfilePath} onChange={set("dockerfilePath")} /></Field>
          <Field label="Start command" htmlFor="st-cmd" hint="Optional. Overrides the image's CMD."><input id="st-cmd" className="input font-mono text-xs" value={f.startCommand} onChange={set("startCommand")} /></Field>
          {s.source.type === "github" && (
            <label className="flex items-center gap-2 text-[13px] sm:col-span-2"><input type="checkbox" checked={f.autoDeploy} onChange={set("autoDeploy")} /> Deploy automatically on push to <span className="font-mono text-xs">{f.branch}</span></label>
          )}
          {s.source.type !== "image" && (
            <Field label="Check for new commits" htmlFor="st-autoupdate"
              hint={s.source.autoUpdateLastError ? `Last check failed: ${s.source.autoUpdateLastError}` : s.source.autoUpdateCheckedAt ? `Last checked ${new Date(s.source.autoUpdateCheckedAt).toLocaleString()}. Deploys only when ${f.branch} has a commit not deployed before.` : `Polls ${f.branch || "the branch"} and deploys any new commit.`}>
              <select id="st-autoupdate" className="input text-xs" value={f.autoUpdate} onChange={(e) => setF({ ...f, autoUpdate: e.target.value })}>
                <option value="">Off</option>
                <option value="5">Every 5 minutes</option>
                <option value="15">Every 15 minutes</option>
                <option value="60">Hourly</option>
                <option value="360">Every 6 hours</option>
                <option value="1440">Daily</option>
                <option value="10080">Weekly</option>
              </select>
            </Field>
          )}
        </fieldset>
        <fieldset className="grid gap-4 p-4 sm:grid-cols-2" disabled={!editable}>
          <legend className="sr-only">Runtime</legend>
          <div>
            <Field label="Port" htmlFor="st-port" error={errors.port} hint={f.portAuto ? "Given to the app as PORT. Each deploy checks where the app really listens and updates this if it differs." : undefined}><input id="st-port" className="input" inputMode="numeric" value={f.port} onChange={set("port")} /></Field>
            {(s.kind === "web_application" || s.kind === "static_site") && <label className="mt-2 flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={f.portAuto} onChange={set("portAuto")} /> Detect automatically</label>}
          </div>
          <Field label="Health check path" htmlFor="st-hp" error={errors.healthPath}><input id="st-hp" className="input font-mono text-xs" value={f.healthPath} onChange={set("healthPath")} /></Field>
          <Field label="Health check timeout (seconds)" htmlFor="st-ht" error={errors.healthTimeoutSeconds}><input id="st-ht" className="input" inputMode="numeric" value={f.healthTimeout} onChange={set("healthTimeout")} /></Field>
          <div />
          {s.kind !== "scheduled_job" && <>
            <Field label="Deploy strategy" htmlFor="st-strat" hint={f.strategy === "recreate" ? "Stops the current revision before starting the new one. Brief downtime." : "Starts the new revision beside the current one and switches traffic only once it is healthy."}>
              <select id="st-strat" className="input" value={f.strategy} onChange={(e) => setF({ ...f, strategy: e.target.value as "blue_green" | "recreate" })}>
                <option value="blue_green">Blue/green (zero downtime)</option>
                <option value="recreate">Recreate</option>
              </select>
            </Field>
            <Field label="Monitoring window (seconds)" htmlFor="st-stab" error={errors.stabilisationSeconds} hint="After the switch, the new revision is watched this long while the previous one stays ready. A restart or 3 failed health checks rolls back automatically. 0 turns it off."><input id="st-stab" className="input" inputMode="numeric" value={f.stabilisation} onChange={set("stabilisation")} /></Field>
            <Field label="Image scan policy" htmlFor="st-scan" hint={f.scanPolicy === "warn" ? "Fixable critical vulnerabilities and critical image misconfigurations are logged but don't stop the deploy. Embedded secrets still block." : "Fixable critical vulnerabilities, critical image misconfigurations and embedded secrets stop the deploy."}>
              <select id="st-scan" className="input" value={f.scanPolicy} onChange={(e) => setF({ ...f, scanPolicy: e.target.value as "block" | "warn" })}>
                <option value="block">Block (recommended)</option>
                <option value="warn">Warn only</option>
              </select>
            </Field>
          </>}
          <Field label="CPU (vCPU)" htmlFor="st-cpu" error={errors.cpuMillis}><input id="st-cpu" className="input" inputMode="decimal" value={f.cpu} onChange={set("cpu")} /></Field>
          <Field label="Memory (MiB)" htmlFor="st-mem" error={errors.memoryBytes} hint="Must fit on the node."><input id="st-mem" className="input" inputMode="numeric" value={f.mem} onChange={set("mem")} /></Field>
          <Field label="Disk reservation (GiB)" htmlFor="st-disk" error={errors.diskBytes} hint="Reserved against node free space and used as the Docker writable-layer limit where supported. A configured persistent mount has its own separately reserved XFS quota."><input id="st-disk" className="input" inputMode="decimal" value={f.diskGiB} onChange={set("diskGiB")} /></Field>
          {(s.kind === "web_application" || s.kind === "background_worker") && <div className="rounded border border-line p-3 sm:col-span-2">
            <h3 className="text-[13px] font-medium">Persistent data</h3>
            <p className="mt-1 text-xs text-muted">A node-local directory that survives deploys. The hard XFS quota and full limit are reserved against node disk. Use Persistent data backups on this page for stopped-service backups and recovery onto an empty volume on another node. Once attached, this volume cannot be detached through the panel.</p>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Field label="Container mount path" htmlFor="st-persist-path" error={errors.persistentMountPath} hint="Leave blank to keep this service ephemeral; an attached path cannot be removed."><input id="st-persist-path" className="input font-mono text-xs" value={f.persistentMountPath} onChange={set("persistentMountPath")} placeholder="/app/data" /></Field>
              <Field label="Data limit (GiB)" htmlFor="st-persist-size" error={errors.persistentDataLimitBytes} hint="Only increases are supported; larger limits reserve more node disk."><input id="st-persist-size" className="input" type="number" min={0.0625} max={1024} step="0.5" value={f.persistentDataGiB} onChange={set("persistentDataGiB")} disabled={!f.persistentMountPath} /></Field>
              <Field label="Inode limit" htmlFor="st-persist-inodes" error={errors.persistentDataLimitInodes}><input id="st-persist-inodes" className="input" type="number" min={1000} max={10000000} step={1000} value={f.persistentDataInodes} onChange={set("persistentDataInodes")} disabled={!f.persistentMountPath} /></Field>
            </div>
          </div>}
        </fieldset>
      </form>
      <SaveBar dirty={dirty} count={changedKeys.length} saving={busy} saveLabel="Review and save" onSave={() => requestSave()} onDiscard={() => { setF(base); setErrors({}); }} />
      <ReviewChangesModal open={review} onOpenChange={setReview} busy={busy} onConfirm={() => void save()}
        description="Build settings apply on the next deploy; runtime settings on the next deploy or redeploy."
        before={toKeyValueText(settingsLines(base))} after={toKeyValueText(settingsLines(f))} />

      {editable && <MoveToProjectCard orgId={org.id} service={s} onMoved={refresh} />}
      {access.has("service.delete") && <TransferService service={{ id: s.id, name: s.name, slug: s.slug }} />}
      {editable && (
        <section className="card border-danger/30 p-4">
          <h2 className="text-[13px] font-semibold text-danger">Delete service</h2>
          <p className="mt-1 text-sm text-muted">Stops and removes its containers and routes on {s.node?.name ?? "its node"}, and releases its reserved capacity. Deployment history is kept in the audit log.</p>
          <Button variant="danger" className="mt-3" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDel(true)}>Delete service</Button>
        </section>
      )}
      <DangerConfirm open={del} onOpenChange={setDel} title={`Delete ${s.name}?`} name={s.slug} confirmLabel="Delete service"
        busy={removeAction.busy} error={removeAction.error} onConfirm={() => void removeAction.execute()} />
      {removeAction.dialog}
    </div>
  );
}
