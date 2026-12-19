import { Redis } from "ioredis";
import path from "node:path";
import { buildApp } from "./app.js";
import { startAutoUpdatePoller } from "./auto-update.js";
import { startPlatformUpdateWatcher } from "./platform-updates.js";
import { issueBootstrapToken, printBootstrapBanner } from "./bootstrap.js";
import { localBus, redisBus } from "./bus.js";
import { localEventBus, redisEventBus } from "./event-bus.js";
import { loadConfig } from "./config.js";
import { connect, migrate } from "./db.js";
import { AgentGateway } from "./gateway.js";
import { loadOrCreateCA } from "./pki.js";
import { loadMasterKey } from "./secrets.js";

async function main() {
  const config = loadConfig();
  const sql = connect(config.databaseUrl);
  await sql`SELECT 1`.catch((err) => {
    throw new Error(`Cannot reach PostgreSQL at ARCTEN_DATABASE_URL: ${err.message}`);
  });
  const applied = await migrate(sql, config.migrationsDir);
  if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);

  const mk = loadMasterKey({ env: config.env, value: config.masterKey, devKeyFile: path.join(config.dataDir, "dev-master.key") });
  const ca = await loadOrCreateCA(sql, mk);

  const redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
  redis.on("error", () => {}); // health endpoint and rate limiter report degradation
  const redisUp = await redis.connect().then(() => true, (err) => {
    console.warn(`Redis unavailable (${err.message}); continuing degraded.`);
    return false;
  });
  const bus = redisUp ? redisBus(redis) : localBus();
  const eventBus = redisUp ? redisEventBus(redis) : localEventBus();

  const app = await buildApp({ config, sql, redis, agent: { ca, bus }, eventBus, mk });

  const gateway = new AgentGateway({ sql, config, bus, ca, log: app.log, mk, eventBus });
  app.deps.gateway = gateway;

  await app.listen({ host: config.host, port: config.port });
  const stopAutoUpdate = startAutoUpdatePoller({ sql, mk, redis: redisUp ? redis : null, log: app.log });
  const stopPlatformWatch = startPlatformUpdateWatcher({ sql, mk, log: app.log });

  const gwPort = await gateway.start();
  app.log.info({ port: gwPort, advertised: config.gatewayAddress }, "agent gateway listening (gRPC, mutual TLS)");

  const token = await issueBootstrapToken(sql, config);
  if (token) printBootstrapBanner(token, config);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    await gateway.stop();
    stopAutoUpdate();
    stopPlatformWatch();
    await app.close();
    await bus.close();
    await eventBus.close();
    redis.disconnect();
    await sql.end({ timeout: 5 });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
