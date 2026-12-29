"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, DangerConfirm, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/**
 * Move a service to another organisation the viewer can manage. Deployments, revisions, domains,
 * environment and data move with it; access granted on the service and its SFTP logins don't.
 */
export function TransferService({ service }: { service: { id: string; name: string; slug: string } }) {
  const { org, orgs, setOrgId } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const targets = orgs.filter((o) => o.id !== org.id);
  const [targetOrg, setTargetOrg] = useState(targets[0]?.id ?? "");
  const [projectId, setProjectId] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projects = useQuery({
    queryKey: ["projects", targetOrg, "transfer"],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: targetOrg }, query: { limit: 100, sort: "name" } } })),
    enabled: !!targetOrg,
  });
  useEffect(() => { setProjectId(projects.data?.items[0]?.id ?? ""); }, [projects.data]);
  if (!targets.length) return null;
  const project = projects.data?.items.find((p) => p.id === projectId);

  async function transfer() {
    setBusy(true); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/transfer", {
        params: { path: { orgId: org.id, serviceId: service.id } },
        body: { targetOrganizationId: targetOrg, targetProjectId: projectId || undefined, confirmed: true },
      }));
      setOpen(false);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      setOrgId(targetOrg);
      router.push(`/services/${service.id}`);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }

  return (
    <section className="card p-4">
      <h2 className="text-[13px] font-semibold">Transfer to another organisation</h2>
      <p className="mt-1 text-sm text-muted">
        Moves {service.name} with its deployments, revisions, domains, environment variables and data. It keeps running on the same node.
        Access granted on this service and its SFTP logins are removed; if it uses a database, transfer the database instead, from its own page, and this service moves with it.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="Organisation" htmlFor="tr-org">
          <select id="tr-org" className="input" value={targetOrg} onChange={(e) => setTargetOrg(e.target.value)}>
            {targets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </Field>
        <Field label="Project" htmlFor="tr-proj">
          <select id="tr-proj" className="input" value={projectId} onChange={(e) => setProjectId(e.target.value)} disabled={!projects.data?.items.length}>
            {projects.isLoading ? <option>Loading…</option> : projects.data?.items.length ? projects.data.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>) : <option value="">No projects</option>}
          </select>
        </Field>
      </div>
      <Button className="mt-3" icon={<ArrowRightLeft className="h-3.5 w-3.5" />} disabled={!targetOrg || !projectId} onClick={() => { setError(null); setOpen(true); }}>Transfer…</Button>
      <DangerConfirm open={open} onOpenChange={setOpen} title={`Transfer ${service.name}?`} name={service.slug} confirmLabel="Transfer"
        description={`It moves to ${targets.find((o) => o.id === targetOrg)?.name ?? "the other organisation"}${project ? ` (${project.name})` : ""}. People who only had access through this organisation lose it.`}
        busy={busy} error={error} onConfirm={() => void transfer()} />
    </section>
  );
}
