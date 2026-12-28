import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess, type Scope } from "../access.js";
import { demand, ErrorBody, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { can } from "../rbac.js";
import { Id, iso, isoReq } from "../schemas.js";

const OrgParams = z.object({ orgId: Id });
const Severity = z.enum(["critical", "warning", "info"]);
const Attention = z.object({
  id: z.string(), severity: Severity, kind: z.string(), title: z.string(), reason: z.string(), href: z.string(), since: z.string().nullable(),
});
const Tally = z.object({ total: z.number(), failed: z.number(), degraded: z.number() });

const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 } as const;

/** Read-only org health aggregates for the overview and monitoring pages. */
/** How long after it starts a step of the usage history has heard from every service. */
const SETTLED_SECONDS = 30;

export const overviewRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  // Mirrors monitoring.ts: admins see everything (subject to token scope), others go through RBAC grants.
  async function canRead(auth: AuthContext, orgId: string, subject: Awaited<ReturnType<typeof orgSubject>>, target: Scope, permission = "service.view") {
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return true;
    return hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes,
      tokenOrganizationId: auth.tokenOrganizationId, orgId, target, permission });
  }
  async function filter<T>(rows: T[], test: (row: T) => Promise<boolean>) {
    const ok = await Promise.all(rows.map(test));
    return rows.filter((_, i) => ok[i]);
  }

  app.get("/organizations/:orgId/overview/health", {
    schema: {
      tags: ["Monitoring"], summary: "Aggregated health, items needing attention and recent deployments", params: OrgParams,
      response: {
        200: z.object({
          /** `minecraft` counts game servers on your nodes and the ones at hosting providers such as Shockbyte. */
          services: Tally, minecraft: Tally, databases: Tally,
          /** How many of the game servers are at a hosting provider, not on a node. */
          externalServers: z.number(),
          nodes: z.object({ total: z.number(), offline: z.number(), degraded: z.number() }),
          alerts: z.object({ active: z.number(), critical: z.number() }),
          attention: z.array(Attention),
          recentDeployments: z.array(z.object({
            id: Id, serviceId: Id, serviceName: z.string(), number: z.number(), status: z.string(), trigger: z.string(),
            commitSha: z.string().nullable(), commitMessage: z.string().nullable(), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable(),
          })),
          uptime: z.object({ monitorsTotal: z.number(), monitorsUp: z.number(), overallStatus: z.enum(["operational", "degraded", "outage", "none"]) }),
          resources: z.object({ totalCpuPercent: z.number().nullable(), totalMemoryUsedBytes: z.number().nullable(), totalStorageBytes: z.number().nullable() }),
          deploymentStats: z.object({ last30d: z.number(), succeeded: z.number(), failed: z.number(), successRate: z.number().nullable() }),
        }),
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const org = req.params.orgId;
    const subject = await orgSubject(sql, auth, org);
    demand(subject, "project.read");

    type Wl = { id: string; name: string; node_id: string | null; observed_state: string; updated_at: Date | null };
    const [svcRows, mcRows, dbRows] = await Promise.all([
      sql<Wl[]>`SELECT id, name, node_id, observed_state, updated_at FROM services WHERE organization_id = ${org} AND deleted_at IS NULL`,
      sql<Wl[]>`SELECT id, name, node_id, observed_state, updated_at FROM minecraft_servers WHERE organization_id = ${org} AND deleted_at IS NULL`,
      sql<(Wl & { project_id: string })[]>`SELECT id, name, project_id, node_id, observed_state, updated_at FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL`,
    ]);
    const [services, servers, databases] = await Promise.all([
      filter(svcRows, (r) => canRead(auth, org, subject, { type: "service", id: r.id })),
      filter(mcRows, (r) => canRead(auth, org, subject, { type: "minecraft_server", id: r.id })),
      filter(dbRows, (r) => canRead(auth, org, subject, { type: "project", id: r.project_id })),
    ]);
    // Game servers at a hosting provider, for people who can see them. One that was imported is already
    // counted as an Arcten server, so it is left out, the same as in the Minecraft list.
    const external = can(subject, "providers.view") ? await sql<{ id: string; name: string | null; status: string; updated_at: Date | null }[]>`
      SELECT id, external_name AS name, updated_at,
             CASE WHEN last_seen_at > now() - interval '10 minutes' THEN coalesce(external_status, 'unknown') ELSE 'unknown' END AS status
      FROM external_server_bindings
      WHERE organization_id = ${org} AND minecraft_server_id IS NULL AND coalesce(external_metadata->>'gameType', 'minecraft') ILIKE '%minecraft%'` : [];
    const serviceIds = services.map((r) => r.id);
    const databaseIds = databases.map((r) => r.id);
    const ids = { service: new Set(serviceIds), minecraft_server: new Set(servers.map((r) => r.id)), database: new Set(databaseIds) };
    const nodeIds = [...new Set([...services, ...servers, ...databases].flatMap((r) => (r.node_id ? [r.node_id] : [])))];

    let monitorsTotal = 0;
    let monitorsUp = 0;
    try {
      const uptimeRows = await sql<{ total: string; up: string }[]>`SELECT count(*) AS total, count(*) FILTER (WHERE last_status = 'up' OR last_status IS NULL) AS up FROM uptime_monitors WHERE organization_id = ${org} AND enabled = true`;
      monitorsTotal = Number(uptimeRows[0]?.total ?? 0);
      monitorsUp = Number(uptimeRows[0]?.up ?? 0);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      if (!msg.includes("uptime_monitors") || !msg.includes("does not exist")) throw err;
    }
    const overallStatus = monitorsTotal === 0 ? "none" as const : monitorsUp === monitorsTotal ? "operational" as const : monitorsUp === 0 ? "outage" as const : "degraded" as const;

    const [nodeRows, deployRows, domainRows, backupRows, alertRows] = await Promise.all([
      nodeIds.length ? sql<{ id: string; name: string; connection_state: string; last_seen_at: Date | null; disk_total: string | null; disk_free: string | null }[]>`
        SELECT n.id, n.name, n.connection_state, n.last_heartbeat_at AS last_seen_at, n.facts->>'diskTotalBytes' AS disk_total, m.disk_free_bytes::text AS disk_free
        FROM nodes n LEFT JOIN LATERAL (
          SELECT disk_free_bytes FROM node_metrics WHERE node_id = n.id AND sampled_at > now() - interval '10 minutes' ORDER BY sampled_at DESC LIMIT 1
        ) m ON true
        WHERE n.id = ANY(${nodeIds}) AND n.removed_at IS NULL` : [],
      serviceIds.length ? sql<{ id: string; service_id: string; service_name: string; number: number; status: string; trigger: string; commit_sha: string | null; commit_message: string | null; error: string | null; created_at: Date; finished_at: Date | null }[]>`
        SELECT d.id, d.service_id, s.name AS service_name, d.number, d.status, d.trigger, d.commit_sha, d.commit_message, d.error, d.created_at, d.finished_at
        FROM deployments d JOIN services s ON s.id = d.service_id
        WHERE d.service_id = ANY(${serviceIds}) ORDER BY d.created_at DESC LIMIT 40` : [],
      serviceIds.length ? sql<{ id: string; service_id: string; hostname: string; dns_detail: string | null; dns_checked_at: Date | null }[]>`
        SELECT id, service_id, hostname, dns_detail, dns_checked_at FROM domains WHERE service_id = ANY(${serviceIds}) AND dns_status = 'mismatch'` : [],
      databaseIds.length ? sql<{ database_id: string; status: string; error: string | null; created_at: Date; finished_at: Date | null }[]>`
        SELECT DISTINCT ON (database_id) database_id, status, error, created_at, finished_at
        FROM database_backups WHERE database_id = ANY(${databaseIds}) AND status IN ('running', 'succeeded', 'failed')
        ORDER BY database_id, created_at DESC` : [],
      sql<{ severity: string; status: string; target_type: string; target_id: string; organization_id: string | null }[]>`
        SELECT severity, status, target_type, target_id, organization_id FROM alerts WHERE (organization_id = ${org} OR organization_id IS NULL) AND status <> 'resolved'`,
    ]);

    const [resourceRows] = await Promise.all([
      serviceIds.length ? sql<{ avg_cpu: string | null; sum_mem: string | null }[]>`
        SELECT avg(m.cpu_percent)::numeric(6,2) AS avg_cpu, sum(m.memory_used_bytes) AS sum_mem
        FROM (SELECT DISTINCT ON (service_id) cpu_percent, memory_used_bytes FROM service_metrics WHERE service_id = ANY(${serviceIds}) AND sampled_at > now() - interval '5 minutes' ORDER BY service_id, sampled_at DESC) m`
      : [{ avg_cpu: null, sum_mem: null }] as { avg_cpu: string | null; sum_mem: string | null }[],
    ]);
    const [storageRows] = await Promise.all([
      serviceIds.length ? sql<{ total_bytes: string | null }[]>`
        SELECT sum(disk_bytes) AS total_bytes FROM resource_reservations WHERE owner_type = 'service' AND owner_id = ANY(${serviceIds})`
      : [{ total_bytes: null }] as { total_bytes: string | null }[],
    ]);
    const totalCpuPercent = resourceRows[0]?.avg_cpu ? Number(resourceRows[0].avg_cpu) : null;
    const totalMemoryUsedBytes = resourceRows[0]?.sum_mem ? Number(resourceRows[0].sum_mem) : null;
    const totalStorageBytes = storageRows[0]?.total_bytes ? Number(storageRows[0].total_bytes) : null;

    const depStatsRows = await sql<{ total: string; succeeded: string; failed: string }[]>`
      SELECT count(*) AS total, count(*) FILTER (WHERE status = 'succeeded') AS succeeded, count(*) FILTER (WHERE status = 'failed') AS failed
      FROM deployments WHERE service_id = ANY(${serviceIds.length ? serviceIds : ["00000000-0000-0000-0000-000000000000"]}) AND created_at > now() - interval '30 days'`;
    const depTotal = Number(depStatsRows[0]?.total ?? 0);
    const depSucceeded = Number(depStatsRows[0]?.succeeded ?? 0);
    const depFailed = Number(depStatsRows[0]?.failed ?? 0);

    const attention: z.infer<typeof Attention>[] = [];
    const push = (a: z.infer<typeof Attention>) => attention.push(a);
    const sinceOf = (d: Date | null) => iso(d);

    for (const s of services) {
      if (s.observed_state === "failed") push({ id: `svc-${s.id}`, severity: "critical", kind: "service", title: `${s.name} has failed`, reason: "The service is not running. Check the latest deployment and logs.", href: `/services/${s.id}`, since: sinceOf(s.updated_at) });
      else if (s.observed_state === "unhealthy") push({ id: `svc-${s.id}`, severity: "critical", kind: "service", title: `${s.name} is unhealthy`, reason: "The service is running but its health check is failing.", href: `/services/${s.id}`, since: sinceOf(s.updated_at) });
    }
    for (const s of servers) {
      if (s.observed_state === "crashed" || s.observed_state === "failed") push({ id: `mc-${s.id}`, severity: "critical", kind: "minecraft", title: `${s.name} has ${s.observed_state === "crashed" ? "crashed" : "failed"}`, reason: "The game server is down. Players cannot connect.", href: `/minecraft/${s.id}`, since: sinceOf(s.updated_at) });
    }
    for (const s of external) {
      if (s.status === "crashed") push({ id: `ext-${s.id}`, severity: "critical", kind: "minecraft", title: `${s.name ?? "A server"} has crashed`, reason: "The game server at your hosting provider is down. Players cannot join until it is started again.", href: `/minecraft/external/${s.id}`, since: sinceOf(s.updated_at) });
    }
    for (const d of databases) {
      if (d.observed_state === "failed") push({ id: `db-${d.id}`, severity: "critical", kind: "database", title: `Database ${d.name} has failed`, reason: "Applications using this database may be erroring.", href: `/databases/${d.id}`, since: sinceOf(d.updated_at) });
    }
    const platform = subject.platformRole !== "none";
    let degradedNodes = 0;
    for (const n of nodeRows) {
      const affected = [...services, ...servers, ...databases].filter((w) => w.node_id === n.id).length;
      if (n.connection_state === "disconnected") {
        push({ id: `node-${n.id}`, severity: "critical", kind: "node", title: `Node ${n.name} is offline`, reason: `The node stopped reporting. ${affected} workload${affected === 1 ? "" : "s"} on it may be unreachable.`, href: platform ? `/nodes/${n.id}` : "/monitoring", since: sinceOf(n.last_seen_at) });
        continue;
      }
      const total = Number(n.disk_total), free = Number(n.disk_free);
      if (n.disk_total && n.disk_free != null && total > 0) {
        const used = 1 - free / total;
        if (used >= 0.8) {
          degradedNodes++;
          push({ id: `disk-${n.id}`, severity: used >= 0.9 ? "critical" : "warning", kind: "disk", title: `Node ${n.name} disk is ${Math.round(used * 100)}% full`, reason: used >= 0.9 ? "Deployments, backups and logs may start failing. Free up space or add storage." : "Disk space is running low.", href: platform ? `/nodes/${n.id}` : "/monitoring", since: null });
        }
      }
    }
    // Latest deployment per service failed in the last 24h, unless the service is already flagged.
    const flagged = new Set(attention.map((a) => a.id));
    const latestBySvc = new Map<string, (typeof deployRows)[number]>();
    for (const d of deployRows) if (!latestBySvc.has(d.service_id)) latestBySvc.set(d.service_id, d);
    for (const d of latestBySvc.values()) {
      if (d.status !== "failed" || flagged.has(`svc-${d.service_id}`) || Date.now() - d.created_at.getTime() > 24 * 3600_000) continue;
      push({ id: `dep-${d.id}`, severity: "warning", kind: "deployment", title: `Deployment #${d.number} of ${d.service_name} failed`, reason: d.error ? d.error.slice(0, 200) : "The new version did not go live; the previous version may still be serving.", href: `/services/${d.service_id}`, since: sinceOf(d.finished_at ?? d.created_at) });
    }
    const svcName = new Map(services.map((s) => [s.id, s.name]));
    for (const d of domainRows) push({ id: `dom-${d.id}`, severity: "warning", kind: "domain", title: `${d.hostname} does not point here`, reason: d.dns_detail ?? `DNS for this domain of ${svcName.get(d.service_id) ?? "a service"} doesn't match, so HTTPS certificates can't be issued.`, href: `/services/${d.service_id}`, since: sinceOf(d.dns_checked_at) });
    const dbName = new Map(databases.map((d) => [d.id, d.name]));
    for (const b of backupRows) {
      const name = dbName.get(b.database_id) ?? "database";
      if (b.status === "failed") push({ id: `bak-${b.database_id}`, severity: "warning", kind: "backup", title: `Last backup of ${name} failed`, reason: b.error ? b.error.slice(0, 200) : "The most recent backup did not complete.", href: `/databases/${b.database_id}`, since: sinceOf(b.finished_at ?? b.created_at) });
      else if (b.status === "succeeded" && Date.now() - (b.finished_at ?? b.created_at).getTime() > 7 * 86400_000) push({ id: `bak-${b.database_id}`, severity: "info", kind: "backup", title: `Backup of ${name} is stale`, reason: "No successful backup in over 7 days.", href: `/databases/${b.database_id}`, since: sinceOf(b.finished_at ?? b.created_at) });
    }
    attention.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (b.since ?? "").localeCompare(a.since ?? ""));

    const visibleAlerts = alertRows.filter((a) => a.organization_id === null ? platform : (ids as Record<string, Set<string>>)[a.target_type]?.has(a.target_id));
    const tally = (rows: Wl[], failed: string[], degraded: string[]) => ({ total: rows.length, failed: rows.filter((r) => failed.includes(r.observed_state)).length, degraded: rows.filter((r) => degraded.includes(r.observed_state)).length });
    const mc = tally(servers, ["crashed", "failed"], ["unknown", "node_offline"]);
    return {
      services: tally(services, ["failed", "unhealthy"], ["unknown", "node_offline"]),
      minecraft: {
        total: mc.total + external.length,
        failed: mc.failed + external.filter((s) => s.status === "crashed").length,
        // "unknown" is a server the provider hasn't reported on for ten minutes.
        degraded: mc.degraded + external.filter((s) => s.status === "unknown").length,
      },
      externalServers: external.length,
      databases: tally(databases, ["failed"], ["unknown", "node_offline"]),
      nodes: { total: nodeRows.length, offline: nodeRows.filter((n) => n.connection_state === "disconnected").length, degraded: degradedNodes },
      alerts: { active: visibleAlerts.length, critical: visibleAlerts.filter((a) => a.severity === "critical").length },
      attention: attention.slice(0, 25),
      recentDeployments: deployRows.slice(0, 6).map((d) => ({
        id: d.id, serviceId: d.service_id, serviceName: d.service_name, number: d.number, status: d.status, trigger: d.trigger,
        commitSha: d.commit_sha, commitMessage: d.commit_message, error: d.error, createdAt: isoReq(d.created_at), finishedAt: iso(d.finished_at),
      })),
      uptime: { monitorsTotal, monitorsUp, overallStatus },
      resources: { totalCpuPercent, totalMemoryUsedBytes, totalStorageBytes },
      deploymentStats: { last30d: depTotal, succeeded: depSucceeded, failed: depFailed, successRate: depTotal > 0 ? Math.round((depSucceeded / depTotal) * 100) : null },
    };
  });

  app.get("/organizations/:orgId/monitoring/series", {
    schema: {
      tags: ["Monitoring"], summary: "Org-wide workload CPU/memory and node network rate series over a window", params: OrgParams,
      querystring: z.object({ minutes: z.coerce.number().int().min(5).max(10080).default(60) }),
      response: {
        200: z.object({
          bucketSeconds: z.number(),
          points: z.array(z.object({ t: z.string(), cpuPercent: z.number().nullable(), memoryUsedBytes: z.number().nullable(), rxBps: z.number().nullable(), txBps: z.number().nullable() })),
          network: z.boolean(),
        }),
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const org = req.params.orgId;
    const subject = await orgSubject(sql, auth, org);
    demand(subject, "project.read");
    const minutes = req.query.minutes;
    const bucket = Math.max(10, Math.round((minutes * 60) / 120));
    const svcRows = await sql<{ id: string }[]>`SELECT id FROM services WHERE organization_id = ${org} AND deleted_at IS NULL`;
    const serviceIds = (await filter(svcRows, (r) => canRead(auth, org, subject, { type: "service", id: r.id }, "service.metrics.view"))).map((r) => r.id);
    const svc = serviceIds.length ? await sql<{ t: Date; cpu: number; mem: string }[]>`
      WITH per AS (
        SELECT date_bin(make_interval(secs => ${bucket}), sampled_at, 'epoch') AS t, service_id, avg(cpu_percent) AS cpu, avg(memory_used_bytes) AS mem
        FROM service_metrics WHERE service_id = ANY(${serviceIds}) AND sampled_at > now() - make_interval(mins => ${minutes})
        GROUP BY 1, 2
      ) SELECT t, sum(cpu)::float AS cpu, sum(mem)::text AS mem FROM per GROUP BY t ORDER BY t` : [];

    // Node traffic is shared infrastructure: only platform staff see it.
    const network = subject.platformRole !== "none";
    const rates = new Map<number, { rx: number | null; tx: number | null }>();
    if (network) {
      const rows = await sql<{ node_id: string; t: Date; rx: string; tx: string }[]>`
        SELECT node_id, date_bin(make_interval(secs => ${bucket}), sampled_at, 'epoch') AS t, max(net_rx_bytes)::text AS rx, max(net_tx_bytes)::text AS tx
        FROM node_metrics n WHERE sampled_at > now() - make_interval(mins => ${minutes})
          AND EXISTS (SELECT 1 FROM nodes x WHERE x.id = n.node_id AND x.removed_at IS NULL)
        GROUP BY 1, 2 ORDER BY 1, 2`;
      let prev: { node: string; t: number; rx: number; tx: number } | null = null;
      for (const r of rows) {
        const t = r.t.getTime(), rx = Number(r.rx), tx = Number(r.tx);
        if (prev && prev.node === r.node_id) {
          const secs = (t - prev.t) / 1000;
          // A counter going backwards (reboot) or a missing bucket makes the rate unknown: draw a gap.
          const ok = secs > 0 && secs <= bucket * 1.5;
          const rxr = ok && rx >= prev.rx ? (rx - prev.rx) / secs : null;
          const txr = ok && tx >= prev.tx ? (tx - prev.tx) / secs : null;
          const cur = rates.get(t) ?? { rx: 0, tx: 0 };
          rates.set(t, { rx: cur.rx == null || rxr == null ? null : cur.rx + rxr, tx: cur.tx == null || txr == null ? null : cur.tx + txr });
        }
        prev = { node: r.node_id, t, rx, tx };
      }
    }
    const byT = new Map<number, { cpu: number | null; mem: number | null }>(svc.map((r) => [r.t.getTime(), { cpu: Math.round(r.cpu * 10) / 10, mem: Number(r.mem) }]));
    // Emit every bucket in the window so missing samples render as gaps rather than interpolated lines.
    const end = Math.floor(Date.now() / 1000 / bucket) * bucket * 1000;
    const start = end - minutes * 60_000;
    const points = [];
    for (let t = Math.ceil(start / 1000 / bucket) * bucket * 1000; t <= end; t += bucket * 1000) {
      const s = byT.get(t), n = rates.get(t);
      points.push({ t: new Date(t).toISOString(), cpuPercent: s?.cpu ?? null, memoryUsedBytes: s?.mem ?? null, rxBps: n?.rx ?? null, txBps: n?.tx ?? null });
    }
    return { bucketSeconds: bucket, points, network };
  });

  app.get("/organizations/:orgId/resource-usage/history", {
    schema: {
      tags: ["Monitoring"], summary: "CPU, memory and network use over time: the total for all services, and CPU and memory for each. Kept for 30 days.", params: OrgParams,
      querystring: z.object({ minutes: z.coerce.number().int().min(5).max(43200).default(1440) }),
      response: {
        200: z.object({
          bucketSeconds: z.number(),
          points: z.array(z.object({ t: z.string(), cpuPercent: z.number().nullable(), memoryUsedBytes: z.number().nullable(), networkRxBytesPerSecond: z.number().nullable(), networkTxBytesPerSecond: z.number().nullable() })),
          // One value for each entry in points, in the same order. null where a service has no samples.
          services: z.array(z.object({ id: z.string(), name: z.string(), cpuPercent: z.array(z.number().nullable()), memoryUsedBytes: z.array(z.number().nullable()) })),
        }),
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const org = req.params.orgId;
    const subject = await orgSubject(sql, auth, org);
    demand(subject, "org.read");
    const { minutes } = req.query;
    // Services report about every 10 seconds. A step is never shorter than a few reports, or one that came late would show as a dip in the total.
    const bucket = Math.max(SETTLED_SECONDS, Math.round((minutes * 60) / 120));
    const all = await sql<{ id: string; name: string }[]>`SELECT id, name FROM services WHERE organization_id = ${org} AND deleted_at IS NULL ORDER BY lower(name), id`;
    const services = await filter(all, (r) => canRead(auth, org, subject, { type: "service", id: r.id }, "service.metrics.view"));
    const now = Date.now() / 1000;
    let end = Math.floor(now / bucket) * bucket;
    // The step that has only just begun is left out, for the same reason: some services have reported into it and others haven't yet.
    if (now - end < SETTLED_SECONDS) end -= bucket;
    const start = Math.ceil((end - minutes * 60) / bucket) * bucket;
    const times: number[] = [];
    for (let t = start; t <= end; t += bucket) times.push(t);
    const rows = services.length ? await sql<{ service_id: string; t: Date; cpu: number; mem: number; rx: number | null; tx: number | null }[]>`
      SELECT service_id, date_bin(make_interval(secs => ${bucket}), sampled_at, 'epoch') AS t, avg(cpu_percent)::float8 AS cpu,
             avg(memory_used_bytes)::float8 AS mem, avg(network_rx_bytes_per_second)::float8 AS rx, avg(network_tx_bytes_per_second)::float8 AS tx
      FROM service_metrics WHERE service_id = ANY(${services.map((r) => r.id)}) AND sampled_at >= ${new Date(start * 1000)}
      GROUP BY 1, 2` : [];

    // Every bucket is listed, so a time without samples is drawn as a gap.
    const empty = () => times.map((): number | null => null);
    const total = { cpu: empty(), mem: empty(), rx: empty(), tx: empty() };
    const each = new Map(services.map((r) => [r.id, { cpu: empty(), mem: empty() }]));
    const add = (to: (number | null)[], i: number, v: number | null) => { if (v != null) to[i] = (to[i] ?? 0) + v; };
    for (const r of rows) {
      const i = (r.t.getTime() / 1000 - start) / bucket;
      const own = each.get(r.service_id);
      if (!own || i < 0 || i >= times.length) continue;
      own.cpu[i] = Math.round(r.cpu * 100) / 100;
      own.mem[i] = Math.round(r.mem);
      add(total.cpu, i, r.cpu);
      add(total.mem, i, Math.round(r.mem));
      add(total.rx, i, r.rx);
      add(total.tx, i, r.tx);
    }
    return {
      bucketSeconds: bucket,
      points: times.map((t, i) => ({
        t: new Date(t * 1000).toISOString(), cpuPercent: total.cpu[i] == null ? null : Math.round(total.cpu[i]! * 100) / 100,
        memoryUsedBytes: total.mem[i]!, networkRxBytesPerSecond: total.rx[i]!, networkTxBytesPerSecond: total.tx[i]!,
      })),
      services: services.map((r) => ({ id: r.id, name: r.name, cpuPercent: each.get(r.id)!.cpu, memoryUsedBytes: each.get(r.id)!.mem })),
    };
  });
};
