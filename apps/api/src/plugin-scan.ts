/** Looks through jars people upload, before they reach a server. */
import { createHash } from "node:crypto";
import { scanPlugin } from "@arcten/core/plugin-malware";
import type { Sql } from "./db.js";
import { ApiError } from "./http.js";

/** Whether a file is looked through when it is uploaded. */
export const isScanned = (path: string) => /\.jar$/i.test(path);

/**
 * Throws when the file is known malware that nobody in the organisation marked as safe. One that only has signs
 * of it goes through: the next check of the server's plugins shows them and raises an alert.
 */
export async function refuseMalware(sql: Sql, orgId: string, file: Buffer): Promise<void> {
  const scan = await scanPlugin(file);
  if (scan.result !== "malware") return;
  const [trusted] = await sql`SELECT 1 FROM trusted_plugin_files WHERE organization_id = ${orgId} AND sha512 = ${createHash("sha512").update(file).digest("hex")}`;
  if (!trusted) throw new ApiError(409, "malware_found", `This file contains malware, so it wasn't uploaded. ${scan.signs[0] ?? ""}`.trim());
}
