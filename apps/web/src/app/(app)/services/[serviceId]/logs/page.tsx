"use client";

import { LiveUsage } from "@/components/live-usage";
import { LogViewer, useLogStream } from "@/components/log-viewer";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

export default function LogsTab() {
  const { service: s } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", s.id);
  const canView = access.has("service.logs.view") && !!s.currentRevision;
  const live = useLogStream(canView ? `/api/v1/organizations/${org.id}/services/${s.id}/logs/stream?tail=500` : null);

  if (!access.has("service.logs.view")) return <p className="text-sm text-muted">Your service access doesn’t include viewing runtime logs.</p>;
  if (!s.currentRevision) return <p className="text-sm text-muted">No revision is running yet, so there are no runtime logs.</p>;

  return (
    <>
      {access.has("service.metrics.view") && <LiveUsage orgId={org.id} serviceId={s.id} className="mb-4" />}
      <LogViewer lines={live.lines} state={live.state} message={live.message} onClear={live.clear} fileName={`${s.slug}-logs.txt`}
        headerNote={s.kind === "scheduled_job" ? "Output from recent scheduled job runs." : <>Streamed live from {s.node?.name ?? "the node"}; nothing is stored in the control plane.</>} />
    </>
  );
}
