"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Boxes, ChevronRight, Database, Globe, Network, Pencil, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { ServiceStatusBadge } from "@/components/service-status";
import { Badge, Button, cx, EnvBadge, ErrorBanner, Field, initials, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, ENV_LABEL, errorMessage, LodestarApiError, unwrap, type Environment } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function ProjectPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const { org, can } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const key = ["project", org.id, projectId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects/{projectId}", { params: { path: { orgId: org.id, projectId } } })),
    retry: (n, e) => !(e instanceof LodestarApiError && e.status === 404) && n < 2,
  });
  const services = useQuery({
    queryKey: ["services", org.id, "project", projectId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services", { params: { path: { orgId: org.id }, query: { projectId } } })),
  });
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);

  if (q.error instanceof LodestarApiError && q.error.status === 404) {
    return (
      <div className="card px-6 py-14 text-center">
        <h1 className="text-sm font-semibold">Project not found</h1>
        <p className="mt-1 text-sm text-muted">It may have been archived, or you don't have access to it.</p>
        <Link href="/projects" className="mt-4 inline-block text-sm text-accent hover:underline">Back to projects</Link>
      </div>
    );
  }
  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  const p = q.data;

  const workloads = [
    { icon: Boxes, title: "Minecraft servers", body: "Paper, Purpur and Vanilla with a live console, files, worlds and backups.", m: "Milestone 3" },
    { icon: Network, title: "Minecraft networks", body: "Velocity proxies with secure forwarding to private backends.", m: "Milestone 4" },
    { icon: Database, title: "Managed databases", body: "PostgreSQL, MySQL, MariaDB and Redis with engine-native backups.", m: "Milestone 5" },
  ];

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/projects" className="hover:text-fg">Projects</Link>
        <ChevronRight className="h-3 w-3" />
        <span className="text-muted">{p?.name ?? "…"}</span>
      </nav>

      {!p ? (
        <Skeleton className="h-24" />
      ) : (
        <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-md border border-line-strong bg-raised text-sm font-semibold text-muted">{initials(p.name)}</span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight">{p.name}</h1>
                <EnvBadge env={p.environment} />
              </div>
              <p className="mt-1 max-w-xl text-sm text-muted">{p.description || <span className="text-subtle">No description</span>}</p>
            </div>
          </div>
          <div className="flex gap-2">
            {can("project.update") && <Button icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(true)}>Edit</Button>}
            {can("project.delete") && <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setArchiving(true)}>Archive</Button>}
          </div>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <section className="lg:col-span-2" aria-labelledby="workloads">
          <div className="mb-3 flex items-center justify-between">
            <h2 id="workloads" className="text-[13px] font-semibold">Services</h2>
            {can("project.update") && <Link href="/services/new"><Button size="sm" icon={<Globe className="h-3.5 w-3.5" />}>New web service</Button></Link>}
          </div>
          <div className="card divide-y divide-line">
            {(services.data?.items ?? []).map((svc) => (
              <Link key={svc.id} href={`/services/${svc.id}`} className="flex items-center gap-3.5 px-4 py-3 hover:bg-raised/40">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded border border-line bg-bg text-subtle"><Globe className="h-4 w-4" /></span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium">{svc.name}</div>
                  <div className="truncate text-xs text-muted">{svc.domains[0] ?? "Internal"} · {svc.node?.name ?? "unplaced"}{svc.currentRevision ? ` · r${svc.currentRevision.number}` : ""}</div>
                </div>
                <ServiceStatusBadge status={svc.status} />
              </Link>
            ))}
            {services.data && services.data.items.length === 0 && (
              <div className="px-4 py-5 text-sm text-muted">No web services yet. Deploy one from a Git repository.</div>
            )}
            {workloads.map((w) => (
              <div key={w.title} className="flex items-start gap-3.5 px-4 py-3.5 opacity-80">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded border border-line bg-bg text-subtle"><w.icon className="h-4 w-4" /></span>
                <div className="flex-1">
                  <div className="text-[13px] font-medium">{w.title}</div>
                  <div className="mt-0.5 text-xs text-muted">{w.body}</div>
                </div>
                <Badge>{w.m}</Badge>
              </div>
            ))}
          </div>
        </section>

        <aside aria-labelledby="details">
          <h2 id="details" className="mb-3 text-[13px] font-semibold">Details</h2>
          <dl className="card divide-y divide-line text-[13px]">
            {[
              ["Slug", p ? <code className="font-mono text-xs">{p.slug}</code> : null],
              ["Environment", p ? ENV_LABEL[p.environment] : null],
              ["Created by", p?.createdBy?.displayName ?? "—"],
              ["Created", p ? new Date(p.createdAt).toLocaleDateString("en-AU", { dateStyle: "medium" }) : null],
              ["Last updated", p ? timeAgo(p.updatedAt) : null],
              ["Revision", p ? <span className="font-mono text-xs">v{p.resourceVersion}</span> : null],
              ["Project ID", p ? <code className="break-all font-mono text-2xs text-subtle">{p.id}</code> : null],
            ].map(([k, v]) => (
              <div key={String(k)} className="flex items-start justify-between gap-4 px-4 py-2.5">
                <dt className="shrink-0 text-muted">{k}</dt>
                <dd className="text-right">{v ?? <Skeleton className="h-4 w-20" />}</dd>
              </div>
            ))}
          </dl>
        </aside>
      </div>

      {p && (
        <>
          <EditProject open={editing} onOpenChange={setEditing} project={p} onSaved={() => { qc.invalidateQueries({ queryKey: key }); qc.invalidateQueries({ queryKey: ["projects", org.id] }); }} />
          <ArchiveProject open={archiving} onOpenChange={setArchiving} project={p} onArchived={() => { qc.invalidateQueries({ queryKey: ["projects", org.id] }); qc.invalidateQueries({ queryKey: ["overview", org.id] }); router.replace("/projects"); }} />
        </>
      )}
    </>
  );
}

type P = { id: string; name: string; slug: string; description: string; environment: Environment; resourceVersion: number };

function EditProject({ open, onOpenChange, project, onSaved }: { open: boolean; onOpenChange: (o: boolean) => void; project: P; onSaved: () => void }) {
  const { org } = useOrg();
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [environment, setEnv] = useState<Environment>(project.environment);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) { setName(project.name); setDescription(project.description); setEnv(project.environment); setError(null); }
  }, [open, project]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}/projects/{projectId}", {
        params: { path: { orgId: org.id, projectId: project.id } },
        body: { resourceVersion: project.resourceVersion, name, description, environment },
      }));
      onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Edit project"
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="edit-project" loading={busy}>Save changes</Button></>}>
      <form id="edit-project" onSubmit={submit} className="space-y-4">
        {error && <ErrorBanner message={error} />}
        <Field label="Name" htmlFor="e-name"><input id="e-name" className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Description" htmlFor="e-desc"><textarea id="e-desc" rows={2} className="input h-auto py-2" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
        <fieldset>
          <legend className="label">Environment</legend>
          <div className="grid grid-cols-3 gap-2">
            {(Object.keys(ENV_LABEL) as Environment[]).map((env) => (
              <label key={env} className={cx("flex cursor-pointer items-center justify-center rounded border px-2 py-2 text-xs", environment === env ? "border-accent bg-accent/10" : "border-line-strong text-muted")}>
                <input type="radio" name="e-env" className="sr-only" checked={environment === env} onChange={() => setEnv(env)} />
                {ENV_LABEL[env]}
              </label>
            ))}
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

function ArchiveProject({ open, onOpenChange, project, onArchived }: { open: boolean; onOpenChange: (o: boolean) => void; project: P; onArchived: () => void }) {
  const { org } = useOrg();
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setConfirm(""); setError(null); } }, [open]);

  async function archive() {
    setBusy(true); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/projects/{projectId}", {
        params: { path: { orgId: org.id, projectId: project.id } }, body: { confirmSlug: confirm },
      }));
      onOpenChange(false);
      onArchived();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={`Archive ${project.name}?`}
      description="The project will be hidden from Lodestar. Its audit history is kept."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="danger" onClick={archive} loading={busy} disabled={confirm !== project.slug}>Archive project</Button></>}>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <Field label={`Type ${project.slug} to confirm`} htmlFor="confirm">
        <input id="confirm" className="input font-mono text-xs" autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </Field>
    </Modal>
  );
}
