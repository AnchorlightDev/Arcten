import postgres from "postgres";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export type Sql = postgres.Sql;

export function connect(url: string): Sql {
  return postgres(url, {
    max: 20,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
    transform: { undefined: null },
  });
}

const MIGRATION_LOCK = 0x10de57a2; // "lodestar"

/**
 * Applies every *.up.sql in `dir` not yet recorded in schema_migrations, in
 * lexical order, each in its own transaction. A Postgres advisory lock stops
 * two API instances migrating concurrently.
 */
export async function migrate(sql: Sql, dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".up.sql")).sort();
  if (files.length === 0) throw new Error(`No migrations found in ${dir}`);

  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    const done = new Set((await tx<{ version: string }[]>`SELECT version FROM schema_migrations`).map((r) => r.version));
    const applied: string[] = [];
    for (const f of files) {
      const version = f.replace(/\.up\.sql$/, "");
      if (done.has(version)) continue;
      const body = await readFile(path.join(dir, f), "utf8");
      await tx.savepoint(async (sp) => {
        await sp.unsafe(body);
        await sp`INSERT INTO schema_migrations(version) VALUES (${version})`;
      });
      applied.push(version);
    }
    return applied;
  });
}
