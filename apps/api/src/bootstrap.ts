import type { Config } from "./config.js";
import type { Sql } from "./db.js";
import { newId, newToken } from "./security.js";

export async function setupRequired(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM users`;
  return (row?.n ?? 0) === 0;
}

/**
 * On first run (no users yet) issue a fresh one-time bootstrap token. The raw
 * token is only ever printed to the API's own console; any token from a
 * previous start is invalidated. Returns null once setup is complete.
 */
export async function issueBootstrapToken(sql: Sql, config: Config): Promise<string | null> {
  if (!(await setupRequired(sql))) return null;
  const { raw, hash } = newToken("lsb_");
  await sql.begin(async (tx) => {
    await tx`UPDATE bootstrap_tokens SET consumed_at = now() WHERE consumed_at IS NULL`;
    await tx`INSERT INTO bootstrap_tokens (id, token_hash, expires_at)
             VALUES (${newId()}, ${hash}, now() + ${config.bootstrapTtlMs + " milliseconds"}::interval)`;
  });
  return raw;
}

export function printBootstrapBanner(token: string, config: Config) {
  const lines = [
    "",
    "  ┌──────────────────────────────────────────────────────────────────────┐",
    "  │  LODESTAR FIRST-RUN SETUP                                            │",
    "  │  No administrator exists yet. Open the panel and enter this one-time │",
    "  │  setup token to create the Platform Owner account:                   │",
    "  └──────────────────────────────────────────────────────────────────────┘",
    `     ${config.publicUrl}/setup`,
    `     ${token}`,
    "     (valid until used or the API restarts; restarting issues a new token)",
    "",
  ];
  process.stdout.write(lines.join("\n") + "\n");
}
