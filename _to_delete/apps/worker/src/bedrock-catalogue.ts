import type postgres from "postgres";
import { createHash } from "node:crypto";

type Sql = postgres.Sql;
const LINKS_API = "https://net-secondary.web.minecraft-services.net/api/v1.0/download/links";
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const ALLOWED_DOWNLOAD_HOSTS = new Set(["www.minecraft.net", "minecraft.net", "minecraft.azureedge.net"]);
const COOLDOWN_MS = 15 * 60_000;

function officialDownloadUrl(value: unknown): { url: URL; filename: string; version: string } {
  if (typeof value !== "string") throw new Error("Minecraft's official catalogue did not include a Linux Bedrock server download.");
  const url = new URL(value);
  const filename = url.pathname.split("/").at(-1) ?? "";
  const match = /^bedrock-server-(\d+(?:\.\d+){2,3})\.zip$/.exec(filename);
  if (url.protocol !== "https:" || url.hostname !== "www.minecraft.net" || url.pathname !== `/bedrockdedicatedserver/bin-linux/${filename}` || !match) {
    throw new Error("Minecraft's official catalogue returned an unexpected Linux download URL.");
  }
  return { url, filename, version: match[1]! };
}

async function downloadSha256(source: URL, filename: string): Promise<string> {
  let response = await fetch(source, { redirect: "manual", signal: AbortSignal.timeout(10 * 60_000) });
  for (let redirects = 0; response.status >= 300 && response.status < 400 && redirects < 5; redirects++) {
    const location = response.headers.get("location");
    if (!location) break;
    const next = new URL(location, source);
    if (next.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(next.hostname) || !next.pathname.endsWith(`/${filename}`)) {
      throw new Error("Minecraft's Bedrock download redirected to an unexpected host or file.");
    }
    response = await fetch(next, { redirect: "manual", signal: AbortSignal.timeout(10 * 60_000) });
  }
  if (!response.ok || !response.body) throw new Error("The official Bedrock server archive could not be downloaded.");
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_ARCHIVE_BYTES) throw new Error("The official Bedrock archive exceeded the 512 MiB catalogue limit.");

  const hash = createHash("sha256");
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > MAX_ARCHIVE_BYTES) {
      await response.body.cancel().catch(() => {});
      throw new Error("The official Bedrock archive exceeded the 512 MiB catalogue limit.");
    }
    hash.update(chunk);
  }
  if (total === 0) throw new Error("Minecraft returned an empty Bedrock server archive.");
  return hash.digest("hex");
}

/** Keeps a checksum-pinned official Linux Bedrock release ready for server creation. */
export function bedrockCatalogueRefresher(sql: Sql, log: (message: string, extra?: Record<string, unknown>) => void) {
  let busy = false;
  return async function tick(): Promise<Record<string, number>> {
    if (busy) return { skipped: 1, updated: 0 };
    busy = true;
    try {
      const [stateRow] = await sql<{ value: { lastAttemptAt?: number; lastSuccessAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'bedrock_catalogue_state'`;
      const attemptedAt = stateRow?.value.lastAttemptAt;
      const succeededAt = stateRow?.value.lastSuccessAt;
      if (typeof succeededAt === "number" && succeededAt <= Date.now() && Date.now() - succeededAt < 6 * 60 * 60_000) return { skipped: 1, updated: 0 };
      if (typeof attemptedAt === "number" && attemptedAt <= Date.now() && Date.now() - attemptedAt < COOLDOWN_MS) return { skipped: 1, updated: 0 };
      await sql`INSERT INTO platform_settings (key, value) VALUES ('bedrock_catalogue_state', ${sql.json({ lastAttemptAt: Date.now() } as never)})
        ON CONFLICT (key) DO UPDATE SET value = jsonb_set(platform_settings.value, '{lastAttemptAt}', to_jsonb(${Date.now()}::bigint)), updated_at = now()`;

      const linksResponse = await fetch(LINKS_API, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
      if (!linksResponse.ok) throw new Error(`Minecraft's Bedrock release catalogue returned HTTP ${linksResponse.status}.`);
      const body = await linksResponse.json() as { result?: { links?: { downloadType?: string; downloadUrl?: string }[] } };
      const source = officialDownloadUrl(body.result?.links?.find((link) => link.downloadType === "serverBedrockLinux")?.downloadUrl);
      const [catalogue] = await sql<{ value: { versions?: Record<string, { url?: string; sha256?: string }> } }[]>`SELECT value FROM platform_settings WHERE key = 'bedrock'`;
      const known = catalogue?.value.versions?.[source.version];
      let updated = 0;
      if (known?.url !== source.url.href || !/^[0-9a-f]{64}$/i.test(known.sha256 ?? "")) {
        const sha256 = await downloadSha256(source.url, source.filename);
        const newVersion = { versions: { [source.version]: { url: source.url.href, sha256 } } };
        await sql`INSERT INTO platform_settings (key, value) VALUES ('bedrock', ${sql.json(newVersion as never)})
          ON CONFLICT (key) DO UPDATE SET value = platform_settings.value || jsonb_build_object(
            'versions', coalesce(platform_settings.value->'versions', '{}'::jsonb) || EXCLUDED.value->'versions'
          ), updated_at = now()`;
        updated = 1;
      }
      const success = { lastAttemptAt: Date.now(), lastSuccessAt: Date.now(), latestVersion: source.version, lastError: null };
      await sql`UPDATE platform_settings SET value = ${sql.json(success as never)}, updated_at = now() WHERE key = 'bedrock_catalogue_state'`;
      if (updated) log("Official Bedrock Linux release added to the checksum catalogue", { version: source.version });
      return { skipped: 0, updated };
    } catch (error) {
      const message = (error as Error).message.slice(0, 500);
      await sql`INSERT INTO platform_settings (key, value) VALUES ('bedrock_catalogue_state', ${sql.json({ lastAttemptAt: Date.now(), lastError: message } as never)})
        ON CONFLICT (key) DO UPDATE SET value = jsonb_set(platform_settings.value, '{lastError}', to_jsonb(${message}::text)), updated_at = now()`;
      log("Automatic Bedrock catalogue refresh failed; existing versions remain available", { error: message });
      return { skipped: 0, updated: 0, failed: 1 };
    } finally {
      busy = false;
    }
  };
}
