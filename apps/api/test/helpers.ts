import { Redis } from "ioredis";
import { buildApp } from "../src/app.js";
import { issueBootstrapToken } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { connect, migrate } from "../src/db.js";
import { localBus } from "../src/bus.js";
import { localEventBus } from "../src/event-bus.js";
import { loadOrCreateCA } from "../src/pki.js";
import { loadMasterKey } from "../src/secrets.js";

export const TEST_DB =
  process.env.ARCTEN_TEST_DATABASE_URL ?? "postgres://arcten:arcten_dev@localhost:5432/arcten_test";

/** Fresh schema + app per test file. Requires a real PostgreSQL; Redis optional. */
export async function setupTestApp(opts: { redis?: boolean; rateLimit?: number; providerRunnerSocket?: string } = {}) {
  const config = loadConfig({
    ARCTEN_DATABASE_URL: TEST_DB,
    ARCTEN_LOG_LEVEL: "silent",
    ARCTEN_PUBLIC_URL: "http://panel.test",
    ARCTEN_LOGIN_RATE_LIMIT: String(opts.rateLimit ?? 1000),
    ARCTEN_LOCKOUT_ATTEMPTS: "3",
    ...(opts.providerRunnerSocket ? { ARCTEN_PROVIDER_RUNNER_SOCKET: opts.providerRunnerSocket } : {}),
  } as NodeJS.ProcessEnv);
  const sql = connect(config.databaseUrl);
  await sql`DROP SCHEMA public CASCADE`;
  await sql`CREATE SCHEMA public`;
  await migrate(sql, config.migrationsDir);
  const redis = opts.redis ? new Redis(process.env.ARCTEN_REDIS_URL ?? "redis://localhost:6379/15") : null;
  if (redis) await redis.flushdb();
  const mk = loadMasterKey({ env: "development", value: Buffer.alloc(32, 7).toString("base64"), devKeyFile: "" });
  const ca = await loadOrCreateCA(sql, mk);
  const bus = localBus();
  const app = await buildApp({ config, sql, redis, agent: { ca, bus }, eventBus: localEventBus(), mk });
  await app.ready();
  const bootstrapToken = (await issueBootstrapToken(sql, config))!;
  return {
    app,
    sql,
    config,
    bootstrapToken,
    ca,
    bus,
    mk,
    async close() {
      await app.close();
      redis?.disconnect();
      await sql.end({ timeout: 1 });
    },
  };
}

type App = Awaited<ReturnType<typeof setupTestApp>>["app"];

/** Minimal cookie-carrying client over fastify.inject. */
export function client(app: App) {
  let cookie = "";
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({
      method: method as "GET",
      url,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? { "x-arcten-csrf": "1" } : {}), ...headers },
    });
    const set = res.headers["set-cookie"];
    const first = Array.isArray(set) ? set[0] : set;
    if (first) {
      const pair = first.split(";")[0]!;
      cookie = pair.endsWith("=") ? "" : pair;
    }
    return { status: res.statusCode, body: res.body ? safeJson(res.body) : null, headers: res.headers };
  };
  return {
    get: (u: string, h?: Record<string, string>) => call("GET", u, undefined, h),
    post: (u: string, b?: unknown, h?: Record<string, string>) => call("POST", u, b ?? {}, h),
    patch: (u: string, b?: unknown) => call("PATCH", u, b ?? {}),
    put: (u: string, b?: unknown) => call("PUT", u, b ?? {}),
    del: (u: string, b?: unknown) => call("DELETE", u, b),
    get cookie() {
      return cookie;
    },
  };
}

function safeJson(s: string) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export const OWNER = {
  email: "ben@anchorlight.dev",
  displayName: "Ben",
  password: "correct horse battery staple",
  organizationName: "Anchorlight",
};
