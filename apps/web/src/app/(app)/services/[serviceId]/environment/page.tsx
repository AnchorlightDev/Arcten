"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardPaste, Database, Eye, Hammer, Link2, Lock, Plus, RotateCw, Trash2, Undo2, Unlink } from "lucide-react";
import { useRouter } from "next/navigation";
import { useConfirmedAction } from "@/components/confirm-action";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, cx, ErrorBanner, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";
import { ReviewChangesModal } from "@/components/line-diff";
import { SaveBar } from "@/components/save-bar";

type EnvLine = { key: string; value: string; isSecret: boolean; buildTime: boolean; secretChanged?: boolean };
/** One `KEY=value` line per variable; secret values are masked (a changed secret shows a distinct mask). */
function envText(items: EnvLine[]) {
  return [...items].sort((a, b) => a.key.localeCompare(b.key))
    .map((v) => `${v.key}=${v.isSecret ? (v.secretChanged ? "•••••••• (new value)" : "••••••••") : v.value}${v.isSecret ? "  [secret]" : ""}${v.buildTime ? "  [build]" : ""}`)
    .join("\n");
}

/**
 * Parses pasted .env text: KEY=value per line, `export ` prefixes, # comments, blank lines,
 * and single/double-quoted values (double quotes understand \n). Later duplicates win.
 */
function parseDotenv(text: string): { vars: { key: string; value: string }[]; skipped: number } {
  const out = new Map<string, string>();
  let skipped = 0;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) { skipped++; continue; }
    let value = m[2]!;
    const q = value[0];
    if ((q === '"' || q === "'") && value.lastIndexOf(q) > 0) {
      value = value.slice(1, value.lastIndexOf(q));
      if (q === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out.set(m[1]!.toUpperCase(), value);
  }
  return { vars: [...out].map(([key, value]) => ({ key, value })), skipped };
}

type Row = { key: string; value: string; isSecret: boolean; buildTime: boolean; existing: boolean; changed: boolean; removed: boolean; revealed?: boolean; updatedAt?: string; updatedBy?: string | null };

export default function EnvironmentTab() {
  const { service: s, refresh } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", s.id);
  const qc = useQueryClient();
  const editable = access.has("service.env.manage");
  const canBindDatabase = access.has("service.secrets.manage");
  const q = useQuery({
    queryKey: ["env", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/env", { params: { path: { orgId: org.id, serviceId: s.id } } })),
  });
  const databasesQ = useQuery({
    queryKey: ["databases", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases", { params: { path: { orgId: org.id } } })),
  });
  const bindingsQ = useQuery({
    queryKey: ["database-bindings", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/database-bindings", { params: { path: { orgId: org.id, serviceId: s.id } } })),
    refetchInterval: 5_000,
  });
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const canDeploy = access.has("service.deploy");
  // Re-runs the live revision with the new environment and bindings (no rebuild).
  const redeploy = useConfirmedAction(
    (o) => unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/deployments", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { revisionId: s.currentRevision!.id, ...(o.confirmed ? { confirmed: true } : {}) } })),
    { actionLabel: "Redeploy", onError: setError, onSuccess: (d) => { refresh(); router.push(`/services/${s.id}/deployments/${d.id}`); } },
  );
  const [saved, setSaved] = useState(false);
  /** Set after a save that redeploys by itself: the number of the last deployment before it. */
  const [redeployAfter, setRedeployAfter] = useState<number | null>(null);
  const redeploysOnSave = canDeploy && !!s.currentRevision && s.desiredState === "running";
  const last = s.lastDeployment;
  const deploymentActive = !!last && ["queued", "building", "deploying"].includes(last.status);
  const deploymentFailed = last?.status === "failed" && (redeployAfter !== null
    ? last.number > redeployAfter
    : !!s.currentRevision && Date.parse(last.createdAt) > Date.parse(s.currentRevision.createdAt));
  const redeploying = redeployAfter !== null;
  const [busy, setBusy] = useState(false);
  const [bindingKey, setBindingKey] = useState("DATABASE_URL");
  const [databaseId, setDatabaseId] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteSecret, setPasteSecret] = useState(true);
  const pasted = useMemo(() => parseDotenv(pasteText), [pasteText]);
  /** Merges pasted variables into the table as unsaved changes; the normal review-and-save applies them. */
  function applyPaste() {
    const next = [...rows];
    for (const v of pasted.vars) {
      const i = next.findIndex((r) => r.key === v.key);
      if (i >= 0) next[i] = { ...next[i]!, value: v.value, removed: false, changed: true, revealed: next[i]!.isSecret ? true : next[i]!.revealed };
      else next.push({ key: v.key, value: v.value, isSecret: pasteSecret, buildTime: false, existing: false, changed: true, removed: false });
    }
    setRows(next);
    setPasteOpen(false); setPasteText("");
  }
  const [bindingBusy, setBindingBusy] = useState(false);

  useEffect(() => {
    if (q.data) setRows(q.data.items.map((v) => ({ key: v.key, value: v.value ?? "", isSecret: v.isSecret, buildTime: v.buildTime, existing: true, changed: false, removed: false, updatedAt: v.updatedAt, updatedBy: v.updatedBy })));
  }, [q.data]);

  const changeCount = useMemo(() => rows.filter((r) => r.changed || r.removed || !r.existing).length, [rows]);
  const dirty = editable && changeCount > 0;
  const [review, setReview] = useState(false);
  const beforeText = useMemo(() => envText((q.data?.items ?? []).map((v) => ({ key: v.key, value: v.value ?? "", isSecret: v.isSecret, buildTime: v.buildTime }))), [q.data]);
  const afterText = useMemo(() => {
    const orig = new Map((q.data?.items ?? []).map((v) => [v.key, v]));
    return envText(rows.filter((r) => !r.removed && r.key).map((r) => {
      const o = orig.get(r.key);
      const secretChanged = r.isSecret && (!r.existing ? true : r.revealed ? r.value !== (o?.value ?? "") : r.value !== "");
      return { key: r.key, value: r.value, isSecret: r.isSecret, buildTime: r.buildTime, secretChanged };
    }));
  }, [rows, q.data]);
  const discard = () => { if (q.data) setRows(q.data.items.map((v) => ({ key: v.key, value: v.value ?? "", isSecret: v.isSecret, buildTime: v.buildTime, existing: true, changed: false, removed: false, updatedAt: v.updatedAt, updatedBy: v.updatedBy }))); };
  const update = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch, changed: true } : r)));

  /** Stored secrets arrive without a value; this marks which existing rows were secret when loaded. */
  const storedSecret = (key: string) => !!q.data?.items.find((v) => v.key === key)?.isSecret;

  async function reveal(i: number, patch: Partial<Row> = {}) {
    const r = rows[i]!;
    setError(null);
    // Something was typed over the stored secret: show that text instead of replacing it with the stored value.
    if (r.value !== "") { setRows((cur) => cur.map((x) => (x.key === r.key ? { ...x, ...patch, revealed: true, ...(Object.keys(patch).length ? { changed: true } : {}) } : x))); return; }
    try {
      const v = await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/env/{key}/reveal", { params: { path: { orgId: org.id, serviceId: s.id, key: r.key } } }));
      // Functional update by key: edits made to other rows while the request was in flight are kept.
      setRows((cur) => cur.map((x) => (x.key === r.key ? { ...x, ...patch, value: x.value !== "" ? x.value : v.value, revealed: true, ...(Object.keys(patch).length ? { changed: true } : {}) } : x)));
    } catch (err) { setError(errorMessage(err)); }
  }

  /** Lock button. Making an unrevealed secret plain reveals it first, so the field shows (and keeps) the stored value. */
  function toggleSecret(i: number) {
    const r = rows[i]!;
    if (r.isSecret && r.existing && !r.revealed && r.value === "" && access.has("secret.reveal")) { void reveal(i, { isSecret: false }); return; }
    update(i, { isSecret: !r.isSecret, buildTime: r.isSecret ? r.buildTime : false });
  }

  async function save() {
    setBusy(true); setError(null); setSaved(false);
    const set = rows.filter((r) => !r.removed && r.key && (r.changed || !r.existing)).map((r) => ({
      key: r.key, isSecret: r.isSecret, buildTime: r.buildTime,
      // A stored secret that wasn't revealed or retyped keeps its stored value, even if it's being made plain.
      ...(r.existing && storedSecret(r.key) && !r.revealed && r.value === "" ? {} : { value: r.value }),
    }));
    const remove = rows.filter((r) => r.removed && r.existing).map((r) => r.key);
    try {
      // The review dialog says that saving redeploys, so it doubles as the production confirmation.
      const result = await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/env", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { set, remove, confirmed: true } }));
      setRedeployAfter(result.redeploying ? last?.number ?? 0 : null);
      await qc.invalidateQueries({ queryKey: ["env", s.id] });
      refresh();
      setSaved(true);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); setReview(false); }
  }

  async function bindDatabase(event: React.FormEvent) {
    event.preventDefault();
    if (!databaseId || !bindingKey.trim()) return;
    setBindingBusy(true); setError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/database-bindings/{envKey}", {
        params: { path: { orgId: org.id, serviceId: s.id, envKey: bindingKey.trim() } }, body: { databaseId },
      }));
      setBindingKey("DATABASE_URL");
      await qc.invalidateQueries({ queryKey: ["database-bindings", s.id] });
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBindingBusy(false); }
  }

  async function unbindDatabase(envKey: string) {
    setBindingBusy(true); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/database-bindings/{envKey}", {
        params: { path: { orgId: org.id, serviceId: s.id, envKey } },
      }));
      await qc.invalidateQueries({ queryKey: ["database-bindings", s.id] });
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBindingBusy(false); }
  }

  if (!q.data) return <Skeleton className="h-48" />;

  return (
    <div className="max-w-4xl">
      <p className="mb-4 text-sm text-muted">
        Encrypted at rest with the platform master key. Secret values are write-only here{access.has("secret.reveal") ? " (you can reveal them; each reveal is audited)" : ""}. {redeploysOnSave ? "Saving changes redeploys this service to apply them." : "Changes apply on the next deployment."}
      </p>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      {(s.envPendingRedeploy || (saved && !s.currentRevision)) && !dirty && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px]">
          <span className="min-w-0 flex-1 basis-56">{
            deploymentActive ? `Deployment #${last!.number} is in progress. Changes apply once it's live.`
              : redeploying && s.desiredState !== "running" ? "Changes are saved. They apply shortly after this service is started."
              : redeploying && !deploymentFailed ? "Changes are saved. A redeploy to apply them starts in a few seconds."
              : deploymentFailed ? `Deployment #${last!.number} failed, so the changes aren't applied yet.`
              : "Environment or database binding changes are waiting for a deployment."
          }</span>
          {canDeploy && s.currentRevision && !deploymentActive && (!redeploying || deploymentFailed) && (
            <Button size="sm" variant="primary" icon={<RotateCw className="h-3.5 w-3.5" />} loading={redeploy.busy} onClick={() => void redeploy.execute()}>Redeploy now</Button>
          )}
        </div>
      )}
      {redeploy.dialog}
      <section className="card mb-4 p-4">
        <div className="flex items-start gap-3">
          <Database className="mt-0.5 h-4 w-4 text-accent-text" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold">Managed database bindings</h2>
            <p className="mt-1 text-xs text-muted">Arcten resolves the current private endpoint and credentials when a deployment or scheduled run starts. Passwords are never shown here. PostgreSQL promotion queues a fresh deployment for running services.</p>
          </div>
        </div>
        {canBindDatabase && (
          <form className="mt-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto]" onSubmit={bindDatabase}>
            <input className="input h-9 font-mono text-xs" value={bindingKey} onChange={(event) => setBindingKey(event.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))} aria-label="Environment variable name" placeholder="DATABASE_URL" />
            <select className="input h-9 text-xs" value={databaseId} onChange={(event) => setDatabaseId(event.target.value)} aria-label="Managed database">
              <option value="">Select a managed database…</option>
              {(databasesQ.data?.items ?? []).map((database) => <option key={database.id} value={database.id}>{database.name} · {database.engineName}</option>)}
            </select>
            <Button type="submit" size="sm" disabled={!databaseId || !bindingKey.trim() || !canBindDatabase} loading={bindingBusy} icon={<Link2 className="h-3.5 w-3.5" />}>Bind</Button>
          </form>
        )}
        {bindingsQ.data?.items.length ? (
          <div className="mt-3 divide-y divide-line rounded border border-line">
            {bindingsQ.data.items.map((binding) => (
              <div key={binding.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2"><code className="font-mono text-xs">{binding.envKey}</code><span className="text-xs text-muted">→ {binding.databaseName ?? "Unavailable database"}{binding.engine ? ` · ${binding.engine}` : ""}</span></div>
                  <p className="mt-0.5 text-2xs text-subtle">{!binding.enabled ? "Disabled; the variable will be removed on deployment." : binding.redeployFailed ? "Automatic redeploy failed. Fix the deployment issue, then redeploy manually." : binding.needsRedeploy ? "Deployment is queued to apply this binding." : "Endpoint and credentials resolve dynamically."}</p>
                </div>
                {canBindDatabase && binding.enabled && <Button size="sm" variant="ghost" disabled={bindingBusy} icon={<Unlink className="h-3.5 w-3.5" />} onClick={() => void unbindDatabase(binding.envKey)}>Unbind</Button>}
              </div>
            ))}
          </div>
        ) : <p className="mt-3 text-xs text-subtle">No databases are bound to this service.</p>}
        {databasesQ.isError && <p className="mt-2 text-xs text-subtle">Database list unavailable. You can still enter a binding through the API if you have permission.</p>}
      </section>
      <div className="card divide-y divide-line">
        <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_150px] gap-3 bg-bg/40 px-4 py-2 text-xs text-subtle sm:grid">
          <span>Name</span><span>Value</span><span className="text-right">Options</span>
        </div>
        {rows.length === 0 && <p className="px-4 py-6 text-center text-sm text-muted">No variables yet.</p>}
        {rows.map((r, i) => (
          <div key={i} className={cx("grid gap-2 px-4 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_150px] sm:items-center sm:gap-3", r.removed && "opacity-40")}>
            <div>
              <input className="input h-8 font-mono text-xs" value={r.key} disabled={r.existing || !editable} aria-label="Variable name"
                onChange={(e) => update(i, { key: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") })} />
              {r.existing && r.updatedAt && <div className="mt-1 text-2xs text-subtle">Updated {timeAgo(r.updatedAt)}{r.updatedBy ? ` by ${r.updatedBy}` : ""}</div>}
            </div>
            <div className="flex gap-1.5">
              <input className="input h-8 font-mono text-xs" disabled={!editable || r.removed} aria-label={`Value for ${r.key || "new variable"}`}
                type={r.isSecret && !r.revealed ? "password" : "text"}
                placeholder={r.existing && storedSecret(r.key) && !r.revealed ? "•••••••• (unchanged)" : r.revealed ? "(empty value)" : "value"}
                value={r.value} onChange={(e) => update(i, { value: e.target.value })} />
              {r.isSecret && r.existing && !r.revealed && access.has("secret.reveal") && (
                <Button size="sm" variant="ghost" className="h-8" icon={<Eye className="h-3.5 w-3.5" />} onClick={() => reveal(i)} aria-label={`Reveal ${r.key}`}>Reveal</Button>
              )}
            </div>
            <div className="flex items-center justify-end gap-1">
              {r.buildTime && <Badge>Build</Badge>}
              {editable && (
                <>
                  <button type="button" title={r.isSecret ? "Secret (click to make plain)" : "Plain (click to make secret)"} aria-pressed={r.isSecret} disabled={r.removed}
                    onClick={() => toggleSecret(i)}
                    className={cx("grid h-8 w-8 place-items-center rounded border", r.isSecret ? "border-accent/50 text-accent-text" : "border-line-strong text-subtle")}>
                    <Lock className="h-3.5 w-3.5" /><span className="sr-only">Secret</span>
                  </button>
                  <button type="button" title="Available at build time (--build-arg); never for secrets" aria-pressed={r.buildTime} disabled={r.isSecret || r.removed}
                    onClick={() => update(i, { buildTime: !r.buildTime })}
                    className={cx("grid h-8 w-8 place-items-center rounded border disabled:opacity-40", r.buildTime ? "border-accent/50 text-accent-text" : "border-line-strong text-subtle")}>
                    <Hammer className="h-3.5 w-3.5" /><span className="sr-only">Build-time</span>
                  </button>
                  <button type="button" aria-label={r.removed ? `Restore ${r.key}` : `Remove ${r.key}`}
                    onClick={() => (r.existing ? setRows(rows.map((x, j) => (j === i ? { ...x, removed: !x.removed } : x))) : setRows(rows.filter((_, j) => j !== i)))}
                    className="grid h-8 w-8 place-items-center rounded text-subtle hover:bg-raised hover:text-danger">
                    {r.removed ? <Undo2 className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
      {editable && (
        <div className="mt-3 flex items-center justify-between">
          <div className="flex gap-2">
            <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setRows([...rows, { key: "", value: "", isSecret: true, buildTime: false, existing: false, changed: true, removed: false }])}>Add variable</Button>
            <Button size="sm" icon={<ClipboardPaste className="h-3.5 w-3.5" />} onClick={() => setPasteOpen(true)}>Paste .env</Button>
          </div>
        </div>
      )}
      <SaveBar dirty={dirty} count={changeCount} saving={busy} saveLabel="Review and save" onSave={() => { setError(null); setReview(true); }} onDiscard={discard} />
      <Modal open={pasteOpen} onOpenChange={setPasteOpen} size="lg" title="Paste environment variables"
        description="One KEY=value per line, as in a .env file. Existing variables are overwritten; nothing is saved until you review and save."
        footer={<><Button variant="ghost" onClick={() => setPasteOpen(false)}>Cancel</Button><Button variant="primary" disabled={!pasted.vars.length} onClick={applyPaste}>{pasted.vars.length ? `Add ${pasted.vars.length} variable${pasted.vars.length === 1 ? "" : "s"}` : "Add variables"}</Button></>}>
        <textarea className="input min-h-[14rem] w-full font-mono text-xs" spellCheck={false} autoFocus aria-label=".env contents"
          placeholder={"DATABASE_URL=postgres://...\nSESSION_SECRET=...\n# comments are ignored"} value={pasteText} onChange={(e) => setPasteText(e.target.value)} />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <label className="inline-flex items-center gap-2"><input type="checkbox" checked={pasteSecret} onChange={(e) => setPasteSecret(e.target.checked)} /> Mark new variables as secret</label>
          <span>
            {pasted.vars.filter((v) => rows.some((r) => r.key === v.key)).length} will be updated, {pasted.vars.filter((v) => !rows.some((r) => r.key === v.key)).length} added
            {pasted.skipped ? `, ${pasted.skipped} line${pasted.skipped === 1 ? "" : "s"} not understood` : ""}
          </span>
        </div>
      </Modal>
      <ReviewChangesModal open={review} onOpenChange={setReview} busy={busy} onConfirm={() => void save()} before={beforeText} after={afterText}
        description={redeploysOnSave ? "Secret values are masked. Saving redeploys this service right away, using the version that's running now." : "Secret values are masked. Changes apply on the next deployment."} />
      <p className="mt-4 text-2xs text-subtle">PORT is set automatically from the service's port. Build-time variables are passed as Docker build arguments and are visible in the image history, which is why they can't be secrets.</p>
    </div>
  );
}
