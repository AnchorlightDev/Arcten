"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, ROLE_LABEL, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

function BrandingCard() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const [name, setName] = useState(org.name);
  const [color, setColor] = useState(org.brandColor ?? "#5491ff");
  const [useColor, setUseColor] = useState(!!org.brandColor);
  const [logo, setLogo] = useState(org.logoUrl ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => { setName(org.name); setColor(org.brandColor ?? "#5491ff"); setUseColor(!!org.brandColor); setLogo(org.logoUrl ?? ""); }, [org]);

  async function pickLogo(file: File) {
    setError(null);
    if (file.size > 180 * 1024) { setError("Logo must be under 180 KB (use a small PNG/SVG or host it and paste a URL)."); return; }
    const data = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
    setLogo(data);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setSaved(false);
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}", { params: { path: { orgId: org.id } }, body: { name: name.trim(), brandColor: useColor ? color : null, logoUrl: logo.trim() || "" } }));
      await qc.invalidateQueries({ queryKey: ["me"] });
      setSaved(true);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <section className="card">
      <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Workspace & branding</h2>
      <form onSubmit={save} className="space-y-4 p-4">
        {error && <ErrorBanner message={error} />}
        {saved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">Saved. Branding applies across the panel.</div>}
        <Field label="Name" htmlFor="o-name"><input id="o-name" className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>

        <div>
          <label className="mb-1.5 flex items-center gap-2 text-xs font-medium text-muted">
            <input type="checkbox" checked={useColor} onChange={(e) => setUseColor(e.target.checked)} /> Custom accent colour
          </label>
          {useColor && (
            <div className="flex items-center gap-2">
              <input type="color" aria-label="Accent colour" className="h-9 w-12 cursor-pointer rounded border border-line-strong bg-bg" value={color} onChange={(e) => setColor(e.target.value)} />
              <input className="input font-mono text-xs" value={color} onChange={(e) => setColor(e.target.value)} placeholder="#5491ff" />
              <span className="inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-white" style={{ background: color }}>Preview</span>
            </div>
          )}
        </div>

        <div>
          <div className="label">Logo</div>
          <div className="flex items-center gap-3">
            {logo ? <img src={logo} alt="" className="h-9 w-9 rounded object-cover" /> : <span className="grid h-9 w-9 place-items-center rounded bg-accent/15 text-sm font-semibold text-accent">{name.slice(0, 1)}</span>}
            <input className="input font-mono text-xs" value={logo.startsWith("data:") ? "(uploaded image)" : logo} onChange={(e) => setLogo(e.target.value)} placeholder="https://…/logo.png" readOnly={logo.startsWith("data:")} />
            <Button type="button" variant="ghost" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => fileRef.current?.click()}>Upload</Button>
            {logo && <Button type="button" variant="ghost" onClick={() => setLogo("")}>Clear</Button>}
            <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) pickLogo(f); e.target.value = ""; }} />
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-line pt-3">
          <span className="text-2xs text-subtle"><code className="font-mono">{org.slug}</code></span>
          <Button variant="primary" type="submit" loading={busy}>Save branding</Button>
        </div>
      </form>
    </section>
  );
}

type AlertThresholds = { minecraftTpsMin: number; minecraftMsptMeanMax: number; minecraftMsptP95Max: number; minecraftMinimumSamples: number };
const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = { minecraftTpsMin: 18, minecraftMsptMeanMax: 50, minecraftMsptP95Max: 50, minecraftMinimumSamples: 20 };

function AlertThresholdsCard() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const [form, setForm] = useState(DEFAULT_ALERT_THRESHOLDS);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["alert-thresholds", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/monitoring/thresholds", { params: { path: { orgId: org.id } } })),
  });
  useEffect(() => { if (query.data) setForm(query.data); }, [query.data]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setSaved(false); setError(null);
    try {
      const result = await unwrap(api.PUT("/api/v1/organizations/{orgId}/monitoring/thresholds", { params: { path: { orgId: org.id } }, body: form }));
      setForm(result);
      await qc.invalidateQueries({ queryKey: ["alert-thresholds", org.id] });
      setSaved(true);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  const input = (id: keyof AlertThresholds, label: string, min: number, max: number, step: number) => (
    <Field label={label} htmlFor={`alert-${id}`}>
      <input id={`alert-${id}`} className="input" type="number" min={min} max={max} step={step} required value={form[id]}
        onChange={(event) => setForm((current) => ({ ...current, [id]: event.target.valueAsNumber }))} />
    </Field>
  );

  return (
    <section className="card">
      <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Minecraft alert thresholds</h2>
      <form onSubmit={save} className="space-y-4 p-4">
        <p className="text-xs text-muted">A warning opens when the rolling five-minute sample average crosses any threshold. Existing defaults are 18 TPS, 50 ms mean/p95 MSPT and 20 samples.</p>
        {query.isError && <ErrorBanner message={errorMessage(query.error)} />}
        {error && <ErrorBanner message={error} />}
        {saved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">Thresholds saved and audited.</div>}
        {query.isLoading ? <div className="h-24 animate-pulse rounded bg-raised" /> : <>
          {input("minecraftTpsMin", "Warn below TPS", 1, 20, 0.1)}
          {input("minecraftMsptMeanMax", "Warn above mean MSPT (ms)", 1, 10000, 1)}
          {input("minecraftMsptP95Max", "Warn above p95 MSPT (ms)", 1, 10000, 1)}
          {input("minecraftMinimumSamples", "Minimum reports in five minutes", 3, 100, 1)}
        </>}
        <div className="flex justify-end border-t border-line pt-3">
          <Button variant="primary" type="submit" loading={busy} disabled={query.isLoading || query.isError}>Save thresholds</Button>
        </div>
      </form>
    </section>
  );
}

const PERM_LABEL: Record<string, string> = {
  "org.read": "View organisation",
  "org.members.manage": "Manage members",
  "org.audit.read": "Read audit log",
  "project.read": "View projects",
  "project.create": "Create projects",
  "project.update": "Edit projects",
  "project.delete": "Archive projects",
  "service.deploy": "Deploy services",
  "service.operate": "Operate services & consoles",
  "secret.reveal": "Reveal secrets",
  "database.delete": "Delete databases",
  "node.manage": "Manage nodes",
};

const LATER = [
  ["Single sign-on", "Microsoft Entra ID via OIDC", "Planned"],
  ["More integrations", "Cloudflare DNS, Sentry", "Planned"],
] as const;

export default function OrgSettings() {
  const { org, user, can } = useOrg();
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {can("org.members.manage") && <AlertThresholdsCard />}
      {can("org.members.manage") ? <BrandingCard /> : (
        <section className="card">
          <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Organisation</h2>
          <dl className="divide-y divide-line text-[13px]">
            {[
              ["Name", org.name],
              ["Slug", <code key="s" className="font-mono text-xs">{org.slug}</code>],
              ["Your role", org.role ? ROLE_LABEL[org.role] : "—"],
              ["Platform role", ROLE_LABEL[user.platformRole] ?? "—"],
              ["Created", new Date(org.createdAt).toLocaleDateString("en-AU", { dateStyle: "medium" })],
            ].map(([k, v]) => (
              <div key={String(k)} className="flex justify-between gap-4 px-4 py-2.5">
                <dt className="text-muted">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      <section className="card">
        <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Your permissions here</h2>
        <ul className="flex flex-wrap gap-1.5 p-4">
          {Object.entries(PERM_LABEL).map(([p, label]) => (
            <li key={p}><Badge tone={org.permissions.includes(p) ? "ok" : "neutral"} className={org.permissions.includes(p) ? "" : "opacity-50 line-through"}>{label}</Badge></li>
          ))}
        </ul>
        <p className="px-4 pb-4 text-xs text-subtle">Enforced by the API on every request. The panel only uses this to show or hide controls.</p>
      </section>

      <section className="card lg:col-span-2">
        <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Planned capabilities</h2>
        <ul className="divide-y divide-line">
          {LATER.map(([t, d, m]) => (
            <li key={t} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <span className="w-56 shrink-0 text-[13px] font-medium">{t}</span>
              <span className="flex-1 text-xs text-muted">{d}</span>
              <Badge>{m}</Badge>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
