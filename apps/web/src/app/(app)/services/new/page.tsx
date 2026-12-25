"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Database, GitBranch, Lock, Package, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { Button, cx, ErrorBanner, Field, PageHeader } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type EnvRow = { key: string; value: string; isSecret: boolean; buildTime: boolean };

function Section({ n, title, desc, children }: { n: number; title: string; desc?: string; children: ReactNode }) {
  return (
    <section className="grid gap-4 border-b border-line py-6 last:border-0 md:grid-cols-[220px_1fr]">
      <div>
        <div className="flex items-center gap-2 text-[13px] font-semibold"><span className="grid h-5 w-5 place-items-center rounded-full bg-raised text-2xs text-muted">{n}</span>{title}</div>
        {desc && <p className="mt-1 text-xs text-muted">{desc}</p>}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

export default function NewServicePage() {
  const { org } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: ["projects", org.id, "all"], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: org.id }, query: { limit: 100, offset: 0, sort: "name" } } })) });
  const installs = useQuery({ queryKey: ["gh-installs", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/github/installations", { params: { path: { orgId: org.id } } })) });

  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [workloadType, setWorkloadType] = useState<"web_application" | "background_worker" | "scheduled_job">("web_application");
  const [sourceType, setSourceType] = useState<"github" | "git" | "image">("git");
  const [installationId, setInstallationId] = useState<number | null>(null);
  const [repoFullName, setRepoFullName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [imageRef, setImageRef] = useState("");
  const [branch, setBranch] = useState("main");
  const [dockerfilePath, setDockerfile] = useState("Dockerfile");
  const [builder, setBuilder] = useState<"auto" | "node" | "static" | "dockerfile" | "python" | "php" | "go" | "java" | "ruby" | "dotnet" | "rust">("auto");
  const [buildCommand, setBuildCommand] = useState("");
  const [startCommand, setStartCommand] = useState("");
  const [outputDir, setOutputDir] = useState("dist");
  const [nodeVersion, setNodeVersion] = useState("22");
  const [port, setPort] = useState("3000");
  const [portAuto, setPortAuto] = useState(true);
  const [healthPath, setHealthPath] = useState("/");
  const [cpu, setCpu] = useState("0.5");
  const [mem, setMem] = useState("512");
  const [diskGiB, setDiskGiB] = useState("2");
  const [persistentData, setPersistentData] = useState(false);
  const [persistentMountPath, setPersistentMountPath] = useState("/app/data");
  const [persistentDataGiB, setPersistentDataGiB] = useState("10");
  const [persistentDataInodes, setPersistentDataInodes] = useState("100000");
  const [domain, setDomain] = useState("");
  const tunnel = useQuery({ queryKey: ["dns-tunnel", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/dns/tunnel", { params: { path: { orgId: org.id } } })) });
  const [domainExposure, setDomainExposure] = useState<"tunnel" | "direct" | null>(null);
  const [tunnelChoice, setTunnelChoice] = useState<string | null>(null);
  const viaTunnel = !!tunnel.data?.available && (domainExposure ?? "tunnel") === "tunnel";
  const [env, setEnv] = useState<EnvRow[]>([]);
  const [addDatabase, setAddDatabase] = useState(false);
  const [dbEngine, setDbEngine] = useState<"postgres" | "mysql" | "mariadb" | "redis">("postgres");
  const [dbVersion, setDbVersion] = useState("");
  const [dbEnvKey, setDbEnvKey] = useState("DATABASE_URL");
  const [dbImportFrom, setDbImportFrom] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const repos = useQuery({
    queryKey: ["gh-repos", org.id, installationId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/github/installations/{installationId}/repositories", { params: { path: { orgId: org.id, installationId: installationId! } } })),
    enabled: sourceType === "github" && !!installationId,
  });

  const branches = useQuery({
    queryKey: ["gh-branches", org.id, installationId, repoFullName],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/github/installations/{installationId}/branches", { params: { path: { orgId: org.id, installationId: installationId! }, query: { repo: repoFullName } } })),
    enabled: sourceType === "github" && !!installationId && !!repoFullName,
  });

  const pid = projectId || projects.data?.items[0]?.id || "__ungrouped__";
  async function resolveProjectId(): Promise<string> {
    if (pid && pid !== "__ungrouped__") return pid;
    return (await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/ensure-ungrouped", { params: { path: { orgId: org.id } } }))).id;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try {
      const projectId = await resolveProjectId();
      const s = await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/{projectId}/services", {
        params: { path: { orgId: org.id, projectId } },
        body: {
          name,
          kind: workloadType,
          source: sourceType === "github" ? { type: "github", installationId: installationId!, repoFullName, branch } : sourceType === "image" ? { type: "image", imageRef: imageRef.trim() } : { type: "git", repoUrl, branch },
          builder: sourceType === "image" ? "dockerfile" : builder,
          ...(sourceType !== "image" && builder === "dockerfile" ? { dockerfilePath } : {}),
          ...(sourceType !== "image" && builder !== "dockerfile" ? { ...(builder !== "auto" ? { runtimeVersion: nodeVersion.trim() || null } : {}), buildCommand: buildCommand.trim() || null } : {}),
          ...(sourceType !== "image" && ["auto", "node", "python", "php", "go", "java", "ruby", "dotnet", "rust"].includes(builder) ? { startCommand: startCommand.trim() || null } : {}),
          ...(sourceType !== "image" && builder === "static" ? { outputDir: outputDir.trim() || null } : {}),
          port: Number(port),
          portAuto,
          healthPath,
          cpuMillis: Math.round(Number(cpu) * 1000),
          memoryBytes: Math.round(Number(mem) * 1024 * 1024),
          diskBytes: Math.round(Number(diskGiB) * 1024 ** 3),
          ...(persistentData && workloadType !== "scheduled_job" && builder !== "static" ? {
            persistentMountPath, persistentDataLimitBytes: Math.round(Number(persistentDataGiB) * 1024 ** 3), persistentDataLimitInodes: Number(persistentDataInodes),
          } : {}),
          domains: workloadType === "web_application" && domain.trim() ? [domain.trim().toLowerCase()] : [],
          domainExposure: viaTunnel ? "tunnel" : "direct",
          ...(viaTunnel && tunnelChoice ? { domainTunnelId: tunnelChoice } : {}),
          env: env.filter((x) => x.key),
          ...(addDatabase ? {
            database: {
              engine: dbEngine,
              ...(dbVersion.trim() ? { version: dbVersion.trim() } : {}),
              envKey: dbEnvKey,
              ...(dbImportFrom.trim() ? { importFrom: dbImportFrom.trim() } : {}),
            },
          } : {}),
        } as never,
      }));
      await qc.invalidateQueries({ queryKey: ["services", org.id] });
      router.push(`/services/${s.id}/deployments`);
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
      setBusy(false);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  const fe = (k: string) => errors[k] ?? Object.entries(errors).find(([f]) => f.startsWith(k + "."))?.[1];

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/services" className="hover:text-fg">Services</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">New</span>
      </nav>
      <PageHeader title={workloadType === "scheduled_job" ? "New scheduled workload" : workloadType === "background_worker" ? "New background worker" : "New web service"} description={workloadType === "scheduled_job" ? "Prepare an image for isolated scheduled commands. No idle container stays running between jobs." : workloadType === "background_worker" ? "Build and run a long-lived process with no public HTTP route." : "Arcten builds your source, checks the app is healthy, then routes your domain to it."} />
      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}

      <form onSubmit={submit} className="card px-5" noValidate>
        <Section n={1} title="Basics">
          <fieldset>
            <legend className="label">Workload type</legend>
            <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Workload type">
              {([["web_application", "Web application", "HTTP health checks and optional public domains."], ["background_worker", "Background worker", "Long-running process without public routing."], ["scheduled_job", "Scheduled workload", "Image plus cron commands; runs only on schedule."]] as const).map(([value, label, hint]) => (
                <button key={value} type="button" role="radio" aria-checked={workloadType === value} onClick={() => { setWorkloadType(value); if (value !== "web_application") setDomain(""); if (value !== "web_application" && builder === "static") setBuilder("auto"); }}
                  className={cx("rounded border px-3 py-2.5 text-left", workloadType === value ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle")}>
                  <div className="text-[13px] font-medium">{label}</div><div className="mt-0.5 text-xs text-muted">{hint}</div>
                </button>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="s-name" error={fe("name")}>
              <input id="s-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Marketing site" autoFocus />
            </Field>
            <Field label="Project" htmlFor="s-project">
              <select id="s-project" className="input" value={pid} onChange={(e) => setProjectId(e.target.value)}>
                <option value="__ungrouped__">Ungrouped (no project)</option>
                {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
          </div>
        </Section>

        <Section n={2} title="Source" desc={workloadType === "scheduled_job" ? "Arcten builds or pulls the selected image and keeps the immutable revision ready for scheduled runs." : workloadType === "background_worker" ? "Arcten builds the selected source on the target node; keep the process running to keep the worker healthy." : "Arcten fetches the exact commit and builds it with BuildKit on the target node."}>
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Source type">
            {([["github", "GitHub", GitBranch], ["git", "Public Git URL", GitBranch], ["image", "Prebuilt OCI image", Package]] as const).map(([v, l, Icon]) => (
              <button type="button" key={v} role="radio" aria-checked={sourceType === v} onClick={() => { setSourceType(v); if (v === "image") setBuilder("dockerfile"); }}
                className={cx("flex items-center gap-2 rounded border px-3 py-2.5 text-[13px]", sourceType === v ? "border-accent bg-accent/[.07]" : "border-line-strong text-muted hover:border-subtle")}>
                <Icon className="h-4 w-4" /> {l}
              </button>
            ))}
          </div>
          {sourceType === "image" ? (
            <Field label="Image reference" htmlFor="s-image" error={fe("source")} hint="Use a fully qualified registry/repository pinned by sha256 digest. Tags are mutable and aren't accepted.">
              <input id="s-image" className="input font-mono text-xs" value={imageRef} onChange={(e) => setImageRef(e.target.value.trim())} placeholder="ghcr.io/owner/app@sha256:…" />
            </Field>
          ) : sourceType === "github" ? (
            installs.data && installs.data.items.length === 0 ? (
              <div className="rounded border border-line bg-bg/50 px-3 py-3 text-[13px] text-muted">
                No GitHub accounts are connected yet. <Link href="/settings/integrations" className="text-accent-text hover:underline">Connect GitHub</Link> to deploy private repositories and auto-deploy on push.
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="GitHub account" htmlFor="s-inst">
                  <select id="s-inst" className="input" value={installationId ?? ""} onChange={(e) => setInstallationId(Number(e.target.value) || null)}>
                    <option value="">Choose…</option>
                    {installs.data?.items.map((i) => <option key={i.id} value={i.id}>{i.account}</option>)}
                  </select>
                </Field>
                <Field label="Repository" htmlFor="s-repo" error={repos.isError ? errorMessage(repos.error) : undefined}>
                  <select id="s-repo" className="input" value={repoFullName} disabled={!repos.data}
                    onChange={(e) => { setRepoFullName(e.target.value); const r = repos.data?.items.find((x) => x.fullName === e.target.value); if (r) setBranch(r.defaultBranch); }}>
                    <option value="">{repos.isLoading ? "Loading…" : "Choose…"}</option>
                    {repos.data?.items.map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}{r.private ? " (private)" : ""}</option>)}
                  </select>
                </Field>
              </div>
            )
          ) : (
            <Field label="Repository URL" htmlFor="s-url" error={fe("source")} hint="Public HTTPS repository. Use GitHub for private repos and push-to-deploy.">
              <input id="s-url" className="input font-mono text-xs" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} placeholder="https://github.com/owner/repo.git" />
            </Field>
          )}
          {sourceType !== "image" && (sourceType === "github" && branches.data ? (
            <Field label="Branch" htmlFor="s-branch">
              <select id="s-branch" className="input font-mono text-xs" value={branch} onChange={(e) => setBranch(e.target.value)}>
                {!branches.data.items.some((b) => b.name === branch) && <option value={branch}>{branch}</option>}
                {branches.data.items.map((b) => <option key={b.name} value={b.name}>{b.name}{b.isDefault ? " (default)" : ""}</option>)}
              </select>
            </Field>
          ) : (
            <Field label="Branch" htmlFor="s-branch" hint={sourceType === "github" && branches.isLoading ? "Loading branches…" : undefined}><input id="s-branch" className="input font-mono text-xs" value={branch} onChange={(e) => setBranch(e.target.value)} /></Field>
          ))}

          {sourceType !== "image" && <fieldset>
            <legend className="label">How to build it</legend>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" role="radiogroup" aria-label="Builder">
              {([
                ["auto", "Auto-detect", "Detects Node, Python, PHP, Go, Java, Ruby, .NET, Rust or static files from the source tree."],
                ["node", "Node.js", "Installs dependencies, runs your build script, then starts the app."],
                ["python", "Python", "Installs requirements.txt or a pyproject package. Set the start command."],
                ["php", "PHP", "Composer install with Apache. Set a custom start command if needed."],
                ["go", "Go", "Builds a Go application and runs the resulting binary."],
                ["java", "Java", "Builds with Maven or Gradle and runs the packaged application."],
                ["ruby", "Ruby", "Installs the bundle. Set a start command such as Puma."],
                ["dotnet", ".NET", "Publishes a .NET project and starts its assembly."],
                ["rust", "Rust", "Builds one Cargo binary in a Rust stage and runs it as a non-root user."],
                ["static", "Static site", "Builds then serves the output folder (React, Vite, Next export, plain HTML)."],
                ["dockerfile", "Dockerfile", "Build from a Dockerfile in the repo."],
              ] as const).filter(([v]) => workloadType === "web_application" || v !== "static").map(([v, t, d]) => (
                <button type="button" key={v} role="radio" aria-checked={builder === v} onClick={() => { setBuilder(v); if (v !== "auto") setNodeVersion(({ node: "22", python: "3.12", php: "8.3", go: "1.24", java: "21", ruby: "3.4", dotnet: "10.0", rust: "1.85", static: "22", dockerfile: "22" } as const)[v]); if (v === "php") setPort("80"); if (v === "dotnet") setPort("8080"); }}
                  className={cx("rounded border px-3 py-2.5 text-left", builder === v ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle")}>
                  <div className="text-[13px] font-medium">{t}</div>
                  <div className="mt-0.5 text-xs text-muted">{d}</div>
                </button>
              ))}
            </div>
          </fieldset>}

          {sourceType === "image" ? (
            <p className="rounded border border-line bg-bg/50 p-3 text-xs text-muted">The node pulls this immutable image directly. Private registries can use the platform registry credentials when the registry host matches the configured registry.</p>
          ) : builder === "dockerfile" ? (
            <Field label="Dockerfile path" htmlFor="s-df" error={fe("dockerfilePath")}><input id="s-df" className="input font-mono text-xs" value={dockerfilePath} onChange={(e) => setDockerfile(e.target.value)} /></Field>
          ) : builder === "auto" ? (
            <div className="rounded border border-line bg-bg/50 p-3">
              <p className="text-xs text-muted">Arcten selects a builder from the repository manifests. Add a start command when your project needs one; Python and Ruby apps always require it.</p>
              <div className="mt-3 grid gap-4 sm:grid-cols-2">
                <Field label="Build command" htmlFor="s-bc" hint="Optional override. Defaults depend on the detected runtime."><input id="s-bc" className="input font-mono text-xs" value={buildCommand} onChange={(e) => setBuildCommand(e.target.value)} placeholder="(auto)" /></Field>
                <Field label="Start command" htmlFor="s-sc" hint="Optional override; required for Python and Ruby apps."><input id="s-sc" className="input font-mono text-xs" value={startCommand} onChange={(e) => setStartCommand(e.target.value)} placeholder="(auto when supported)" /></Field>
              </div>
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              {builder !== "static" && <Field label={`${({ node: "Node.js", python: "Python", php: "PHP", go: "Go", java: "Java", ruby: "Ruby", dotnet: ".NET", rust: "Rust" } as const)[builder]} version`} htmlFor="s-nv" hint={builder === "node" || builder === "java" ? "Major version, e.g. 22 or 21." : "Version tag for this runtime, e.g. 3.12, 8.3, 1.24, 3.4, 10.0 or 1.85."}><input id="s-nv" className="input font-mono text-xs" value={nodeVersion} onChange={(e) => setNodeVersion(e.target.value)} /></Field>}
              <Field label="Build command" htmlFor="s-bc" hint={builder === "static" ? "Required unless the repo is plain files." : builder === "node" ? "Optional — defaults to your package.json build script." : builder === "python" ? "Optional command after dependencies are installed." : builder === "php" ? "Optional command after Composer install." : builder === "go" ? "Optional; custom commands must produce an ./app binary." : builder === "dotnet" ? "Optional — defaults to dotnet publish in Release mode." : builder === "rust" ? "Optional — defaults to cargo build --release for the detected binary." : "Optional — defaults to Maven package or Gradle build."}>
                <input id="s-bc" className="input font-mono text-xs" value={buildCommand} onChange={(e) => setBuildCommand(e.target.value)} placeholder={builder === "static" ? "npm run build" : "(auto)"} />
              </Field>
              {builder !== "static" && (
                <Field label="Start command" htmlFor="s-sc" hint={builder === "node" ? "Optional — defaults to your package.json start script." : builder === "python" ? "Required, e.g. python app.py or gunicorn app:app." : builder === "php" ? "Optional — defaults to Apache foreground." : builder === "go" ? "Optional — defaults to /app/app." : builder === "java" ? "Optional — defaults to java -jar /app/app.jar." : builder === "ruby" ? "Required, e.g. bundle exec puma -b tcp://0.0.0.0:$PORT." : builder === "dotnet" ? "Optional — defaults to dotnet /app/<project>.dll." : builder === "rust" ? "Optional — defaults to /app/app." : "Start command for this app."}><input id="s-sc" className="input font-mono text-xs" value={startCommand} onChange={(e) => setStartCommand(e.target.value)} placeholder={builder === "node" ? "(auto from package.json)" : builder === "python" ? "python app.py" : builder === "ruby" ? "bundle exec puma -b tcp://0.0.0.0:$PORT" : builder === "dotnet" ? "(auto from project name)" : builder === "rust" ? "(auto from Cargo target)" : "(runtime default)"} /></Field>
              )}
              {builder === "static" && (
                <Field label="Output directory" htmlFor="s-od" hint="The built files to serve, e.g. dist or build."><input id="s-od" className="input font-mono text-xs" value={outputDir} onChange={(e) => setOutputDir(e.target.value)} /></Field>
              )}
            </div>
          )}
        </Section>

        <Section n={3} title="Runtime" desc={workloadType === "scheduled_job" ? "CPU and memory are reserved for job execution. Configure cron commands after the workload image is ready." : workloadType === "background_worker" ? "The new worker replaces the old one only after its process stays running through startup." : "The new revision only receives traffic after its health check passes."}>
          <div className="grid gap-4 sm:grid-cols-3">
            {workloadType === "web_application" && <>
              <div>
                <Field label="Port the app listens on" htmlFor="s-port" error={fe("port")} hint={portAuto ? "Given to the app as PORT. If it listens somewhere else, Arcten finds that port and routes to it." : "Also provided to the app as PORT."}><input id="s-port" className="input" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} /></Field>
                <label className="mt-2 flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={portAuto} onChange={(e) => setPortAuto(e.target.checked)} /> Detect automatically</label>
              </div>
              <Field label="Health check path" htmlFor="s-health" error={fe("healthPath")} hint="Must return 2xx or 3xx."><input id="s-health" className="input font-mono text-xs" value={healthPath} onChange={(e) => setHealthPath(e.target.value)} /></Field>
            </>}
            <Field label="CPU (vCPU)" htmlFor="s-cpu"><input id="s-cpu" className="input" inputMode="decimal" value={cpu} onChange={(e) => setCpu(e.target.value)} /></Field>
            <Field label="Memory (MiB)" htmlFor="s-mem" hint="Hard limit; reserved on the node."><input id="s-mem" className="input" inputMode="numeric" value={mem} onChange={(e) => setMem(e.target.value)} /></Field>
            <Field label="Disk reservation (GiB)" htmlFor="s-disk" hint="Reserved against node free space."><input id="s-disk" className="input" inputMode="decimal" value={diskGiB} onChange={(e) => setDiskGiB(e.target.value)} /></Field>
          </div>
          {(workloadType === "web_application" || workloadType === "background_worker") && builder !== "static" && <fieldset className="rounded border border-line p-3">
            <label className="flex items-start gap-2 text-[13px] font-medium"><input type="checkbox" checked={persistentData} onChange={(e) => setPersistentData(e.target.checked)} /><span>Attach persistent data</span></label>
            <p className="ml-6 mt-1 text-xs text-muted">Mounts a node-local data directory that survives deploys. It is XFS quota-limited and included in the node disk reservation. After deployment, manage manual or scheduled off-node backups and cross-node recovery from Settings; backups wait for the service to be stopped.</p>
            {persistentData && <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Field label="Container mount path" htmlFor="s-persist-path" hint="For example /app/data."><input id="s-persist-path" className="input font-mono text-xs" value={persistentMountPath} onChange={(e) => setPersistentMountPath(e.target.value)} /></Field>
              <Field label="Data limit (GiB)" htmlFor="s-persist-size"><input id="s-persist-size" className="input" type="number" min={0.0625} max={1024} step="0.5" value={persistentDataGiB} onChange={(e) => setPersistentDataGiB(e.target.value)} /></Field>
              <Field label="Inode limit" htmlFor="s-persist-inodes"><input id="s-persist-inodes" className="input" type="number" min={1000} max={10000000} step={1000} value={persistentDataInodes} onChange={(e) => setPersistentDataInodes(e.target.value)} /></Field>
            </div>}
          </fieldset>}
        </Section>

        {workloadType === "web_application" && <Section n={4} title="Domain" desc={viaTunnel ? "Optional. Published through Cloudflare Tunnel: Arcten adds the route and a proxied DNS record, no open ports. You can add more later." : "Optional. Point the domain's A record at the node's public IP. You can add more later."}>
          {tunnel.data?.available && (
            <div className="mb-3 grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="How the domain is published">
              {([["tunnel", "Cloudflare Tunnel", `Via ${tunnel.data.tunnelName ?? "the tunnel"}. Route and DNS are created for you.`], ["direct", "Direct", "You point an A record at the ingress. HTTPS from Let's Encrypt."]] as const).map(([v, t, d]) => (
                <button type="button" key={v} role="radio" aria-checked={viaTunnel === (v === "tunnel")} onClick={() => setDomainExposure(v)}
                  className={`rounded border px-3 py-2 text-left ${viaTunnel === (v === "tunnel") ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle"}`}>
                  <div className="text-[13px] font-medium">{t}</div>
                  <div className="mt-0.5 text-xs text-muted">{d}</div>
                </button>
              ))}
            </div>
          )}
{viaTunnel && (tunnel.data?.tunnels.length ?? 0) > 1 && (
            <div className="mb-3"><Field label="Tunnel" htmlFor="s-tunnel">
              <select id="s-tunnel" className="input" value={tunnelChoice ?? tunnel.data!.tunnels.find((t) => t.isDefault)?.id ?? ""} onChange={(e) => setTunnelChoice(e.target.value)}>
                {tunnel.data!.tunnels.map((t) => <option key={t.id} value={t.id}>{t.name}{t.isDefault ? " (default)" : ""}</option>)}
              </select>
            </Field></div>
          )}
          <Field label="Domain" htmlFor="s-domain" error={fe("domains")}><input id="s-domain" className="input" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="app.example.com" /></Field>
          {tunnel.data && !tunnel.data.available && <p className="mt-2 text-xs text-muted">To publish through Cloudflare Tunnel instead, add a tunnel in Settings → Integrations → Cloudflare (pick it, then choose Add tunnel).</p>}
        </Section>}

        <Section n={workloadType === "web_application" ? 5 : 4} title="Database" desc="Provision a managed database on the same node and bind it to this service.">
          <label className="flex items-start gap-2 text-[13px] font-medium">
            <input type="checkbox" checked={addDatabase} onChange={(e) => setAddDatabase(e.target.checked)} />
            <span>Add a managed database</span>
          </label>
          {addDatabase && <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Engine" htmlFor="s-db-engine" error={fe("database.engine")}>
                <select id="s-db-engine" className="input" value={dbEngine} onChange={(e) => { setDbEngine(e.target.value as typeof dbEngine); setDbEnvKey(e.target.value === "redis" ? "REDIS_URL" : "DATABASE_URL"); setDbVersion(""); }}>
                  <option value="postgres">PostgreSQL</option>
                  <option value="mysql">MySQL</option>
                  <option value="mariadb">MariaDB</option>
                  <option value="redis">Redis</option>
                </select>
              </Field>
              <Field label="Version" htmlFor="s-db-version" hint="Optional. Uses the platform default when empty.">
                <input id="s-db-version" className="input font-mono text-xs" value={dbVersion} onChange={(e) => setDbVersion(e.target.value)} placeholder={({ postgres: "17", mysql: "8.4", mariadb: "11", redis: "7" })[dbEngine]} />
              </Field>
            </div>
            <Field label="Environment variable name" htmlFor="s-db-envkey" error={fe("database.envKey")} hint="The connection string is injected under this key.">
              <input id="s-db-envkey" className="input font-mono text-xs" value={dbEnvKey} onChange={(e) => setDbEnvKey(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))} />
            </Field>
            <fieldset className="rounded border border-line p-3">
              <p className="text-[13px] font-medium">Import from an external database</p>
              <p className="mt-1 text-xs text-muted">Paste the connection string of an existing database to import its data after provisioning. The password is encrypted and discarded after the import.</p>
              <div className="mt-3">
                <Field label="Connection string" htmlFor="s-db-import" error={fe("database.importFrom")} hint={dbEngine === "redis" ? "redis://user:pass@host:6379/0" : `${dbEngine === "postgres" ? "postgresql" : dbEngine}://user:pass@host:5432/dbname`}>
                  <input id="s-db-import" className="input font-mono text-xs" value={dbImportFrom} onChange={(e) => setDbImportFrom(e.target.value)} placeholder={dbEngine === "redis" ? "redis://user:pass@host:6379/0" : `${dbEngine === "postgres" ? "postgresql" : dbEngine}://user:pass@host:5432/dbname`} />
                </Field>
              </div>
            </fieldset>
          </>}
        </Section>

        <Section n={workloadType === "web_application" ? 6 : 5} title="Environment" desc="Values are encrypted at rest. Secrets are write-only in the panel.">
          {env.map((row, i) => (
            <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
              <input className="input font-mono text-xs" placeholder="KEY" aria-label="Variable name" value={row.key} onChange={(e) => setEnv(env.map((r, j) => (j === i ? { ...r, key: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") } : r)))} />
              <input className="input font-mono text-xs" placeholder="value" aria-label="Value" type={row.isSecret ? "password" : "text"} value={row.value} onChange={(e) => setEnv(env.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))} />
              <div className="flex items-center gap-1">
                <button type="button" title={row.isSecret ? "Secret" : "Plain"} aria-pressed={row.isSecret} onClick={() => setEnv(env.map((r, j) => (j === i ? { ...r, isSecret: !r.isSecret, buildTime: false } : r)))}
                  className={cx("grid h-9 w-9 place-items-center rounded border", row.isSecret ? "border-accent text-accent-text" : "border-line-strong text-subtle")}><Lock className="h-3.5 w-3.5" /><span className="sr-only">Secret</span></button>
                <button type="button" aria-label="Remove variable" onClick={() => setEnv(env.filter((_, j) => j !== i))} className="grid h-9 w-9 place-items-center rounded text-subtle hover:bg-raised hover:text-danger"><Trash2 className="h-3.5 w-3.5" /></button>
              </div>
            </div>
          ))}
          <Button type="button" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setEnv([...env, { key: "", value: "", isSecret: true, buildTime: false }])}>Add variable</Button>
        </Section>

        <div className="flex justify-end gap-2 border-t border-line py-4">
          <Link href="/services"><Button variant="ghost" type="button">Cancel</Button></Link>
          <Button variant="primary" type="submit" loading={busy} disabled={!pid || !name}>Create and deploy</Button>
        </div>
      </form>
    </>
  );
}
