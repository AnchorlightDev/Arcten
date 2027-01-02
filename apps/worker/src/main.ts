/**
 * Arcten background worker.
 *
 * Recurring maintenance jobs (durable records in PostgreSQL, a Redis lease so
 * only one replica runs a given job at a time, bounded timeouts, idempotent
 * steps), plus a 1 s loop that drives deployments and folds finished Minecraft
 * operations back into server, backup and restore state.
 */
import postgres from "postgres";
import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { minecraftReconciler, pruneConsoleAndWorkloadMetrics } from "./minecraft.js";
import { evaluateAlerts } from "./alerts.js";
import { pruneServiceLogs } from "./service-logs.js";
import { rolloutDriver } from "./rollouts.js";
import { deploymentOrchestrator } from "./deployments.js";
import { scheduledMinecraftBackups } from "./scheduled-backups.js";
import { alertNotificationDelivery, browserPushDelivery, invitationEmailDelivery, notificationMasterKey, personalEmailDelivery, passwordResetDelivery } from "./notifications.js";
import { databaseReconciler } from "./databases.js";
import { databaseReplicationMonitor } from "./database-replication-monitor.js";
import { databaseAutoFailover } from "./database-auto-failover.js";
import { scheduledDatabaseBackups } from "./scheduled-database-backups.js";
import { sharedRedisAclReconciler } from "./shared-redis-acls.js";
import { sharedIngressReconciler } from "./shared-ingress.js";
import { serviceFailoverWorker } from "./service-failover.js";
import { scheduledServiceJobs } from "./scheduled-service-jobs.js";
import { scheduledServiceBackupReconciler } from "./scheduled-service-backups.js";
import { serviceVolumeBackupReconciler } from "./service-volume-backups.js";
import { databaseBindingRedeployer } from "./database-bindings.js";
import { envRedeployer } from "./env-redeploy.js";
import { spectrumFirewallReconciler } from "./spectrum-firewall.js";
import { bedrockCatalogueRefresher } from "./bedrock-catalogue.js";
import { providerCompanionWorker } from "./provider-companions.js";
import { providerRestartWorker } from "./provider-restarts.js";
import { commandScheduleWorker } from "./command-schedules.js";
import { pluginGitHub } from "@arcten/core/plugin-github";
import { serverFileChecker } from "./server-files.js";
import { providerPluginChecker, providerPluginInstaller, providerPluginWatcher } from "./provider-plugins.js";
import { providerSoftwareWorker } from "./provider-software.js";
import { ownServerSampler } from "./own-servers.js";
import { providerSyncWorker } from "./provider-sync.js";
import { migrationWorker } from "./migration-worker.js";
import { pruneUptimeChecks, uptimeChecker } from "./uptime.js";
import { captureException } from "@arcten/observability/sentry";

const DATABASE_URL = process.env.ARCTEN_DATABASE_URL;
if (!DATABASE_URL) {
  console.error("ARCTEN_DATABASE_URL is required");
  process.exit(1);
}
const sql = postgres(DATABASE_URL, { max: 4, onnotice: () => {} });
const redis = new Redis(process.env.ARCTEN_REDIS_URL ?? "redis://localhost:6379/0", { lazyConnect: true, maxRetriesPerRequest: 1 });
redis.on("error", () => {});
/** Tells the API process that holds a node's connection to send it its queued work. */
const dispatch = (nodeId: string) => redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })).catch(() => {});
const workerId = `worker-${randomUUID().slice(0, 8)}`;
const sentryDsn = process.env.ARCTEN_SENTRY_DSN || null;
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), worker: workerId, msg, ...extra }));
const notificationKey = notificationMasterKey(process.env.ARCTEN_MASTER_KEY);
const github = pluginGitHub(sql, notificationKey);
const deliverNotifications = alertNotificationDelivery(sql, notificationKey, process.env.ARCTEN_PUBLIC_URL);
const deliverPersonalEmails = personalEmailDelivery(sql, notificationKey, process.env.ARCTEN_PUBLIC_URL);
const deliverBrowserPush = browserPushDelivery(sql, notificationKey, process.env.ARCTEN_VAPID_PUBLIC_KEY, process.env.ARCTEN_VAPID_PRIVATE_KEY, process.env.ARCTEN_VAPID_SUBJECT);
const deliverPasswordResets = passwordResetDelivery(sql, notificationKey, process.env.ARCTEN_PUBLIC_URL ?? "http://localhost:3000");
const deliverInvitations = invitationEmailDelivery(sql, notificationKey, process.env.ARCTEN_PUBLIC_URL ?? "http://localhost:3000");
const reportWorkerError = (message: string, error: Error) => {
  log(message, { error: error.message });
  void captureException(sentryDsn, "worker", error);
};

interface Job {
  name: string;
  everyMs: number;
  timeoutMs: number;
  run: () => Promise<Record<string, number>>;
}

const JOBS: Job[] = [
  {
    // If an API replica dies, its agent streams vanish without a clean close. Missing heartbeats
    // mean "we can't see this node" (offline/unknown) — never that its workloads stopped.
    name: "mark-silent-nodes-offline",
    everyMs: 15_000,
    timeoutMs: 10_000,
    run: async () => {
      const r = await sql`UPDATE nodes SET connection_state = 'disconnected', disconnected_at = now()
                          WHERE connection_state = 'connected' AND removed_at IS NULL
                            AND last_heartbeat_at < now() - interval '45 seconds'`;
      return { markedOffline: r.count };
    },
  },
  {
    name: "expire-operations",
    everyMs: 15_000,
    timeoutMs: 10_000,
    run: async () => {
      const r = await sql`UPDATE operations SET status = 'timed_out', finished_at = now(),
                            error = 'No result from the agent before the deadline. The node may be offline; check its state before retrying.'
                          WHERE status IN ('queued', 'dispatched') AND deadline_at < now()`;
      return { timedOut: r.count };
    },
  },
  {
    name: "prune-console-and-workload-metrics",
    everyMs: 5 * 60_000,
    timeoutMs: 120_000,
    run: () => pruneConsoleAndWorkloadMetrics(sql),
  },
  {
    name: "evaluate-alerts",
    everyMs: 20_000,
    timeoutMs: 15_000,
    run: () => evaluateAlerts(sql),
  },
  {
    name: "redeploy-services-after-database-endpoint-change",
    everyMs: 5_000,
    timeoutMs: 10_000,
    run: () => databaseBindingRedeployer(sql),
  },
  {
    name: "redeploy-changed-environments",
    everyMs: 5_000,
    timeoutMs: 10_000,
    run: () => envRedeployer(sql),
  },
  {
    name: "deliver-alert-notifications",
    everyMs: 10_000,
    timeoutMs: 30_000,
    run: deliverNotifications,
  },
  {
    name: "deliver-personal-alert-emails",
    everyMs: 10_000,
    timeoutMs: 120_000,
    run: deliverPersonalEmails,
  },
  {
    name: "deliver-browser-push-notifications",
    everyMs: 10_000,
    timeoutMs: 30_000,
    run: deliverBrowserPush,
  },
  {
    name: "deliver-password-reset-emails",
    everyMs: 10_000,
    timeoutMs: 30_000,
    run: deliverPasswordResets,
  },
  {
    name: "deliver-invitation-emails",
    everyMs: 10_000,
    timeoutMs: 30_000,
    run: deliverInvitations,
  },
  {
    name: "purge-invitation-email-history",
    everyMs: 24 * 60 * 60_000,
    timeoutMs: 60_000,
    run: async () => {
      const r = await sql`DELETE FROM invitation_email_outbox
        WHERE status IN ('delivered', 'failed', 'cancelled', 'expired')
          AND created_at < now() - interval '30 days'`;
      return { deleted: r.count };
    },
  },
  {
    name: "purge-password-reset-history",
    everyMs: 24 * 60 * 60_000,
    timeoutMs: 60_000,
    run: async () => {
      const r = await sql`DELETE FROM password_reset_requests
        WHERE status IN ('failed', 'consumed', 'cancelled', 'expired')
          AND created_at < now() - interval '30 days'`;
      return { deleted: r.count };
    },
  },
  {
    name: "prune-node-metrics",
    everyMs: 30 * 60_000,
    timeoutMs: 120_000,
    run: async () => {
      const r = await sql`DELETE FROM node_metrics WHERE sampled_at < now() - interval '24 hours'`;
      return { deleted: r.count };
    },
  },
  {
    name: "prune-service-logs",
    everyMs: 60 * 60_000,
    timeoutMs: 120_000,
    run: () => pruneServiceLogs(sql),
  },
  {
    name: "prune-uptime-checks",
    everyMs: 60 * 60_000,
    timeoutMs: 120_000,
    run: () => pruneUptimeChecks(sql),
  },
  {
    name: "purge-expired-sessions",
    everyMs: 15 * 60_000,
    timeoutMs: 60_000,
    run: async () => {
      const r = await sql`DELETE FROM sessions WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`;
      return { deleted: r.count };
    },
  },
  {
    name: "purge-stale-tokens",
    everyMs: 60 * 60_000,
    timeoutMs: 60_000,
    run: async () => {
      const b = await sql`DELETE FROM bootstrap_tokens WHERE consumed_at IS NOT NULL OR expires_at < now()`;
      const i = await sql`DELETE FROM invitations WHERE (accepted_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < now())
                          AND created_at < now() - interval '30 days'`;
      const t = await sql`DELETE FROM api_tokens WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`;
      // Connected apps (OAuth): codes nobody used, and connections that ended more than a week ago.
      await sql`DELETE FROM oauth_authorization_codes WHERE expires_at < now()`;
      // Player history of servers at hosting providers: quiet times are worked out from the last few weeks only.
      await sql`DELETE FROM external_server_player_samples WHERE sampled_at < now() - interval '35 days'`;
      await sql`DELETE FROM external_server_restarts WHERE finished_at < now() - interval '30 days'`;
      await sql`DELETE FROM external_lag_reports WHERE happened_at < now() - interval '30 days'`;
      await sql`DELETE FROM minecraft_command_runs WHERE ran_at < now() - interval '30 days'`;
      // Every server they were for is gone.
      await sql`DELETE FROM minecraft_command_schedules s WHERE NOT EXISTS (SELECT 1 FROM minecraft_command_schedule_servers x WHERE x.schedule_id = s.id)`;
      const g = await sql`DELETE FROM oauth_grants WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`;
      return { bootstrapTokens: b.count, invitations: i.count, apiTokens: t.count, oauthGrants: g.count };
    },
  },
  {
    name: "unlock-expired-lockouts",
    everyMs: 5 * 60_000,
    timeoutMs: 30_000,
    run: async () => {
      const r = await sql`UPDATE users SET locked_until = NULL, failed_login_count = 0 WHERE locked_until < now()`;
      return { unlocked: r.count };
    },
  },
  {
    name: "sync-hosting-providers",
    everyMs: 60_000,
    timeoutMs: 60_000,
    run: providerSyncWorker(sql),
  },
  {
    // Player counts of servers at a provider are kept by the job above.
    name: "sample-minecraft-players",
    everyMs: 60_000,
    timeoutMs: 20_000,
    run: ownServerSampler(sql),
  },
  {
    // Countdowns warn players at set moments, the last one ten seconds before the restart.
    name: "restart-provider-servers",
    everyMs: 5_000,
    timeoutMs: 120_000,
    run: providerRestartWorker(sql, undefined, dispatch),
  },
  {
    // Quick when nothing is due, so "Check now" in the panel is answered within a few seconds.
    name: "check-provider-software",
    everyMs: 10_000,
    timeoutMs: 180_000,
    run: providerSoftwareWorker(sql, undefined, dispatch),
  },
  {
    // The first check of a server downloads all its plugins, which takes some seconds. Later ones are quick.
    name: "check-provider-plugins",
    everyMs: 10_000,
    timeoutMs: 300_000,
    run: providerPluginChecker(sql, undefined, dispatch, github),
  },
  {
    // One server at a time, for two minutes per run. A big file can take longer.
    name: "check-server-files",
    everyMs: 15_000,
    timeoutMs: 600_000,
    run: serverFileChecker(sql, undefined, dispatch),
  },
  {
    name: "install-provider-plugins",
    everyMs: 5_000,
    timeoutMs: 600_000,
    run: providerPluginInstaller(sql, undefined, dispatch, github),
  },
  {
    // Whether a server came back with its updated plugins, and whether they all loaded.
    name: "watch-updated-plugins",
    everyMs: 60_000,
    timeoutMs: 300_000,
    run: providerPluginWatcher(sql, undefined, dispatch),
  },
  {
    name: "run-scheduled-commands",
    everyMs: 5_000,
    timeoutMs: 300_000,
    run: commandScheduleWorker(sql, undefined, dispatch),
  },
  {
    name: "read-provider-companions",
    everyMs: 20_000,
    timeoutMs: 120_000,
    run: providerCompanionWorker(sql, undefined, dispatch),
  },
  {
    name: "process-migrations",
    everyMs: 30_000,
    timeoutMs: 120_000,
    run: migrationWorker(sql),
  },
];

/** Redis lease so concurrent worker replicas don't run the same job. Fails closed. */
async function withLease(job: Job, fn: () => Promise<void>) {
  const key = `arcten:lease:${job.name}`;
  let ok: string | null = null;
  try {
    ok = await redis.set(key, workerId, "PX", job.timeoutMs, "NX");
  } catch {
    log("redis unavailable; skipping run to avoid duplicate execution", { job: job.name });
    return;
  }
  if (!ok) return;
  try {
    await fn();
  } finally {
    // Release only if we still hold it.
    await redis.eval(`if redis.call("get",KEYS[1])==ARGV[1] then return redis.call("del",KEYS[1]) end return 0`, 1, key, workerId).catch(() => {});
  }
}

async function runJob(job: Job) {
  await withLease(job, async () => {
    const started = Date.now();
    try {
      const result = await Promise.race([
        job.run(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${job.timeoutMs}ms`)), job.timeoutMs)),
      ]);
      log("job complete", { job: job.name, ms: Date.now() - started, ...result });
    } catch (err) {
      log("job failed", { job: job.name, error: (err as Error).message });
      void captureException(sentryDsn, "worker", err);
    }
  });
}

let stopping = false;
const timers: NodeJS.Timeout[] = [];

let deploying = false;
async function runDeployments(tick: () => Promise<void>) {
  if (deploying || stopping) return;
  deploying = true;
  try {
    await tick();
  } catch (err) {
    log("deployment loop error", { error: (err as Error).message });
    void captureException(sentryDsn, "worker", err);
  } finally {
    deploying = false;
  }
}

async function main() {
  await sql`SELECT 1`;
  await redis.connect().catch((e) => log("redis connect failed; will retry", { error: e.message }));
  log("worker started", { jobs: [...JOBS.map((j) => j.name), "reconcile-shared-redis-acls", "refresh-minecraft-spectrum-firewall-ranges", "refresh-bedrock-catalogue"] });

  // Deployments: woken by Redis signals, with a 1 s poll as the source of truth.
  const tick = deploymentOrchestrator(
    sql,
    async (nodeId) => void (await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })).catch(() => {})),
    log,
  );
  const deployTick = tick;
  const mcTick = minecraftReconciler(sql, log);
  const dbTick = databaseReconciler(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const rolloutTick = rolloutDriver(sql, async (nodeId) => void (await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })).catch(() => {})), log);
  const backupTick = scheduledMinecraftBackups(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const databaseBackupTick = scheduledDatabaseBackups(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const serviceJobTick = scheduledServiceJobs(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const serviceBackupTick = scheduledServiceBackupReconciler(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const serviceVolumeBackupTick = serviceVolumeBackupReconciler(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const redisAclTick = sharedRedisAclReconciler(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const redisAclJob: Job = { name: "reconcile-shared-redis-acls", everyMs: 60_000, timeoutMs: 50_000, run: redisAclTick };
  const replicationMonitorTick = databaseReplicationMonitor(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const replicationMonitorJob: Job = { name: "monitor-database-replication", everyMs: 30_000, timeoutMs: 15_000, run: replicationMonitorTick };
  const databaseAutoFailoverTick = databaseAutoFailover(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const databaseAutoFailoverJob: Job = { name: "automatic-database-failover", everyMs: 10_000, timeoutMs: 8_000, run: databaseAutoFailoverTick };
  const ingressTick = sharedIngressReconciler(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const spectrumFirewallTick = spectrumFirewallReconciler(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const bedrockCatalogueTick = bedrockCatalogueRefresher(sql, log);
  const failoverTick = serviceFailoverWorker(sql, async (nodeId) => { await redis.publish(`arcten:node:${nodeId}`, JSON.stringify({ type: "dispatch" })); }, log);
  const runBackups = () => void backupTick().catch((err) => reportWorkerError("scheduled backup tick failed", err));
  runBackups();
  timers.push(setInterval(runBackups, 60_000));
  const runDatabaseBackups = () => void databaseBackupTick().catch((err) => reportWorkerError("scheduled database backup tick failed", err));
  runDatabaseBackups();
  timers.push(setInterval(runDatabaseBackups, 60_000));
  const runServiceJobs = () => void serviceJobTick().catch((err) => reportWorkerError("scheduled application jobs tick failed", err));
  runServiceJobs();
  timers.push(setInterval(runServiceJobs, 15_000));
  const runServiceBackups = () => void serviceBackupTick().catch((err) => reportWorkerError("scheduled workload data backup reconciliation failed", err));
  runServiceBackups();
  timers.push(setInterval(runServiceBackups, 15_000));
  const runServiceVolumeBackups = () => void serviceVolumeBackupTick().catch((err) => reportWorkerError("service volume backup reconciliation failed", err));
  runServiceVolumeBackups();
  timers.push(setInterval(runServiceVolumeBackups, 15_000));
  void runJob(redisAclJob);
  timers.push(setInterval(() => !stopping && void runJob(redisAclJob), redisAclJob.everyMs));
  void runJob(replicationMonitorJob);
  timers.push(setInterval(() => !stopping && void runJob(replicationMonitorJob), replicationMonitorJob.everyMs));
  void runJob(databaseAutoFailoverJob);
  timers.push(setInterval(() => !stopping && void runJob(databaseAutoFailoverJob), databaseAutoFailoverJob.everyMs));
  const runIngress = () => void ingressTick().catch((err) => reportWorkerError("shared ingress reconciliation failed", err));
  runIngress();
  timers.push(setInterval(runIngress, 5_000));
  // No lease: each monitor is claimed in the database, and a slow address may take a minute.
  const uptime = uptimeChecker(sql, (err) => reportWorkerError("uptime check failed", err));
  const runUptime = () => void (!stopping && uptime.start().catch((err) => reportWorkerError("uptime checks failed to start", err)));
  runUptime();
  timers.push(setInterval(runUptime, 5_000));
  const spectrumFirewallJob: Job = { name: "refresh-minecraft-spectrum-firewall-ranges", everyMs: 60_000, timeoutMs: 30_000, run: spectrumFirewallTick };
  void runJob(spectrumFirewallJob);
  timers.push(setInterval(() => !stopping && void runJob(spectrumFirewallJob), spectrumFirewallJob.everyMs));
  const bedrockCatalogueJob: Job = { name: "refresh-bedrock-catalogue", everyMs: 60_000, timeoutMs: 11 * 60_000, run: bedrockCatalogueTick };
  void runJob(bedrockCatalogueJob);
  timers.push(setInterval(() => !stopping && void runJob(bedrockCatalogueJob), bedrockCatalogueJob.everyMs));
  const failoverJob: Job = { name: "stateless-service-cold-failover", everyMs: 30_000, timeoutMs: 25_000, run: failoverTick };
  void runJob(failoverJob);
  timers.push(setInterval(() => !stopping && void runJob(failoverJob), failoverJob.everyMs));
  const both = async () => { await deployTick(); await mcTick(); await dbTick(); await rolloutTick(); };
  const sub = redis.duplicate({ lazyConnect: false, enableOfflineQueue: true, maxRetriesPerRequest: null });
  sub.on("error", () => {});
  void sub.subscribe("arcten:deployments", "arcten:operations").catch(() => {});
  sub.on("message", () => void runDeployments(both));
  timers.push(setInterval(() => void runDeployments(both), 1000));
  for (const job of JOBS) {
    void runJob(job);
    timers.push(setInterval(() => !stopping && void runJob(job), job.everyMs));
  }
}

async function shutdown(signal: string) {
  stopping = true;
  timers.forEach(clearInterval);
  log("shutting down", { signal });
  redis.disconnect();
  await sql.end({ timeout: 5 });
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

main().catch(async (err) => {
  console.error(err.message);
  await captureException(sentryDsn, "worker", err);
  process.exit(1);
});
