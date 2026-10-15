import { loadConfig } from "../config.js";
import { connect, migrate } from "../db.js";

const config = loadConfig();
const sql = connect(config.databaseUrl);
const applied = await migrate(sql, config.migrationsDir);
console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
await sql.end();
