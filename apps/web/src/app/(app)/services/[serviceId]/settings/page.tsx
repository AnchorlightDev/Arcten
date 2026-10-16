"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field, Modal, timeAgo } from "@/components/ui";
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
  const [failoverDelay, setFailoverDelay] = useState("2");
  const [failoverBusy, setFailoverBusy] = useState(false);
  useEffect(() => { if (failover.data) setFailoverDelay(String(failover.data.delayMinutes)); }, [failover.data?.delayMinutes]);
  const init = () => ({
    name: s.name, branch: s.source.branch ?? "", dockerfilePath: s.source.dockerfilePath, port: String(s.port ?? 3000),
    healthPath: s.healthPath, healthTimeout: String(s.healthTimeoutSeconds), cpu: String(s.cpuMillis / 1000), mem: String(Math.round(s.memoryBytes / 1048576)), diskGiB: String(s.diskBytes / 1024 ** 3),
    startCommand: s.startCommand ?? "", autoDeploy: s.source.autoDeploy,
  });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [s.resourceVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState(false);
  const [confirm, setConfirm] = useState("");

  const set = (k: keyof ReturnType<typeof init>) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null); setSaved(false);
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}/services/{serviceId}", {
        params: { path: { orgId: org.id, serviceId: s.id } },
        body: {
          resourceVersion: s.resourceVersion, name: f.name, branch: f.branch, dockerfilePath: f.dockerfilePath, port: Number(f.port),
          healthPath: f.healthPath, healthTimeoutSeconds: Number(f.healthTimeout), cpuMillis: Math.round(Number(f.cpu) * 1000),
          memoryBytes: Math.round(Number(f.mem) * 1048576), startCommand: f.startCommand.trim() || null, autoDeploy: f.autoDeploy,
          diskBytes: Math.round(Number(f.diskGiB) * 1024 ** 3),
        },
      }));
      refresh();
      setSaved(true);
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
    } finally { setBusy(false); }
  }

  async function remove() {
    setBusy(true); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { confirmSlug: confirm } }));
      await qc.invalidateQueries({ queryKey: ["services", org.id] });
      router.replace("/services");
    } catch (err) { setError(errorMessage(err)); setBusy(false); }
  }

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
          {failover.data.attempts.length > 0 && <div className="mt-4 space-y-2 border-t border-line pt-3">
            <h3 className="text-xs font-medium">Recent recovery attempts</h3>
            {failover.data.attempts.map((attempt) => <div key={attempt.id} className="flex flex-wrap items-center gap-2 text-xs"><Badge tone={attempt.status === "succeeded" ? "ok" : attempt.status === "failed" || attempt.status === "needs_operator" ? "danger" : "neutral"}>{attempt.status.replace("_", " ")}</Badge><span>{attempt.stage}</span><span className="text-subtle">{attempt.sourceNode ?? "Unknown source"} → {attempt.targetNode ?? "No target"} · {timeAgo(attempt.startedAt)}</span>{attempt.error && <span className="basis-full text-danger">{attempt.error}</span>}{(attempt.status === "needs_operator" || attempt.status === "failed") && canRetryFailover && <Button size="sm" variant="secondary" loading={failoverBusy} onClick={() => void retryFailover()}>Retry after fixing</Button>}</div>)}
          </div>}
        </>}
      </section>}
      {s.source.type === "image" && <RegistryCredentialsCard orgId={org.id} serviceId={s.id} />}
      <form onSubmit={save} className="card divide-y divide-line">
        <fieldset className="grid gap-4 p-4 sm:grid-cols-2" disabled={!editable}>
          <legend className="sr-only">General</legend>
          <Field label="Name" htmlFor="st-name" error={errors.name}><input id="st-name" className="input" value={f.name} onChange={set("name")} /></Field>
          <Field label="Branch" htmlFor="st-branch" error={errors.branch}><input id="st-branch" className="input font-mono text-xs" value={f.branch} onChange={set("branch")} /></Field>
          <Field label="Dockerfile path" htmlFor="st-df" error={errors.dockerfilePath}><input id="st-df" className="input font-mono text-xs" value={f.dockerfilePath} onChange={set("dockerfilePath")} /></Field>
          <Field label="Start command" htmlFor="st-cmd" hint="Optional. Overrides the image's CMD."><input id="st-cmd" className="input font-mono text-xs" value={f.startCommand} onChange={set("startCommand")} /></Field>
          {s.source.type === "github" && (
            <label className="flex items-center gap-2 text-[13px] sm:col-span-2"><input type="checkbox" checked={f.autoDeploy} onChange={set("autoDeploy")} /> Deploy automatically on push to <span className="font-mono text-xs">{f.branch}</span></label>
          )}
        </fieldset>
        <fieldset className="grid gap-4 p-4 sm:grid-cols-2" disabled={!editable}>
          <legend className="sr-only">Runtime</legend>
          <Field label="Port" htmlFor="st-port" error={errors.port}><input id="st-port" className="input" inputMode="numeric" value={f.port} onChange={set("port")} /></Field>
          <Field label="Health check path" htmlFor="st-hp" error={errors.healthPath}><input id="st-hp" className="input font-mono text-xs" value={f.healthPath} onChange={set("healthPath")} /></Field>
          <Field label="Health check timeout (seconds)" htmlFor="st-ht" error={errors.healthTimeoutSeconds}><input id="st-ht" className="input" inputMode="numeric" value={f.healthTimeout} onChange={set("healthTimeout")} /></Field>
          <div />
          <Field label="CPU (vCPU)" htmlFor="st-cpu" error={errors.cpuMillis}><input id="st-cpu" className="input" inputMode="decimal" value={f.cpu} onChange={set("cpu")} /></Field>
          <Field label="Memory (MiB)" htmlFor="st-mem" error={errors.memoryBytes} hint="Must fit on the node."><input id="st-mem" className="input" inputMode="numeric" value={f.mem} onChange={set("mem")} /></Field>
          <Field label="Disk reservation (GiB)" htmlFor="st-disk" error={errors.diskBytes} hint="Reserved against node free space. Docker also enforces a writable-layer limit on supported storage drivers; mounted persistent data is not capped."><input id="st-disk" className="input" inputMode="decimal" value={f.diskGiB} onChange={set("diskGiB")} /></Field>
        </fieldset>
        {editable && <div className="flex justify-end p-3"><Button variant="primary" type="submit" loading={busy}>Save settings</Button></div>}
      </form>

      {editable && (
        <section className="card border-danger/30 p-4">
          <h2 className="text-[13px] font-semibold text-danger">Delete service</h2>
          <p className="mt-1 text-sm text-muted">Stops and removes its containers and routes on {s.node?.name ?? "its node"}, and releases its reserved capacity. Deployment history is kept in the audit log.</p>
          <Button variant="danger" className="mt-3" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDel(true)}>Delete service</Button>
        </section>
      )}
      <Modal open={del} onOpenChange={setDel} title={`Delete ${s.name}?`} description="This can't be undone."
        footer={<><Button variant="ghost" onClick={() => setDel(false)}>Cancel</Button><Button variant="danger" loading={busy} disabled={confirm !== s.slug} onClick={remove}>Delete</Button></>}>
        <Field label={`Type ${s.slug} to confirm`} htmlFor="del-c"><input id="del-c" className="input font-mono" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" /></Field>
      </Modal>
    </div>
  );
}
