// Writes the OpenAPI 3.1 contract generated from the route schemas.
import { writeFile, mkdir } from "node:fs/promises";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { connect } from "../db.js";
import { localBus } from "../bus.js";
import { localEventBus } from "../event-bus.js";
import type { CA } from "../pki.js";

const config = loadConfig({ ...process.env, ARCTEN_DATABASE_URL: process.env.ARCTEN_DATABASE_URL ?? "postgres://unused@localhost/unused", ARCTEN_LOG_LEVEL: "silent" });
const sql = connect(config.databaseUrl);
// The contract only needs route schemas; no CA or bus is used while generating it.
const app = await buildApp({ config, sql, redis: null, agent: { ca: {} as CA, bus: localBus() }, eventBus: localEventBus(), mk: { version: 1, key: Buffer.alloc(32) } });
await app.ready();
const out = new URL("../../../../packages/contracts/openapi.json", import.meta.url);
await mkdir(new URL(".", out), { recursive: true });
await writeFile(out, JSON.stringify(app.swagger(), null, 2) + "\n");
console.log(`Wrote ${out.pathname}`);
await app.close();
await sql.end({ timeout: 0 });
