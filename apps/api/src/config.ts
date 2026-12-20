import { z } from "zod";
import { fileURLToPath } from "node:url";

// Cross-platform: URL.pathname yields "/C:/…" on Windows, which fs then
// resolves to a bogus "C:\C:\…". fileURLToPath produces a native path.
const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../../database/migrations", import.meta.url));

const durationMs = (def: number) =>
  z.coerce.number().int().positive().default(def);

const schema = z.object({
  ARCTEN_ENV: z.enum(["development", "production"]).default("development"),
  ARCTEN_API_HOST: z.string().default("0.0.0.0"),
  ARCTEN_API_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  ARCTEN_DATABASE_URL: z.string().min(1, "ARCTEN_DATABASE_URL is required"),
  ARCTEN_REDIS_URL: z.string().default("redis://localhost:6379/0"),
  ARCTEN_MIGRATIONS_DIR: z.string().default(DEFAULT_MIGRATIONS_DIR),
  /** Public URL of the web panel. Used for Origin checks and invitation links. */
  ARCTEN_PUBLIC_URL: z.string().url().default("http://localhost:3000"),
  ARCTEN_COOKIE_SECURE: z.enum(["true", "false"]).optional(),
  ARCTEN_SESSION_TTL_MS: durationMs(12 * 60 * 60 * 1000),
  ARCTEN_BOOTSTRAP_TTL_MS: durationMs(24 * 60 * 60 * 1000),
  ARCTEN_INVITE_TTL_MS: durationMs(7 * 24 * 60 * 60 * 1000),
  ARCTEN_LOGIN_RATE_LIMIT: z.coerce.number().int().positive().default(10),
  ARCTEN_API_RATE_LIMIT_READ: z.coerce.number().int().positive().default(300),
  ARCTEN_API_RATE_LIMIT_WRITE: z.coerce.number().int().positive().default(60),
  ARCTEN_API_RATE_LIMIT_WINDOW_S: z.coerce.number().int().min(10).max(600).default(60),
  ARCTEN_LOCKOUT_ATTEMPTS: z.coerce.number().int().positive().default(8),
  ARCTEN_LOCKOUT_MS: durationMs(15 * 60 * 1000),
  /** base64 32 bytes. Required in production; dev generates one under ARCTEN_DATA_DIR. */
  ARCTEN_MASTER_KEY: z.string().optional(),
  ARCTEN_DATA_DIR: z.string().default(new URL("../../../.arcten", import.meta.url).pathname),
  /** Port the agent gateway (gRPC over mTLS) listens on. */
  ARCTEN_AGENT_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(8443),
  /** host:port agents dial. Must be reachable from every node. */
  ARCTEN_AGENT_GATEWAY_ADDRESS: z.string().default("localhost:8443"),
  /** Extra DNS names / IPs for the gateway certificate, comma-separated. */
  ARCTEN_AGENT_GATEWAY_NAMES: z.string().default(""),
  ARCTEN_SHARED_INGRESS_IP: z.union([z.string().ip({ version: "v4" }), z.literal("")]).default(""),
  ARCTEN_INGRESS_SOURCE_IP: z.union([z.string().ip({ version: "v4" }), z.literal("")]).default(""),
  ARCTEN_NODE_CERT_TTL_MS: durationMs(30 * 24 * 60 * 60 * 1000),
  ARCTEN_ENROLL_TTL_MS: durationMs(60 * 60 * 1000),
  ARCTEN_HEARTBEAT_INTERVAL_S: z.coerce.number().int().min(2).max(120).default(10),
  ARCTEN_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  ARCTEN_SENTRY_DSN: z.union([z.literal(""), z.string().url().refine((value) => value.startsWith("https://"), "Must be an HTTPS Sentry DSN")]).default(""),
  /** VAPID public key used by browser push subscriptions. Private key stays in the worker environment. */
  ARCTEN_VAPID_PUBLIC_KEY: z.union([z.literal(""), z.string().regex(/^[A-Za-z0-9_-]{87}=?$/, "Must be a base64url P-256 public key")]).default(""),
  /** Shockbyte OAuth application client ID. */
  ARCTEN_SHOCKBYTE_CLIENT_ID: z.string().default(""),
  /** Shockbyte OAuth application client secret. */
  ARCTEN_SHOCKBYTE_CLIENT_SECRET: z.string().default(""),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const e = parsed.data;
  if (e.ARCTEN_VAPID_PUBLIC_KEY) {
    const publicKey = Buffer.from(e.ARCTEN_VAPID_PUBLIC_KEY, "base64url");
    if (publicKey.length !== 65 || publicKey[0] !== 4 || publicKey.toString("base64url") !== e.ARCTEN_VAPID_PUBLIC_KEY.replace(/=$/, "")) {
      throw new Error("Invalid configuration: ARCTEN_VAPID_PUBLIC_KEY must encode an uncompressed P-256 public key.");
    }
  }
  const cookieSecure = e.ARCTEN_COOKIE_SECURE
    ? e.ARCTEN_COOKIE_SECURE === "true"
    : e.ARCTEN_ENV === "production";
  if (e.ARCTEN_ENV === "production" && !cookieSecure) {
    throw new Error("Production requires ARCTEN_COOKIE_SECURE=true — serve the panel over HTTPS.");
  }
  if (e.ARCTEN_ENV === "production" && /arcten_dev/.test(e.ARCTEN_DATABASE_URL)) {
    throw new Error("Refusing to start in production with the development database credentials.");
  }
  return {
    env: e.ARCTEN_ENV,
    host: e.ARCTEN_API_HOST,
    port: e.ARCTEN_API_PORT,
    databaseUrl: e.ARCTEN_DATABASE_URL,
    redisUrl: e.ARCTEN_REDIS_URL,
    migrationsDir: e.ARCTEN_MIGRATIONS_DIR,
    publicUrl: e.ARCTEN_PUBLIC_URL.replace(/\/$/, ""),
    cookieSecure,
    sessionTtlMs: e.ARCTEN_SESSION_TTL_MS,
    bootstrapTtlMs: e.ARCTEN_BOOTSTRAP_TTL_MS,
    inviteTtlMs: e.ARCTEN_INVITE_TTL_MS,
    loginRateLimit: e.ARCTEN_LOGIN_RATE_LIMIT,
    apiRateLimitRead: e.ARCTEN_API_RATE_LIMIT_READ,
    apiRateLimitWrite: e.ARCTEN_API_RATE_LIMIT_WRITE,
    apiRateLimitWindowS: e.ARCTEN_API_RATE_LIMIT_WINDOW_S,
    lockoutAttempts: e.ARCTEN_LOCKOUT_ATTEMPTS,
    lockoutMs: e.ARCTEN_LOCKOUT_MS,
    logLevel: e.ARCTEN_LOG_LEVEL,
    sentryDsn: e.ARCTEN_SENTRY_DSN || null,
    vapidPublicKey: e.ARCTEN_VAPID_PUBLIC_KEY || null,
    masterKey: e.ARCTEN_MASTER_KEY,
    dataDir: e.ARCTEN_DATA_DIR,
    gatewayPort: e.ARCTEN_AGENT_GATEWAY_PORT,
    gatewayAddress: e.ARCTEN_AGENT_GATEWAY_ADDRESS,
    sharedIngressIp: e.ARCTEN_SHARED_INGRESS_IP.trim() || null,
    ingressSourceIp: e.ARCTEN_INGRESS_SOURCE_IP.trim() || null,
    gatewayNames: [
      e.ARCTEN_AGENT_GATEWAY_ADDRESS.replace(/:\d+$/, "").replace(/^\[|\]$/g, ""),
      "localhost",
      "127.0.0.1",
      ...e.ARCTEN_AGENT_GATEWAY_NAMES.split(",").map((s) => s.trim()).filter(Boolean),
    ],
    nodeCertTtlMs: e.ARCTEN_NODE_CERT_TTL_MS,
    enrollTtlMs: e.ARCTEN_ENROLL_TTL_MS,
    heartbeatIntervalS: e.ARCTEN_HEARTBEAT_INTERVAL_S,
    shockbyteClientId: e.ARCTEN_SHOCKBYTE_CLIENT_ID || null,
    shockbyteClientSecret: e.ARCTEN_SHOCKBYTE_CLIENT_SECRET || null,
  };
}
