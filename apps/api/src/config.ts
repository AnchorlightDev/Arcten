import { z } from "zod";
import { fileURLToPath } from "node:url";

// Cross-platform: URL.pathname yields "/C:/…" on Windows, which fs then
// resolves to a bogus "C:\C:\…". fileURLToPath produces a native path.
const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../../database/migrations", import.meta.url));

const durationMs = (def: number) =>
  z.coerce.number().int().positive().default(def);

const schema = z.object({
  LODESTAR_ENV: z.enum(["development", "production"]).default("development"),
  LODESTAR_API_HOST: z.string().default("0.0.0.0"),
  LODESTAR_API_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LODESTAR_DATABASE_URL: z.string().min(1, "LODESTAR_DATABASE_URL is required"),
  LODESTAR_REDIS_URL: z.string().default("redis://localhost:6379/0"),
  LODESTAR_MIGRATIONS_DIR: z.string().default(DEFAULT_MIGRATIONS_DIR),
  /** Public URL of the web panel. Used for Origin checks and invitation links. */
  LODESTAR_PUBLIC_URL: z.string().url().default("http://localhost:3000"),
  LODESTAR_COOKIE_SECURE: z.enum(["true", "false"]).optional(),
  LODESTAR_SESSION_TTL_MS: durationMs(12 * 60 * 60 * 1000),
  LODESTAR_BOOTSTRAP_TTL_MS: durationMs(24 * 60 * 60 * 1000),
  LODESTAR_INVITE_TTL_MS: durationMs(7 * 24 * 60 * 60 * 1000),
  LODESTAR_LOGIN_RATE_LIMIT: z.coerce.number().int().positive().default(10),
  LODESTAR_LOCKOUT_ATTEMPTS: z.coerce.number().int().positive().default(8),
  LODESTAR_LOCKOUT_MS: durationMs(15 * 60 * 1000),
  /** base64 32 bytes. Required in production; dev generates one under LODESTAR_DATA_DIR. */
  LODESTAR_MASTER_KEY: z.string().optional(),
  LODESTAR_DATA_DIR: z.string().default(new URL("../../../.lodestar", import.meta.url).pathname),
  /** Port the agent gateway (gRPC over mTLS) listens on. */
  LODESTAR_AGENT_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(8443),
  /** host:port agents dial. Must be reachable from every node. */
  LODESTAR_AGENT_GATEWAY_ADDRESS: z.string().default("localhost:8443"),
  /** Extra DNS names / IPs for the gateway certificate, comma-separated. */
  LODESTAR_AGENT_GATEWAY_NAMES: z.string().default(""),
  LODESTAR_SHARED_INGRESS_IP: z.union([z.string().ip({ version: "v4" }), z.literal("")]).default(""),
  LODESTAR_INGRESS_SOURCE_IP: z.union([z.string().ip({ version: "v4" }), z.literal("")]).default(""),
  LODESTAR_NODE_CERT_TTL_MS: durationMs(30 * 24 * 60 * 60 * 1000),
  LODESTAR_ENROLL_TTL_MS: durationMs(60 * 60 * 1000),
  LODESTAR_HEARTBEAT_INTERVAL_S: z.coerce.number().int().min(2).max(120).default(10),
  LODESTAR_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  LODESTAR_SENTRY_DSN: z.union([z.literal(""), z.string().url().refine((value) => value.startsWith("https://"), "Must be an HTTPS Sentry DSN")]).default(""),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const e = parsed.data;
  const cookieSecure = e.LODESTAR_COOKIE_SECURE
    ? e.LODESTAR_COOKIE_SECURE === "true"
    : e.LODESTAR_ENV === "production";
  if (e.LODESTAR_ENV === "production" && !cookieSecure) {
    throw new Error("Production requires LODESTAR_COOKIE_SECURE=true — serve the panel over HTTPS.");
  }
  if (e.LODESTAR_ENV === "production" && /lodestar_dev/.test(e.LODESTAR_DATABASE_URL)) {
    throw new Error("Refusing to start in production with the development database credentials.");
  }
  return {
    env: e.LODESTAR_ENV,
    host: e.LODESTAR_API_HOST,
    port: e.LODESTAR_API_PORT,
    databaseUrl: e.LODESTAR_DATABASE_URL,
    redisUrl: e.LODESTAR_REDIS_URL,
    migrationsDir: e.LODESTAR_MIGRATIONS_DIR,
    publicUrl: e.LODESTAR_PUBLIC_URL.replace(/\/$/, ""),
    cookieSecure,
    sessionTtlMs: e.LODESTAR_SESSION_TTL_MS,
    bootstrapTtlMs: e.LODESTAR_BOOTSTRAP_TTL_MS,
    inviteTtlMs: e.LODESTAR_INVITE_TTL_MS,
    loginRateLimit: e.LODESTAR_LOGIN_RATE_LIMIT,
    lockoutAttempts: e.LODESTAR_LOCKOUT_ATTEMPTS,
    lockoutMs: e.LODESTAR_LOCKOUT_MS,
    logLevel: e.LODESTAR_LOG_LEVEL,
    sentryDsn: e.LODESTAR_SENTRY_DSN || null,
    masterKey: e.LODESTAR_MASTER_KEY,
    dataDir: e.LODESTAR_DATA_DIR,
    gatewayPort: e.LODESTAR_AGENT_GATEWAY_PORT,
    gatewayAddress: e.LODESTAR_AGENT_GATEWAY_ADDRESS,
    sharedIngressIp: e.LODESTAR_SHARED_INGRESS_IP.trim() || null,
    ingressSourceIp: e.LODESTAR_INGRESS_SOURCE_IP.trim() || null,
    gatewayNames: [
      e.LODESTAR_AGENT_GATEWAY_ADDRESS.replace(/:\d+$/, "").replace(/^\[|\]$/g, ""),
      "localhost",
      "127.0.0.1",
      ...e.LODESTAR_AGENT_GATEWAY_NAMES.split(",").map((s) => s.trim()).filter(Boolean),
    ],
    nodeCertTtlMs: e.LODESTAR_NODE_CERT_TTL_MS,
    enrollTtlMs: e.LODESTAR_ENROLL_TTL_MS,
    heartbeatIntervalS: e.LODESTAR_HEARTBEAT_INTERVAL_S,
  };
}
