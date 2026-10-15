"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, Hammer, Lock, Plus, Save, Trash2, Undo2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, cx, ErrorBanner, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useService } from "@/lib/service-context";

type Row = { key: string; value: string; isSecret: boolean; buildTime: boolean; existing: boolean; changed: boolean; removed: boolean; revealed?: boolean; updatedAt?: string; updatedBy?: string | null };

export default function EnvironmentTab() {
  const { service: s, refresh } = useService();
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const editable = can("project.update");
  const q = useQuery({
    queryKey: ["env", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/env", { params: { path: { orgId: org.id, serviceId: s.id } } })),
  });
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (q.data) setRows(q.data.items.map((v) => ({ key: v.key, value: v.value ?? "", isSecret: v.isSecret, buildTime: v.buildTime, existing: true, changed: false, removed: false, updatedAt: v.updatedAt, updatedBy: v.updatedBy })));
  }, [q.data]);

  const dirty = useMemo(() => rows.some((r) => r.changed || r.removed || !r.existing), [rows]);
  const update = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch, changed: true } : r)));

  async function reveal(i: number) {
    const r = rows[i]!;
    setError(null);
    try {
      const v = await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/env/{key}/reveal", { params: { path: { orgId: org.id, serviceId: s.id, key: r.key } } }));
      setRows(rows.map((x, j) => (j === i ? { ...x, value: v.value, revealed: true } : x)));
    } catch (err) { setError(errorMessage(err)); }
  }

  async function save() {
    setBusy(true); setError(null); setSaved(false);
    const set = rows.filter((r) => !r.removed && r.key && (r.changed || !r.existing)).map((r) => ({
      key: r.key, isSecret: r.isSecret, buildTime: r.buildTime,
      // A secret that wasn't revealed or retyped keeps its stored value.
      ...(r.isSecret && r.existing && !r.revealed && r.value === "" ? {} : { value: r.value }),
    }));
    const remove = rows.filter((r) => r.removed && r.existing).map((r) => r.key);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/env", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { set, remove } }));
      await qc.invalidateQueries({ queryKey: ["env", s.id] });
      refresh();
      setSaved(true);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  if (!q.data) return <Skeleton className="h-48" />;

  return (
    <div className="max-w-4xl">
      <p className="mb-4 text-sm text-muted">
        Encrypted at rest with the platform master key. Secret values are write-only here{can("secret.reveal") ? " (you can reveal them; each reveal is audited)" : ""}. Changes apply on the next deployment.
      </p>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      {(saved || s.envPendingRedeploy) && !dirty && (
        <div className="mb-3 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px]">Saved. Redeploy from the Deployments tab to apply these values to the running service.</div>
      )}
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
                placeholder={r.isSecret && r.existing && !r.revealed ? "•••••••• (unchanged)" : "value"}
                value={r.value} onChange={(e) => update(i, { value: e.target.value })} />
              {r.isSecret && r.existing && !r.revealed && can("secret.reveal") && (
                <Button size="sm" variant="ghost" className="h-8" icon={<Eye className="h-3.5 w-3.5" />} onClick={() => reveal(i)} aria-label={`Reveal ${r.key}`}>Reveal</Button>
              )}
            </div>
            <div className="flex items-center justify-end gap-1">
              {r.buildTime && <Badge>Build</Badge>}
              {editable && (
                <>
                  <button type="button" title={r.isSecret ? "Secret (click to make plain)" : "Plain (click to make secret)"} aria-pressed={r.isSecret} disabled={r.removed}
                    onClick={() => update(i, { isSecret: !r.isSecret, buildTime: r.isSecret ? r.buildTime : false })}
                    className={cx("grid h-8 w-8 place-items-center rounded border", r.isSecret ? "border-accent/50 text-accent" : "border-line-strong text-subtle")}>
                    <Lock className="h-3.5 w-3.5" /><span className="sr-only">Secret</span>
                  </button>
                  <button type="button" title="Available at build time (--build-arg); never for secrets" aria-pressed={r.buildTime} disabled={r.isSecret || r.removed}
                    onClick={() => update(i, { buildTime: !r.buildTime })}
                    className={cx("grid h-8 w-8 place-items-center rounded border disabled:opacity-40", r.buildTime ? "border-accent/50 text-accent" : "border-line-strong text-subtle")}>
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
          <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setRows([...rows, { key: "", value: "", isSecret: true, buildTime: false, existing: false, changed: true, removed: false }])}>Add variable</Button>
          <Button variant="primary" icon={<Save className="h-3.5 w-3.5" />} disabled={!dirty} loading={busy} onClick={save}>Save changes</Button>
        </div>
      )}
      <p className="mt-4 text-2xs text-subtle">PORT is set automatically from the service's port. Build-time variables are passed as Docker build arguments and are visible in the image history, which is why they can't be secrets.</p>
    </div>
  );
}
