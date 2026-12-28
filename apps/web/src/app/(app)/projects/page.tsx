"use client";

import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, FolderKanban, Plus, Search } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState, type FormEvent } from "react";
import { ProjectLogo } from "@/components/project-logo";
import { Avatar, Button, cx, EmptyState, EnvBadge, ErrorBanner, Field, Modal, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, ENV_LABEL, errorMessage, ArctenApiError, unwrap, type Environment } from "@/lib/api";
import { useOrg } from "@/lib/org";

const PAGE = 20;

function useDebounced<T>(v: T, ms = 250) {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setD(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return d;
}

function CreateProject({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const router = useRouter();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [environment, setEnv] = useState<Environment>("production");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setName(""); setDescription(""); setEnv("production"); setErrors({}); setError(null);
    }
  }, [open]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null);
    try {
      const p = await unwrap(api.POST("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: org.id } }, body: { name, description, environment } }));
      await qc.invalidateQueries({ queryKey: ["projects", org.id] });
      await qc.invalidateQueries({ queryKey: ["overview", org.id] });
      onOpenChange(false);
      router.push(`/projects/${p.id}`);
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else if (err instanceof ArctenApiError && err.body.code === "slug_taken") setErrors({ name: err.message });
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="New project"
      description="Projects group services, Minecraft networks and databases."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" type="submit" form="create-project" loading={busy}>Create project</Button>
        </>
      }
    >
      <form id="create-project" onSubmit={submit} className="space-y-4" noValidate>
        {error && <ErrorBanner message={error} />}
        <Field label="Name" htmlFor="p-name" error={errors.name}>
          <input id="p-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Crafting For Christ" aria-invalid={!!errors.name} />
        </Field>
        <Field label="Description" htmlFor="p-desc" error={errors.description} hint="Optional">
          <textarea id="p-desc" rows={2} className="input h-auto py-2" value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <fieldset>
          <legend className="label">Environment</legend>
          <div className="grid grid-cols-3 gap-2">
            {(Object.keys(ENV_LABEL) as Environment[]).map((env) => (
              <label key={env} className={cx("flex cursor-pointer items-center justify-center rounded border px-2 py-2 text-xs transition-colors",
                environment === env ? "border-accent bg-accent/10 text-fg" : "border-line-strong text-muted hover:border-subtle")}>
                <input type="radio" name="env" value={env} checked={environment === env} onChange={() => setEnv(env)} className="sr-only" />
                {ENV_LABEL[env]}
              </label>
            ))}
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

function ProjectsInner() {
  const { org, can } = useOrg();
  const params = useSearchParams();
  const [q, setQ] = useState("");
  const [env, setEnv] = useState<Environment | "">("");
  const [offset, setOffset] = useState(0);
  const [creating, setCreating] = useState(params.get("new") === "1" && can("project.create"));
  const dq = useDebounced(q);
  useEffect(() => setOffset(0), [dq, env]);

  const list = useQuery({
    queryKey: ["projects", org.id, dq, env, offset],
    queryFn: () =>
      unwrap(api.GET("/api/v1/organizations/{orgId}/projects", {
        params: { path: { orgId: org.id }, query: { q: dq || undefined, environment: env || undefined, limit: PAGE, offset, sort: "name" } },
      })),
    placeholderData: keepPreviousData,
  });
  // Counted here because this list only holds the services this person may see.
  const services = useQuery({
    queryKey: ["services", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services", { params: { path: { orgId: org.id }, query: {} } })),
  });
  const data = list.data;
  const filtered = !!dq || !!env;

  return (
    <>
      <PageHeader
        title="Projects"
        description="Each project holds the services, networks and databases for one product or environment."
        actions={can("project.create") && <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreating(true)}>New project</Button>}
      />

      <div className="mb-3 flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
          <input className="input pl-8" placeholder="Search projects" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search projects" />
        </div>
        <div className="flex gap-1 rounded border border-line bg-surface p-0.5" role="group" aria-label="Filter by environment">
          {(["", "production", "staging", "development"] as const).map((e) => (
            <button key={e || "all"} onClick={() => setEnv(e)} aria-pressed={env === e}
              className={cx("h-8 flex-1 rounded px-3 text-xs transition-colors sm:flex-none", env === e ? "bg-raised font-medium text-fg" : "text-muted hover:text-fg")}>
              {e ? ENV_LABEL[e] : "All"}
            </button>
          ))}
        </div>
      </div>

      {list.isError && <div className="mb-3"><ErrorBanner message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>}

      <div className="card overflow-hidden">
        {!data ? (
          <div className="space-y-px">{[0, 1, 2, 3].map((i) => <div key={i} className="px-4 py-3.5"><Skeleton className="h-5" /></div>)}</div>
        ) : data.items.length === 0 ? (
          filtered ? (
            <EmptyState icon={<Search className="h-5 w-5" />} title="No matching projects" body="Try a different search or environment filter." />
          ) : (
            <EmptyState
              icon={<FolderKanban className="h-5 w-5" />}
              title="No projects yet"
              body="Create a project to start grouping websites, Minecraft servers and databases."
              action={can("project.create") && <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreating(true)}>New project</Button>}
            />
          )
        ) : (
          <table className="w-full text-[13px]">
            <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
              <tr>
                <th className="px-4 py-2.5 font-medium">Name</th>
                <th className="px-4 py-2.5 font-medium">Environment</th>
                <th className="hidden px-4 py-2.5 font-medium md:table-cell">Services</th>
                <th className="hidden px-4 py-2.5 font-medium md:table-cell">Created by</th>
                <th className="hidden px-4 py-2.5 text-right font-medium sm:table-cell">Updated</th>
              </tr>
            </thead>
            <tbody className={cx("divide-y divide-line", list.isFetching && "opacity-70")}>
              {data.items.map((p) => (
                <tr key={p.id} className="group relative hover:bg-raised/40">
                  <td className="px-4 py-3">
                    <Link href={`/projects/${p.id}`} className="flex items-center gap-3 after:absolute after:inset-0">
                      <ProjectLogo name={p.name} url={p.logoUrl} />
                      <div className="min-w-0">
                        <div className="font-medium group-hover:text-accent-text">{p.name}</div>
                        <div className="font-mono text-2xs text-subtle">{p.slug}</div>
                      </div>
                    </Link>
                  </td>
                  <td className="px-4 py-3"><EnvBadge env={p.environment} /></td>
                  <td className="hidden px-4 py-3 text-xs text-subtle md:table-cell">{services.data?.items.filter((s) => s.projectId === p.id).length ?? ""}</td>
                  <td className="hidden px-4 py-3 md:table-cell">
                    {p.createdBy && <span className="flex items-center gap-2 text-muted"><Avatar name={p.createdBy.displayName} size={20} />{p.createdBy.displayName}</span>}
                  </td>
                  <td className="hidden px-4 py-3 text-right text-xs text-subtle sm:table-cell">{timeAgo(p.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {data && data.total > PAGE && (
          <div className="flex items-center justify-between border-t border-line px-4 py-2.5 text-xs text-muted">
            <span>{offset + 1}–{Math.min(offset + PAGE, data.total)} of {data.total}</span>
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} aria-label="Previous page"><ChevronLeft className="h-4 w-4" /></Button>
              <Button size="sm" variant="ghost" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)} aria-label="Next page"><ChevronRight className="h-4 w-4" /></Button>
            </div>
          </div>
        )}
      </div>
      {data && data.total > 0 && data.total <= PAGE && <p className="mt-2 text-xs text-subtle">{data.total} project{data.total === 1 ? "" : "s"}</p>}

      <CreateProject open={creating} onOpenChange={setCreating} />
    </>
  );
}

export default function ProjectsPage() {
  return (
    <Suspense>
      <ProjectsInner />
    </Suspense>
  );
}
