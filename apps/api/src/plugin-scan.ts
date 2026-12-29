/** Looks through files people upload that can run something, before they reach a server. */
import { createHash } from "node:crypto";
import { isCheckedFile, scanFile } from "@arcten/core/server-files";
import type { Sql } from "./db.js";
import { ApiError } from "./http.js";

/** Whether a file is looked through when it is uploaded. */
export const isScanned = (path: string) => isCheckedFile(path);

/**
 * Throws when the file is known malware that nobody in the organisation marked as safe. One that only has signs
 * of it goes through, and this returns true: have the server's files checked with `checkFilesSoon`, which shows
 * them and raises an alert.
 */
export async function refuseMalware(sql: Sql, orgId: string, path: string, file: Buffer): Promise<boolean> {
  const scan = await scanFile(path.startsWith("/") ? path : `/${path}`, file);
  if (scan.result !== "malware") return scan.result === "suspicious";
  const [trusted] = await sql`SELECT 1 FROM trusted_plugin_files WHERE organization_id = ${orgId} AND sha512 = ${createHash("sha512").update(file).digest("hex")}`;
  if (!trusted) throw new ApiError(409, "malware_found", `This file contains malware, so it wasn't uploaded. ${scan.signs[0] ?? ""}`.trim());
  return false;
}

/** Have the worker look through a server's files now. When it is already doing that, it does so again afterwards. */
export const checkFilesSoon = (sql: Sql, bindingId: string) => sql`
  INSERT INTO external_server_file_checks (binding_id, asked_at) SELECT id, now() FROM external_server_bindings WHERE id = ${bindingId}
  ON CONFLICT (binding_id) DO UPDATE SET asked_at = now(), check_after = now()`;
