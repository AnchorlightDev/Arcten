"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, ErrorBanner, Field, Modal } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { JarPicker } from "@/components/jar-picker";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

const LOCKED = new Set(["server-port", "query.port", "enable-rcon", "rcon.password", "rcon.port"]);

export default function MinecraftSettings() {
  const { server: s, refresh } = useMcServer();
  const { org } = useOrg();
  const access = useResourceAccess("minecraft_server", s.id);
  const router = useRouter();
  const qc = useQueryClient();
  const [name, setName] = useState(s.name);
  const [memGiB, setMemGiB] = useState(String(s.memoryBytes / 1024 ** 3));
  const [diskGiB, setDiskGiB] = useState(String(s.diskBytes / 1024 ** 3));
  const [cpu, setCpu] = useState(String(s.cpuMillis / 1000));
  const [version, setVersion] = useState(s.version);
  const [jvmPreset, setJvmPreset] = useState(s.jvmPreset);
  const [jvmExtra, setJvmExtra] = useState(s.jvmExtraArgs);
  const [props, setProps] = useState<[string, string][]>(Object.entries(s.properties));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [slug, setSlug] = useState("");
  const [deleting, setDeleting] = useState(false);

  // Keep the form in step with the server (e.g. after someone else saves) unless the user is editing.
  useEffect(() => { setSaved(false); }, [name, memGiB, diskGiB, cpu, version, jvmPreset, jvmExtra, props]);

  const versions = useQuery({
    queryKey: ["mc-versions", org.id, s.software],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/versions", { params: { path: { orgId: org.id }, query: { software: s.software as "paper" } } })),
    enabled: s.software !== "custom" && s.edition !== "bedrock",
    retry: false,
  });

  const editable = access.has("service.settings.edit");
  const canDeploy = access.has("service.deploy");
  const canDelete = access.has("service.delete");

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    const properties = Object.fromEntries(props.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v]));
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}", {
        params: { path: { orgId: org.id, serverId: s.id } },
        body: {
          resourceVersion: s.resourceVersion,
          ...(name !== s.name ? { name } : {}),
          ...(Number(memGiB) * 1024 ** 3 !== s.memoryBytes ? { memoryBytes: Math.round(Number(memGiB) * 1024) * 1024 * 1024 } : {}),
          ...(Number(diskGiB) * 1024 ** 3 !== s.diskBytes ? { diskBytes: Math.round(Number(diskGiB) * 1024 ** 3) } : {}),
          ...(Number(cpu) * 1000 !== s.cpuMillis ? { cpuMillis: Math.round(Number(cpu) * 1000) } : {}),
          ...(version !== s.version ? { version } : {}),
          ...(jvmPreset !== s.jvmPreset ? { jvmPreset } : {}),
          ...(jvmExtra !== s.jvmExtraArgs ? { jvmExtraArgs: jvmExtra } : {}),
          ...(JSON.stringify(properties) !== JSON.stringify(s.properties) ? { properties } : {}),
        },
      }));
      refresh();
      setSaved(true);
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function del() {
    setDeleting(true); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}", { params: { path: { orgId: org.id, serverId: s.id } }, body: { confirmSlug: slug } }));
      await qc.invalidateQueries({ queryKey: ["mc-servers", org.id] });
      router.push("/minecraft");
    } catch (err) {
      setError(errorMessage(err));
      setDeleting(false);
    }
  }

  const fe = (k: string) => errors[k] ?? Object.entries(errors).find(([f]) => f.startsWith(k + "."))?.[1];

  return (
    <div className="max-w-3xl space-y-6">
      <form onSubmit={save} className="card" noValidate>
        <div className="border-b border-line px-4 py-3">
          <h2 className="text-[13px] font-semibold">Server settings</h2>
          <p className="mt-0.5 text-xs text-muted">Saved changes apply the next time the server starts or restarts.</p>
        </div>
        <fieldset disabled={!editable} className="space-y-4 p-4">
          {error && <ErrorBanner message={error} />}
          {saved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs" role="status">Saved. Restart the server to apply.</div>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="ms-name" error={fe("name")}><input id="ms-name" className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Version" htmlFor="ms-ver" error={fe("version")} hint={s.software === "custom" ? "Custom jars can't change version here." : `Changing it downloads a new ${s.softwareName} build. Back up first.`}>
              {s.software === "custom" ? <input id="ms-ver" className="input" value={version} disabled /> : (
                <select id="ms-ver" className="input" value={version} disabled={!canDeploy} onChange={(e) => setVersion(e.target.value)}>
                  {!versions.data?.versions.some((v) => v.id === s.version) && <option value={s.version}>{s.version}</option>}
                  {versions.data?.versions.map((v) => <option key={v.id} value={v.id}>{v.id}</option>)}
                </select>
              )}
            </Field>
            <Field label="Memory (GiB)" htmlFor="ms-mem" error={fe("memoryBytes")}><input id="ms-mem" className="input" inputMode="decimal" value={memGiB} onChange={(e) => setMemGiB(e.target.value)} /></Field>
            <Field label="Disk reservation (GiB)" htmlFor="ms-disk" error={fe("diskBytes")} hint="Reserved on the node and enforced as a hard limit for world data. Requires XFS project quotas."><input id="ms-disk" className="input" inputMode="decimal" value={diskGiB} onChange={(e) => setDiskGiB(e.target.value)} /></Field>
            <Field label="CPU (vCPU)" htmlFor="ms-cpu" error={fe("cpuMillis")}><input id="ms-cpu" className="input" inputMode="decimal" value={cpu} onChange={(e) => setCpu(e.target.value)} /></Field>
            <Field label="JVM flags" htmlFor="ms-jvm">
              <select id="ms-jvm" className="input" value={jvmPreset} onChange={(e) => setJvmPreset(e.target.value as "aikar" | "none")}>
                <option value="aikar">Aikar&apos;s flags (recommended for Paper)</option><option value="none">JVM defaults</option>
              </select>
            </Field>
            <Field label="Extra JVM arguments" htmlFor="ms-extra" error={fe("jvmExtraArgs")} hint="-D and -X flags only. Heap size comes from the memory limit.">
              <input id="ms-extra" className="input font-mono text-xs" value={jvmExtra} onChange={(e) => setJvmExtra(e.target.value)} placeholder="-Dfile.encoding=UTF-8" />
            </Field>
          </div>

          <div>
            <div className="mb-1.5 text-xs font-medium text-muted">server.properties managed by Arcten</div>
            <p className="mb-2 text-xs text-subtle">These keys are written on every start. Other keys in the file are left alone; edit them in Files. The port and RCON are always managed by Arcten.</p>
            <div className="space-y-2">
              {props.map(([k, v], i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2">
                  <input className="input font-mono text-xs" aria-label="Property name" value={k} placeholder="view-distance"
                    onChange={(e) => setProps(props.map((p, j) => (j === i ? [e.target.value.toLowerCase(), p[1]] : p)))} />
                  <input className="input font-mono text-xs" aria-label={`Value for ${k || "property"}`} value={v}
                    onChange={(e) => setProps(props.map((p, j) => (j === i ? [p[0], e.target.value] : p)))} />
                  <button type="button" aria-label={`Remove ${k}`} onClick={() => setProps(props.filter((_, j) => j !== i))} className="grid h-9 w-9 place-items-center rounded text-subtle hover:bg-raised hover:text-danger"><Trash2 className="h-3.5 w-3.5" /></button>
                </div>
              ))}
              {props.some(([k]) => LOCKED.has(k.trim())) && <p className="text-xs text-danger">server-port, query.port and RCON settings are managed by Arcten.</p>}
              {fe("properties") && <p className="text-xs text-danger">{fe("properties")}</p>}
              <Button type="button" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setProps([...props, ["", ""]])}>Add property</Button>
            </div>
          </div>
        </fieldset>
        {editable && <div className="flex justify-end border-t border-line px-4 py-3"><Button variant="primary" type="submit" loading={busy}>Save changes</Button></div>}
      </form>

      {editable && canDeploy && <JarCard />}

      {canDelete && (
        <section className="card border-danger/30">
          <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-[13px] font-semibold">Delete server</h2>
              <p className="mt-0.5 text-xs text-muted">Stops it and deletes its world, files and local backups from {s.node?.name ?? "the node"}. Delete any off-node backups first so they don&apos;t become detached from their recovery controls.</p>
            </div>
            <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setConfirmDelete(true)}>Delete server</Button>
          </div>
        </section>
      )}

      <Modal open={confirmDelete} onOpenChange={setConfirmDelete} title={`Delete ${s.name}?`}
        description="The world, every file and every local backup on the node are deleted. Delete off-node backups separately before continuing. Download anything else you want to keep first."
        footer={<><Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="danger" loading={deleting} disabled={slug !== s.slug} onClick={del}>Delete forever</Button></>}>
        <Field label={`Type ${s.slug} to confirm`} htmlFor="ms-confirm"><input id="ms-confirm" className="input font-mono text-xs" value={slug} onChange={(e) => setSlug(e.target.value)} autoComplete="off" /></Field>
        {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
      </Modal>
    </div>
  );
}

function JarCard() {
  const { server: s, refresh } = useMcServer();
  const { org } = useOrg();
  const [jarId, setJarId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  async function apply() {
    setBusy(true); setError(null); setDone(false);
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}", { params: { path: { orgId: org.id, serverId: s.id } }, body: { resourceVersion: s.resourceVersion, jarId } }));
      refresh(); setDone(true); setJarId("");
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  return (
    <section className="card" aria-labelledby="jar-h">
      <div className="border-b border-line px-4 py-3">
        <h2 id="jar-h" className="text-[13px] font-semibold">Server jar</h2>
        <p className="mt-0.5 text-xs text-muted">
          Now running: {s.jar ? <>uploaded jar <span className="font-medium text-fg">{s.jar.name}</span></> : <>{s.softwareName} {s.version}{s.build ? ` build ${s.build}` : ""}</>}.
          {" "}Switching applies on the next restart. Back up first.
        </p>
      </div>
      <div className="space-y-3 p-4">
        {error && <ErrorBanner message={error} />}
        {done && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs" role="status">Switched. Restart the server to use it.</div>}
        <JarPicker kind={s.kind === "proxy" ? "proxy" : "server"} id="srv-jar" label="Switch to an uploaded jar" value={jarId} onChange={setJarId} />
        <div className="flex justify-end"><Button variant="primary" size="sm" loading={busy} disabled={!jarId || jarId === s.jar?.id} onClick={apply}>Use this jar</Button></div>
      </div>
    </section>
  );
}
