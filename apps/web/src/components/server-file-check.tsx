"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button, ErrorBanner, Modal, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/**
 * What the malware checks found among a server's files, for Arcten's own servers and those at a hosting provider.
 * `canCheck`: may ask for a check. `canTrust`: may mark a file as safe, which counts on every server.
 */
export function ServerFileCheck({ bindingId, canCheck, canTrust }: { bindingId: string; canCheck: boolean; canTrust: boolean }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const path = { orgId: org.id, bindingId }, key = ["server-file-check", bindingId];
  const state = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/file-check", { params: { path } })),
    refetchInterval: (q) => (q.state.data?.checking ? 10_000 : 60_000),
  });
  type State = NonNullable<typeof state.data>;
  const [trusting, setTrusting] = useState<State["found"][number] | null>(null);
  const onSuccess = (data: State) => { qc.setQueryData(key, data); setTrusting(null); };
  const check = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/file-check", { params: { path } })), onSuccess,
  });
  const trust = useMutation({
    mutationFn: (body: { path: string; trusted: boolean }) => unwrap(api.PUT("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/file-check/trust", { params: { path }, body })), onSuccess,
  });

  if (state.isError) return <div className="mb-3"><ErrorBanner message={errorMessage(state.error)} onRetry={() => void state.refetch()} /></div>;
  const s = state.data;
  if (!s) return null;
  const open = s.found.filter((f) => !f.trusted), infected = open.some((f) => f.result === "malware");
  const failure = check.error ?? (trusting ? null : trust.error);
  const files = `${s.filesChecked.toLocaleString()} file${s.filesChecked === 1 ? "" : "s"}`;

  return (
    <section className="card mb-3" aria-labelledby="file-check-title">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-2.5">
        {open.length ? <ShieldAlert className={`h-4 w-4 shrink-0 ${infected ? "text-danger" : "text-warn"} mt-0.5`} aria-hidden /> : <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-subtle" aria-hidden />}
        <div className="min-w-[14rem] flex-1">
          <h2 id="file-check-title" className="text-sm font-medium">
            {infected ? "Malware found" : open.length ? "Possible malware found" : s.checkedAt ? "No known malware found" : "Malware check"}
          </h2>
          <p className="text-xs text-muted">
            {s.checkedAt
              ? `${files} that can run something checked ${timeAgo(s.checkedAt)}.${s.checking ? " Checking again now." : ""}`
              : s.error ? "" : "Looking through this server's files. The first time can take a while."}
            {s.filesSkipped > 0 && ` ${s.filesSkipped} couldn't be checked, most often because they are too big.`}
            {!s.complete && " Some folders weren't looked in, because there are too many or they couldn't be read."}
          </p>
          {s.error && <p className="text-xs text-warn">The last try stopped: {s.error} Arcten goes on by itself.</p>}
        </div>
        {canCheck && <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={check.isPending || s.checking} onClick={() => check.mutate()}>Check now</Button>}
      </div>
      {failure && <div className="border-t border-line p-3"><ErrorBanner message={errorMessage(failure)} /></div>}
      {open.length > 0 && (
        <p role="alert" className={`border-t border-line px-4 py-2.5 text-xs ${infected ? "bg-danger-soft" : "bg-warn-soft"}`}>
          {infected
            ? "Stop the server and delete the file. Whatever put it there may still be on the server, so replace your plugins and mods with fresh downloads, and change passwords and keys stored on this server."
            : "This is a sign, not proof: some harmless files do the same things. Find out where the file came from, and mark it as safe if you trust it."}
        </p>
      )}
      {s.found.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {s.found.map((f) => (
            <li key={f.path} className="px-4 py-2.5 text-xs">
              <p className="break-all font-mono">{f.path}</p>
              {f.trusted
                ? <p className="mt-1 text-muted">Marked as safe, although it has signs of malware. {canTrust && <button type="button" className="hover:text-fg hover:underline" disabled={trust.isPending} onClick={() => trust.mutate({ path: f.path, trusted: false })}>Take that back</button>}</p>
                : <>
                    <ul className={`mt-1 ${f.result === "malware" ? "text-danger" : "text-warn"}`}>{f.signs.map((sign) => <li key={sign} className="break-words">{sign}</li>)}</ul>
                    {canTrust && <button type="button" className="mt-1 text-muted hover:text-fg hover:underline" onClick={() => { trust.reset(); setTrusting(f); }}>Mark as safe</button>}
                  </>}
            </li>
          ))}
        </ul>
      )}
      {trusting && (
        <Modal open onOpenChange={(o) => !o && setTrusting(null)} title={`Mark ${trusting.path.split("/").pop()} as safe?`}
          description="Arcten stops warning about this exact file on all your servers. Any other version of it is still checked."
          footer={<><Button variant="ghost" onClick={() => setTrusting(null)}>Cancel</Button><Button variant="danger" loading={trust.isPending} onClick={() => trust.mutate({ path: trusting.path, trusted: true })}>Mark as safe</Button></>}>
          <ul className="space-y-1 text-sm">{trusting.signs.map((sign) => <li key={sign} className="break-words">{sign}</li>)}</ul>
          {trusting.result === "malware" && <p className="mt-3 text-sm text-danger">This matches a known kind of malware. Only go on if you are certain that it is a mistake.</p>}
          {trust.isError && <div className="mt-3"><ErrorBanner message={errorMessage(trust.error)} /></div>}
        </Modal>
      )}
    </section>
  );
}
