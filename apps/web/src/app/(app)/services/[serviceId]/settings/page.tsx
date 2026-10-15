"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, ErrorBanner, Field, Modal } from "@/components/ui";
import { api, errorMessage, LodestarApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useService } from "@/lib/service-context";

export default function SettingsTab() {
  const { service: s, refresh } = useService();
  const { org, can } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const editable = can("project.update");
  const init = () => ({
    name: s.name, branch: s.source.branch ?? "", dockerfilePath: s.source.dockerfilePath, port: String(s.port ?? 3000),
    healthPath: s.healthPath, healthTimeout: String(s.healthTimeoutSeconds), cpu: String(s.cpuMillis / 1000), mem: String(Math.round(s.memoryBytes / 1048576)),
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
        },
      }));
      refresh();
      setSaved(true);
    } catch (err) {
      if (err instanceof LodestarApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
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

  return (
    <div className="max-w-3xl space-y-6">
      {error && <ErrorBanner message={error} />}
      {saved && <div className="rounded-md border border-ok/30 bg-ok/[.07] px-3 py-2.5 text-[13px]">Saved. Build settings apply on the next deploy; runtime settings on the next deploy or redeploy.</div>}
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
