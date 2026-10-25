"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Coffee, ExternalLink, GitBranch, KeyRound, Network } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { CloudflareSettings } from "@/components/cloudflare-settings";
import { EmailSettings } from "@/components/email-settings";

function Integrations() {
  const { org, user, can } = useOrg();
  const platform = user.platformRole !== "none";
  const params = useSearchParams();
  const connected = params.get("connected");
  const qc = useQueryClient();

  const gh = useQuery({ queryKey: ["gh-settings"], queryFn: () => unwrap(api.GET("/api/v1/settings/github")), enabled: platform });
  const installs = useQuery({ queryKey: ["gh-installs", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/github/installations", { params: { path: { orgId: org.id } } })) });
  const linkable = useQuery({
    queryKey: ["gh-linkable", org.id], enabled: can("org.members.manage"),
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/github/linkable-installations", { params: { path: { orgId: org.id } } })),
  });
  const [linking, setLinking] = useState<number | null>(null);
  async function linkInstallation(id: number) {
    setLinking(id); setConnectErr(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/github/installations/{installationId}/link", { params: { path: { orgId: org.id, installationId: id } } }));
      qc.invalidateQueries({ queryKey: ["gh-installs", org.id] });
      qc.invalidateQueries({ queryKey: ["gh-linkable", org.id] });
    } catch (err) { setConnectErr(errorMessage(err)); } finally { setLinking(null); }
  }
  async function unlinkInstallation(id: number) {
    setConnectErr(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/github/installations/{installationId}", { params: { path: { orgId: org.id, installationId: id } } }));
      qc.invalidateQueries({ queryKey: ["gh-installs", org.id] });
      qc.invalidateQueries({ queryKey: ["gh-linkable", org.id] });
    } catch (err) { setConnectErr(errorMessage(err)); }
  }
  const edge = useQuery({ queryKey: ["edge-settings"], queryFn: () => unwrap(api.GET("/api/v1/settings/edge")), enabled: platform });
  const oidcQ = useQuery({ queryKey: ["oidc-settings"], queryFn: () => unwrap(api.GET("/api/v1/settings/oidc")), enabled: platform });
  const [oidc, setOidc] = useState({ issuer: "", clientId: "", clientSecret: "", label: "Single sign-on", autoProvision: false });
  const [oidcProvider, setOidcProvider] = useState<"generic" | "entra">("entra");
  const [oidcTenant, setOidcTenant] = useState("");
  const entraIssuer = (tenant: string) => `https://login.microsoftonline.com/${tenant.trim() || "common"}/v2.0`;
  const [oidcErr, setOidcErr] = useState<string | null>(null);
  const [oidcBusy, setOidcBusy] = useState(false);
  const [oidcSaved, setOidcSaved] = useState(false);
  useEffect(() => {
    if (!oidcQ.data?.configured) return;
    const iss = oidcQ.data.issuer ?? "";
    setOidc((s) => ({ ...s, issuer: iss, clientId: oidcQ.data.clientId ?? "", label: oidcQ.data.label ?? "Single sign-on", autoProvision: oidcQ.data.autoProvision }));
    const m = /login\.microsoftonline\.com\/([^/]+)\/v2\.0/.exec(iss);
    if (m) { setOidcProvider("entra"); setOidcTenant(m[1]!); } else setOidcProvider("generic");
  }, [oidcQ.data]);
  async function saveOidc(ev: FormEvent) {
    ev.preventDefault(); setOidcBusy(true); setOidcErr(null); setOidcSaved(false);
    try {
      const issuer = oidcProvider === "entra" ? entraIssuer(oidcTenant) : oidc.issuer.trim();
      await unwrap(api.PUT("/api/v1/settings/oidc", { body: { issuer, clientId: oidc.clientId.trim(), clientSecret: oidc.clientSecret, label: oidc.label.trim(), autoProvision: oidc.autoProvision } }));
      setOidc((s) => ({ ...s, clientSecret: "" })); setOidcSaved(true);
      qc.invalidateQueries({ queryKey: ["oidc-settings"] });
    } catch (err) { setOidcErr(errorMessage(err)); } finally { setOidcBusy(false); }
  }

  const [app, setApp] = useState({ appId: "", slug: "", privateKeyPem: "", webhookSecret: "" });
  const [ghErr, setGhErr] = useState<string | null>(null);
  const [ghBusy, setGhBusy] = useState(false);
  const [ghOrg, setGhOrg] = useState("");
  const [connectErr, setConnectErr] = useState<string | null>(null);
  const ghApp = params.get("ghapp");

  // One-click setup: ask the control plane for a GitHub App manifest, then POST it
  // to GitHub. GitHub creates the app and redirects back to the callback page,
  // which exchanges the code for the credentials automatically.
  async function setupAutomatically() {
    setGhBusy(true); setGhErr(null);
    try {
      const r = await unwrap(api.POST("/api/v1/settings/github/manifest", { body: ghOrg.trim() ? { organization: ghOrg.trim() } : {} }));
      const f = document.createElement("form");
      f.method = "POST"; f.action = r.postUrl;
      const input = document.createElement("input");
      input.type = "hidden"; input.name = "manifest"; input.value = r.manifest;
      f.appendChild(input); document.body.appendChild(f); f.submit();
    } catch (err) { setGhErr(errorMessage(err)); setGhBusy(false); }
  }

  const [e, setE] = useState({ image: "", httpPort: "80", httpsPort: "443", acmeEmail: "", acmeStaging: false, rateLimitAverage: "1000", rateLimitBurst: "2000" });
  useEffect(() => {
    if (edge.data) setE({ image: edge.data.image, httpPort: String(edge.data.httpPort), httpsPort: String(edge.data.httpsPort), acmeEmail: edge.data.acmeEmail ?? "", acmeStaging: edge.data.acmeStaging,
      rateLimitAverage: String(edge.data.rateLimitAverage), rateLimitBurst: String(edge.data.rateLimitBurst) });
  }, [edge.data]);
  const mcq = useQuery({ queryKey: ["mc-settings"], queryFn: () => unwrap(api.GET("/api/v1/settings/minecraft")), enabled: platform });
  const [mc, setMc] = useState<{ images: Record<string, string>; start: string; end: string } | null>(null);
  useEffect(() => {
    if (mcq.data) setMc({ images: { ...mcq.data.javaImages } as Record<string, string>, start: String(mcq.data.portRangeStart), end: String(mcq.data.portRangeEnd) });
  }, [mcq.data]);
  const [mcErr, setMcErr] = useState<string | null>(null);
  const [mcSaved, setMcSaved] = useState(false);
  async function saveMc(ev: FormEvent) {
    ev.preventDefault();
    if (!mc) return;
    setMcErr(null); setMcSaved(false);
    try {
      const javaImages = Object.fromEntries(Object.entries(mc.images).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
      await unwrap(api.PUT("/api/v1/settings/minecraft", { body: { javaImages: javaImages as never, portRangeStart: Number(mc.start), portRangeEnd: Number(mc.end) } }));
      qc.invalidateQueries({ queryKey: ["mc-settings"] });
      setMcSaved(true);
    } catch (err) { setMcErr(errorMessage(err)); }
  }
  const [edgeErr, setEdgeErr] = useState<string | null>(null);
  const [edgeSaved, setEdgeSaved] = useState(false);

  async function saveApp(ev: FormEvent) {
    ev.preventDefault();
    setGhBusy(true); setGhErr(null);
    try {
      await unwrap(api.PUT("/api/v1/settings/github", { body: app }));
      setApp({ appId: "", slug: "", privateKeyPem: "", webhookSecret: "" });
      qc.invalidateQueries({ queryKey: ["gh-settings"] });
    } catch (err) { setGhErr(errorMessage(err)); } finally { setGhBusy(false); }
  }
  async function connect() {
    setConnectErr(null);
    try {
      const r = await unwrap(api.GET("/api/v1/organizations/{orgId}/github/install-url", { params: { path: { orgId: org.id } } }));
      window.location.href = r.url;
    } catch (err) { setConnectErr(errorMessage(err)); }
  }
  async function saveEdge(ev: FormEvent) {
    ev.preventDefault();
    setEdgeErr(null); setEdgeSaved(false);
    try {
      await unwrap(api.PUT("/api/v1/settings/edge", { body: { image: e.image, httpPort: Number(e.httpPort), httpsPort: Number(e.httpsPort), acmeEmail: e.acmeEmail.trim() || null, acmeStaging: e.acmeStaging,
        rateLimitAverage: Number(e.rateLimitAverage), rateLimitBurst: Number(e.rateLimitBurst) } }));
      qc.invalidateQueries({ queryKey: ["edge-settings"] });
      setEdgeSaved(true);
    } catch (err) { setEdgeErr(errorMessage(err)); }
  }

  return (
    <div className="max-w-3xl space-y-6">
      {connected && <div className="flex items-center gap-2 rounded-md border border-ok/30 bg-ok/[.07] px-3 py-2.5 text-[13px]"><CheckCircle2 className="h-4 w-4 text-ok" /> Connected GitHub account <span className="font-medium">{connected}</span>.</div>}
      {ghApp && <div className="flex items-center gap-2 rounded-md border border-ok/30 bg-ok/[.07] px-3 py-2.5 text-[13px]"><CheckCircle2 className="h-4 w-4 text-ok" /> GitHub App <span className="font-medium">{ghApp}</span> created and configured. Now connect an account below.</div>}

      <section className="card">
        <div className="flex flex-wrap items-start gap-3 border-b border-line px-4 py-3">
          <GitBranch className="mt-0.5 h-4 w-4 text-subtle" />
          <div className="min-w-0 flex-1 basis-56">
            <h2 className="text-[13px] font-semibold">GitHub</h2>
            <p className="mt-0.5 text-xs text-muted">Deploy private repositories and auto-deploy on push. Arcten uses a GitHub App with read-only, per-repository access, never personal tokens.</p>
          </div>
          {platform && <Badge tone={gh.data?.configured ? "ok" : "neutral"}>{gh.data?.configured ? `App ${gh.data.slug}` : "Not configured"}</Badge>}
        </div>

        <div className="space-y-3 p-4">
          <div className="text-xs font-medium text-muted">Connected accounts for {org.name}</div>
          {installs.data?.items.length ? installs.data.items.map((i) => (
            <div key={i.id} className="flex flex-wrap items-center gap-2 text-[13px]"><span className="font-medium">{i.account}</span><span className="text-xs text-subtle">{i.accountType}</span>{i.suspended && <Badge tone="warn">Suspended</Badge>}
              {can("org.members.manage") && <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void unlinkInstallation(i.id)}>Remove</Button>}
            </div>
          )) : <p className="text-[13px] text-muted">None yet.</p>}
          {!!linkable.data?.items.length && (
            <div className="space-y-2 rounded-md border border-line p-3">
              <div className="text-xs text-muted">Already connected to your other organisations. GitHub only allows one installation per account, so use it here too:</div>
              {linkable.data.items.map((i) => (
                <div key={i.id} className="flex flex-wrap items-center gap-2 text-[13px]">
                  <span className="font-medium">{i.account}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-subtle">in {i.organizations.join(", ") || "another organisation"}</span>
                  <Button size="sm" loading={linking === i.id} onClick={() => void linkInstallation(i.id)}>Use in {org.name}</Button>
                </div>
              ))}
            </div>
          )}
          {connectErr && <ErrorBanner message={connectErr} />}
          {can("org.members.manage") && <>
            <Button icon={<ExternalLink className="h-3.5 w-3.5" />} onClick={connect}>Connect a GitHub account</Button>
            <p className="text-xs text-muted">GitHub asks which account or organisation to install on. If an organisation you own isn&apos;t offered, the GitHub App is private: make it public in its GitHub settings (Advanced → Make public).</p>
          </>}
        </div>

        {platform && !gh.data?.configured && (
          <div className="space-y-3 border-t border-line p-4">
            <div className="text-xs font-medium text-muted">Platform setup</div>
            <p className="text-xs text-muted">Create the GitHub App automatically — Arcten hands GitHub a ready-made manifest, GitHub creates the app, and the credentials flow straight back. No copying App IDs or private keys.</p>
            {ghErr && <ErrorBanner message={ghErr} />}
            <div className="flex flex-wrap items-end gap-2">
              <Field label="GitHub organisation (optional)" htmlFor="gh-org" hint="Leave blank to create it under your personal account.">
                <input id="gh-org" className="input" value={ghOrg} onChange={(ev) => setGhOrg(ev.target.value)} placeholder="anchorlight" />
              </Field>
              <Button variant="primary" icon={<ExternalLink className="h-3.5 w-3.5" />} loading={ghBusy} onClick={setupAutomatically}>Set up GitHub App automatically</Button>
            </div>
          </div>
        )}

        {platform && !gh.data?.configured && (
          <details className="border-t border-line p-4">
            <summary className="cursor-pointer text-xs font-medium text-muted">Or register the app manually and paste its details</summary>
            <form onSubmit={saveApp} className="mt-3 space-y-3">
            <ol className="list-decimal space-y-1 pl-5 text-xs text-muted">
              <li>On GitHub, go to Settings → Developer settings → GitHub Apps → New GitHub App.</li>
              <li>Webhook URL: <code className="break-all font-mono text-fg">{gh.data?.webhookUrl}</code>. Generate a random webhook secret.</li>
              <li>Callback / Setup URL: <code className="break-all font-mono text-fg">{gh.data?.webhookUrl.replace("/webhook", "/callback")}</code> (tick “Redirect on update”).</li>
              <li>Permissions: Contents and Metadata read-only. Subscribe to the Push event.</li>
              <li>Generate a private key and paste it below.</li>
            </ol>
            {ghErr && <ErrorBanner message={ghErr} />}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="App ID" htmlFor="gh-id"><input id="gh-id" className="input" value={app.appId} onChange={(ev) => setApp({ ...app, appId: ev.target.value })} /></Field>
              <Field label="App slug" htmlFor="gh-slug" hint="From the app's public URL"><input id="gh-slug" className="input" value={app.slug} onChange={(ev) => setApp({ ...app, slug: ev.target.value })} /></Field>
            </div>
            <Field label="Webhook secret" htmlFor="gh-sec"><input id="gh-sec" type="password" className="input" value={app.webhookSecret} onChange={(ev) => setApp({ ...app, webhookSecret: ev.target.value })} /></Field>
            <Field label="Private key (.pem)" htmlFor="gh-pem"><textarea id="gh-pem" rows={4} className="input h-auto py-2 font-mono text-[11px]" value={app.privateKeyPem} onChange={(ev) => setApp({ ...app, privateKeyPem: ev.target.value })} /></Field>
            <div className="flex justify-end"><Button variant="primary" type="submit" loading={ghBusy}>Save GitHub App</Button></div>
            </form>
          </details>
        )}
      </section>

      {platform && (
        <section className="card">
          <div className="flex flex-wrap items-start gap-3 border-b border-line px-4 py-3">
            <KeyRound className="mt-0.5 h-4 w-4 text-subtle" />
            <div className="min-w-0 flex-1 basis-56">
              <h2 className="text-[13px] font-semibold">Single sign-on (OIDC)</h2>
              <p className="mt-0.5 text-xs text-muted">Let people sign in with your identity provider (e.g. Microsoft Entra ID). Only existing Arcten accounts are let in unless auto-provision is on.</p>
            </div>
            <Badge tone={oidcQ.data?.configured ? "ok" : "neutral"}>{oidcQ.data?.configured ? "Configured" : "Off"}</Badge>
          </div>
          <form onSubmit={saveOidc} className="space-y-3 p-4">
            {oidcErr && <ErrorBanner message={oidcErr} />}
            {oidcSaved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">Saved.</div>}
            <p className="text-xs text-muted">Redirect URI (add this to your app): <code className="break-all font-mono text-fg">{oidcQ.data?.redirectUri}</code></p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Provider" htmlFor="o-prov">
                <select id="o-prov" className="input" value={oidcProvider} onChange={(ev) => setOidcProvider(ev.target.value as "entra")}>
                  <option value="entra">Microsoft Entra ID</option>
                  <option value="generic">Generic OIDC</option>
                </select>
              </Field>
              {oidcProvider === "entra"
                ? <Field label="Directory (tenant) ID" htmlFor="o-tenant" hint="Your Entra tenant GUID, or 'common' for any work/school account."><input id="o-tenant" className="input font-mono text-xs" value={oidcTenant} onChange={(ev) => setOidcTenant(ev.target.value)} placeholder="xxxxxxxx-xxxx-…" /></Field>
                : <Field label="Issuer URL" htmlFor="o-iss"><input id="o-iss" className="input font-mono text-xs" value={oidc.issuer} onChange={(ev) => setOidc({ ...oidc, issuer: ev.target.value })} placeholder="https://issuer.example.com" /></Field>}
            </div>
            {oidcProvider === "entra" && <p className="text-2xs text-subtle">Issuer: <code className="break-all font-mono">{entraIssuer(oidcTenant)}</code></p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Client ID" htmlFor="o-cid"><input id="o-cid" className="input font-mono text-xs" value={oidc.clientId} onChange={(ev) => setOidc({ ...oidc, clientId: ev.target.value })} /></Field>
              <Field label="Button label" htmlFor="o-lbl"><input id="o-lbl" className="input" value={oidc.label} onChange={(ev) => setOidc({ ...oidc, label: ev.target.value })} /></Field>
            </div>
            <Field label="Client secret" htmlFor="o-sec" hint={oidcQ.data?.configured ? "Leave as-is isn't possible — re-enter to change." : undefined}><input id="o-sec" type="password" className="input" value={oidc.clientSecret} onChange={(ev) => setOidc({ ...oidc, clientSecret: ev.target.value })} placeholder={oidcQ.data?.configured ? "•••••• (stored)" : ""} /></Field>
            <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={oidc.autoProvision} onChange={(ev) => setOidc({ ...oidc, autoProvision: ev.target.checked })} /> Auto-provision new users on first sign-in (off keeps invite-only)</label>
            <div className="flex justify-end"><Button variant="primary" type="submit" loading={oidcBusy}>Save SSO</Button></div>
          </form>
        </section>
      )}

      {platform && <CloudflareSettings />}

      {platform && <EmailSettings />}

      {platform && (
        <section className="card">
          <div className="flex flex-wrap items-start gap-3 border-b border-line px-4 py-3">
            <Network className="mt-0.5 h-4 w-4 text-subtle" />
            <div className="min-w-0 flex-1 basis-56">
              <h2 className="text-[13px] font-semibold">Edge proxy & HTTPS</h2>
              <p className="mt-0.5 text-xs text-muted">The control-plane shared ingress terminates public HTTPS and routes domains to the current service node. Node proxies route internal service traffic.</p>
            </div>
          </div>
          <form onSubmit={saveEdge} className="space-y-3 p-4">
            {edgeErr && <ErrorBanner message={edgeErr} />}
            {edgeSaved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">Saved.</div>}
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Proxy image" htmlFor="e-img"><input id="e-img" className="input font-mono text-xs" value={e.image} onChange={(ev) => setE({ ...e, image: ev.target.value })} /></Field>
              <Field label="HTTP port" htmlFor="e-http"><input id="e-http" className="input" value={e.httpPort} onChange={(ev) => setE({ ...e, httpPort: ev.target.value })} /></Field>
              <Field label="HTTPS port" htmlFor="e-https"><input id="e-https" className="input" value={e.httpsPort} onChange={(ev) => setE({ ...e, httpsPort: ev.target.value })} /></Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="HTTP requests per second per hostname" htmlFor="e-rate-average" hint="Default 1000. Set 0 to disable request limiting.">
                <input id="e-rate-average" type="number" min="0" max="100000" className="input" value={e.rateLimitAverage} onChange={(ev) => setE({ ...e, rateLimitAverage: ev.target.value })} />
              </Field>
              <Field label="HTTP burst per hostname" htmlFor="e-rate-burst" hint="Default 2000 requests. Applies to both shared ingress and node edge routes.">
                <input id="e-rate-burst" type="number" min="1" max="100000" className="input" value={e.rateLimitBurst} onChange={(ev) => setE({ ...e, rateLimitBurst: ev.target.value })} />
              </Field>
            </div>
            <p className="text-2xs text-muted">Limits are shared by everyone using a hostname, not tracked per client IP. Saving updates the shared ingress; node edges receive the settings on their next route update or deployment. This only limits HTTP requests and does not mitigate network floods.</p>
            <Field label="Let's Encrypt email for node edges" htmlFor="e-acme"
              hint={edge.data?.sharedIngress
                ? "Not used right now: the control plane's shared ingress issues HTTPS for every domain (using ARCTEN_INGRESS_ACME_EMAIL in .env), so node edges serve plain HTTP behind it. This only applies if shared ingress is turned off."
                : "Set this so each node's edge proxy issues HTTPS certificates. Leave blank to serve HTTP only."}>
              <input id="e-acme" type="email" className="input" value={e.acmeEmail} onChange={(ev) => setE({ ...e, acmeEmail: ev.target.value })} placeholder="ops@anchorlight.dev" />
            </Field>
            <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={e.acmeStaging} onChange={(ev) => setE({ ...e, acmeStaging: ev.target.checked })} /> Use Let's Encrypt staging (for testing; certificates won't be trusted)</label>
            <div className="flex justify-end"><Button variant="primary" type="submit">Save edge settings</Button></div>
          </form>
        </section>
      )}

      {platform && mc && (
        <section className="card">
          <div className="flex flex-wrap items-start gap-3 border-b border-line px-4 py-3">
            <Coffee className="mt-0.5 h-4 w-4 text-subtle" />
            <div className="min-w-0 flex-1 basis-56">
              <h2 className="text-[13px] font-semibold">Minecraft runtime</h2>
              <p className="mt-0.5 text-xs text-muted">The Java image used for each Java version, and the range new servers' ports are chosen from. Point images at a private registry if your nodes can't reach Docker Hub.</p>
            </div>
          </div>
          <form onSubmit={saveMc} className="space-y-3 p-4">
            {mcErr && <ErrorBanner message={mcErr} />}
            {mcSaved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">Saved. Applies to servers the next time they're set up or their settings are applied.</div>}
            <div className="grid gap-3 sm:grid-cols-2">
              {["8", "11", "17", "21", "25"].map((v) => (
                <Field key={v} label={`Java ${v} image`} htmlFor={`j-${v}`}>
                  <input id={`j-${v}`} className="input font-mono text-xs" value={mc.images[v] ?? ""} placeholder="Not configured" onChange={(ev) => setMc({ ...mc, images: { ...mc.images, [v]: ev.target.value } })} />
                </Field>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Port range start" htmlFor="mc-ps"><input id="mc-ps" className="input" value={mc.start} onChange={(ev) => setMc({ ...mc, start: ev.target.value })} /></Field>
              <Field label="Port range end" htmlFor="mc-pe"><input id="mc-pe" className="input" value={mc.end} onChange={(ev) => setMc({ ...mc, end: ev.target.value })} /></Field>
            </div>
            <div className="flex justify-end"><Button variant="primary" type="submit">Save Minecraft settings</Button></div>
          </form>
        </section>
      )}

    </div>
  );
}

export default function IntegrationsPage() {
  return <Suspense><Integrations /></Suspense>;
}
