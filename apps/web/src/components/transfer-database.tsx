"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, DangerConfirm, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/**
 * Move a database to another organisation the viewer can manage. The services linked to it move
 * too, as an app can't use another organisation's database. No data is copied.
 */
export function TransferDatabase({ database }: { database: { id: string; name: string; slug: string } }) {
  const { org, orgs, setOrgId } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const targets = orgs.filter((o) => o.id !== org.id);
  const [targetOrg, setTargetOrg] = useState(targets[0]?.id ?? "");
  const [projectId, setProjectId] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const path = { orgId: org.id, dbId: database.id };
  const linked = useQuery({
    queryKey: ["database-transfer", org.id, database.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}/transfer", { params: { path } })),
    enabled: !!targets.length,
  });
  const projects = useQuery({
    queryKey: ["projects", targetOrg, "transfer"],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: targetOrg }, query: { limit: 100, sort: "name" } } })),
    enabled: !!targetOrg,
  });
  useEffect(() => { setProjectId(projects.data?.items[0]?.id ?? ""); }, [projects.data]);
  if (!targets.length) return null;
  const target = targets.find((o) => o.id === targetOrg);
  const project = projects.data?.items.find((p) => p.id === projectId);
  const services = linked.data?.services ?? [];
  const names = services.map((s) => s.name).join(", ");

  async function transfer() {
    setBusy(true); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/transfer", {
        params: { path }, body: { targetOrganizationId: targetOrg, targetProjectId: projectId, confirmed: true },
      }));
      setOpen(false);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      setOrgId(targetOrg);
      router.push(`/databases/${database.id}`);
    } catch (e) { setError(errorMessage(e)); void linked.refetch(); } finally { setBusy(false); }
  }

  return (
    <section className="card mt-4 p-4">
      <h2 className="text-[13px] font-semibold">Transfer to another organisation</h2>
      <p className="mt-1 text-sm text-muted">
        Moves {database.name} with its backups and connection details. Nothing is copied or restarted, and it stays on the same node.
        {services.length ? ` The services linked to it move too: ${names}. Access granted on them and their SFTP logins are removed.` : linked.data ? " No services are linked to it." : ""}
      </p>
      {linked.isError && <div className="mt-3"><ErrorBanner message={errorMessage(linked.error)} /></div>}
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="Organisation" htmlFor="td-org">
          <select id="td-org" className="input" value={targetOrg} onChange={(e) => { setTargetOrg(e.target.value); setProjectId(""); }}>
            {targets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </Field>
        <Field label="Project" htmlFor="td-proj">
          <select id="td-proj" className="input" value={projectId} onChange={(e) => setProjectId(e.target.value)} disabled={!projects.data?.items.length}>
            {projects.isLoading ? <option>Loading…</option> : projects.data?.items.length ? projects.data.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>) : <option value="">No projects</option>}
          </select>
        </Field>
      </div>
      <Button className="mt-3" icon={<ArrowRightLeft className="h-3.5 w-3.5" />} disabled={!linked.data || !project} onClick={() => { setError(null); setOpen(true); }}>Transfer…</Button>
      <DangerConfirm open={open} onOpenChange={setOpen} title={`Transfer ${database.name}?`} name={database.slug} confirmLabel="Transfer"
        description={`${services.length ? `${database.name} and ${names} move` : "It moves"} to ${target?.name ?? "the other organisation"}${project ? ` (${project.name})` : ""}. People who only had access through this organisation lose it.`}
        busy={busy} error={error} onConfirm={() => void transfer()} />
    </section>
  );
}
