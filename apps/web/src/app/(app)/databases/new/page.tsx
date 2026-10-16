"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, cx, ErrorBanner, Field, PageHeader } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function NewDatabasePage() {
  const { org } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: ["projects", org.id, "all"], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: org.id }, query: { limit: 100, offset: 0, sort: "name" } } })) });
  const engines = useQuery({ queryKey: ["db-engines", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/engines", { params: { path: { orgId: org.id } } })) });

  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [engine, setEngine] = useState<"postgres" | "mysql" | "mariadb" | "redis">("postgres");
  const [version, setVersion] = useState("");
  const [dbName, setDbName] = useState("app");
  const [username, setUsername] = useState("app");
  const [mem, setMem] = useState("512");
  const [cpu, setCpu] = useState("0.5");
  const [diskGiB, setDiskGiB] = useState("5");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const engineInfo = engines.data?.engines.find((e) => e.id === engine);
  useEffect(() => { if (engineInfo && !engineInfo.versions.includes(version)) setVersion(engineInfo.versions[0] ?? ""); }, [engineInfo, version]);
  const pid = projectId || projects.data?.items[0]?.id || "__ungrouped__";
  const isRedis = engine === "redis";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    try {
      const resolvedProject = pid === "__ungrouped__" ? (await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/ensure-ungrouped", { params: { path: { orgId: org.id } } }))).id : pid;
      const d = await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/{projectId}/databases", {
        params: { path: { orgId: org.id, projectId: resolvedProject } },
        body: { name, engine, version, ...(isRedis ? {} : { dbName, username }), cpuMillis: Math.round(Number(cpu) * 1000), memoryBytes: Math.round(Number(mem) * 1024 * 1024), diskBytes: Math.round(Number(diskGiB) * 1024 ** 3) } as never,
      }));
      await qc.invalidateQueries({ queryKey: ["databases", org.id] });
      router.push(`/databases/${d.id}`);
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
      setBusy(false);
    }
  }
  const fe = (k: string) => errors[k];

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/databases" className="hover:text-fg">Databases</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">New</span>
      </nav>
      <PageHeader title="New database" description="Arcten creates a separate database and credentials on the node’s shared engine server. The first database of an engine on a node provisions that server." />
      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}

      <form onSubmit={submit} className="card space-y-5 p-5" noValidate>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="d-name" error={fe("name")}><input id="d-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="App DB" /></Field>
          <Field label="Project" htmlFor="d-project">
            <select id="d-project" className="input" value={pid} onChange={(e) => setProjectId(e.target.value)}>
              <option value="__ungrouped__">Ungrouped (no project)</option>
              {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
        </div>

        <fieldset>
          <legend className="label">Engine</legend>
          <div className="grid gap-2 sm:grid-cols-4" role="radiogroup" aria-label="Engine">
            {(engines.data?.engines ?? []).map((e) => (
              <button type="button" key={e.id} role="radio" aria-checked={engine === e.id} onClick={() => setEngine(e.id as "postgres")}
                className={cx("rounded border px-3 py-2.5 text-left", engine === e.id ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle")}>
                <div className="text-[13px] font-medium">{e.name}</div>
              </button>
            ))}
          </div>
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Version" htmlFor="d-ver">
            <select id="d-ver" className="input" value={version} onChange={(e) => setVersion(e.target.value)}>
              {engineInfo?.versions.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </Field>
          <Field label="Shared server memory (MiB)" htmlFor="d-mem" hint="Used only when a new engine server is created on the selected node."><input id="d-mem" className="input" inputMode="numeric" value={mem} onChange={(e) => setMem(e.target.value)} /></Field>
          <Field label="Shared server CPU (vCPU)" htmlFor="d-cpu" hint="Later databases on that server reuse its existing allocation."><input id="d-cpu" className="input" inputMode="decimal" value={cpu} onChange={(e) => setCpu(e.target.value)} /></Field>
        </div>
        <Field label="Database disk reservation (GiB)" htmlFor="d-disk" hint="Reserved per logical database against node free space."><input id="d-disk" className="input" inputMode="decimal" value={diskGiB} onChange={(e) => setDiskGiB(e.target.value)} /></Field>

        {!isRedis && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Database name" htmlFor="d-db" error={fe("dbName")}><input id="d-db" className="input font-mono text-xs" value={dbName} onChange={(e) => setDbName(e.target.value)} /></Field>
            <Field label="Username" htmlFor="d-user" error={fe("username")}><input id="d-user" className="input font-mono text-xs" value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
          </div>
        )}

        <p className="text-xs text-muted">A strong password is generated and stored encrypted. Reveal the connection details on the database page after it starts.</p>
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Link href="/databases"><Button variant="ghost" type="button">Cancel</Button></Link>
          <Button variant="primary" type="submit" loading={busy} disabled={!name || !version}>Create and start</Button>
        </div>
      </form>
    </>
  );
}
