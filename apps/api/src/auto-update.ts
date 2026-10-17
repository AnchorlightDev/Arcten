/**
 * Scheduled auto-update. For services with `auto_update_interval_minutes` set, periodically
 * resolve the head commit of the configured branch and queue a deployment when it's a commit
 * Arcten hasn't deployed (or attempted) before. Covers plain Git URLs, which have no webhook,
 * and GitHub sources as a safety net for missed push deliveries.
 *
 * Runs in every API replica; a service is claimed with a conditional UPDATE so only one replica
 * checks it per interval.
 */
import type { Redis } from "ioredis";
import type { FastifyBaseLogger } from "fastify";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import type { Sql } from "./db.js";
import type { MasterKey } from "./secrets.js";
import { branchHead, getAppConfig } from "./github.js";
import { newId } from "./security.js";

const TICK_MS = 60_000;
const BATCH = 20;
const MAX_GIT_REFS_BYTES = 2 * 1024 * 1024;

type Due = { id: string; organization_id: string; name: string; source_type: "github" | "git"; repo_url: string | null; repo_full_name: string | null; github_installation_id: string | null; branch: string };

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a = NaN, b = NaN, c = NaN] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b! >= 64 && b! <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b! >= 16 && b! <= 31)
      || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113));
  }
  if (family !== 6) return false;
  const value = address.toLowerCase().split("%")[0]!;
  // Block unspecified, loopback, mapped IPv4, unique-local, link-local,
  // multicast, transition/reserved, and documentation ranges.
  const firstTwoHextets = value.split(":").slice(0, 2).map((part) => parseInt(part || "0", 16));
  return value !== "::" && value !== "::1" && !value.startsWith("::ffff:")
    && !/^(fc|fd)/.test(value) && !/^fe[89ab]/.test(value)
    && !value.startsWith("ff") && !value.startsWith("2002:")
    && !value.startsWith("3fff:")
    && !(value.startsWith("2001:") && (firstTwoHextets[1] ?? 0) <= 0x01ff);
}

async function getPublicGitRefs(url: URL, redirectCount = 0): Promise<string> {
  if (redirectCount > 3) throw new Error("Git repository redirected too many times.");
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443") {
    throw new Error("Scheduled updates require a public HTTPS Git repository without embedded credentials or a custom port.");
  }
  url.hash = "";
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await dnsLookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("The Git repository host resolves to a private or reserved network address.");
  }
  const chosen = addresses[0]!;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpsRequest(url, {
      method: "GET",
      headers: {
        accept: "application/x-git-upload-pack-advertisement",
        "user-agent": "git/2.45 (arcten)",
        "git-protocol": "version=1",
      },
      lookup: (_hostname, _options, callback) => callback(null, chosen.address, chosen.family),
      timeout: 15_000,
    }, resolve);
    req.once("timeout", () => req.destroy(new Error("Git repository request timed out.")));
    req.once("error", reject);
    req.end();
  });
  const status = response.statusCode ?? 0;
  if ([301, 302, 303, 307, 308].includes(status)) {
    response.resume();
    const location = response.headers.location;
    if (!location) throw new Error("Git server returned a redirect without a location.");
    const redirected = new URL(location, url);
    if (redirected.protocol !== "https:") throw new Error("Git repository redirects must use HTTPS.");
    return await getPublicGitRefs(redirected, redirectCount + 1);
  }
  if (status < 200 || status >= 300) {
    response.resume();
    throw new Error(`Git server answered ${status} — is the repository public?`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > MAX_GIT_REFS_BYTES) {
      response.destroy();
      throw new Error("Git repository returned an oversized refs response.");
    }
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Resolve refs/heads/<branch> over Git's smart-HTTP protocol (no git binary needed). Public repos only. */
export async function lsRemoteHead(repoUrl: string, branch: string): Promise<string> {
  const url = new URL(repoUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Scheduled updates require a public HTTPS Git repository without embedded credentials.");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/info/refs`;
  url.search = "?service=git-upload-pack";
  const text = await getPublicGitRefs(url);
  const want = `refs/heads/${branch}`;
  for (const line of text.split("\n")) {
    const m = /([0-9a-f]{40}|[0-9a-f]{64}) ([^\0\s]+)/i.exec(line);
    if (m && m[2] === want) return m[1]!;
  }
  throw new Error(`Branch "${branch}" was not found in the repository.`);
}

export function startAutoUpdatePoller(deps: { sql: Sql; mk: MasterKey; redis: Redis | null; log: FastifyBaseLogger }): () => void {
  const { sql, mk, redis, log } = deps;
  let running = false;

  async function check(s: Due) {
    let head: { sha: string; message: string | null; author: string | null };
    if (s.source_type === "github") {
      const cfg = await getAppConfig(sql, mk);
      if (!cfg || !s.github_installation_id || !s.repo_full_name) throw new Error("The GitHub App isn't configured.");
      head = await branchHead(cfg, Number(s.github_installation_id), s.repo_full_name, s.branch);
    } else {
      if (!s.repo_url) throw new Error("No repository URL.");
      head = { sha: await lsRemoteHead(s.repo_url, s.branch), message: null, author: null };
    }
    let inserted = false;
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${s.id}`}))`;
        const [service] = await tx`SELECT id FROM services WHERE id = ${s.id} AND deleted_at IS NULL FOR UPDATE`;
        if (!service) return;
        const [seen] = await tx`SELECT 1 FROM deployments WHERE service_id = ${s.id} AND commit_sha = ${head.sha} LIMIT 1`;
        if (seen) return;
        const id = newId();
        const created = await tx`INSERT INTO deployments (id, service_id, number, trigger, commit_sha, commit_message, commit_author, stage)
          VALUES (${id}, ${s.id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${s.id}), 'schedule',
                  ${head.sha}, ${head.message ? head.message.split("\n")[0]!.slice(0, 300) : null}, ${head.author}, 'Queued')
          RETURNING id`;
        if (!created.length) return;
        await tx`UPDATE deployments SET status = 'superseded', finished_at = now(), stage = 'Superseded by a newer commit'
          WHERE service_id = ${s.id} AND status = 'queued' AND id <> ${id}`;
        await tx`INSERT INTO audit_events (id, organization_id, action, target_type, target_id, outcome, actor_label, metadata)
          VALUES (${newId()}, ${s.organization_id}, 'deployment.schedule', 'service', ${s.id}, 'success', 'auto-update',
                  ${tx.json({ name: s.name, commit: head.sha, branch: s.branch } as never)})`;
        inserted = true;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23514") return false; // failover in progress
      throw error;
    }
    return inserted;
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const due = await sql<Due[]>`
        UPDATE services SET auto_update_checked_at = now()
        WHERE id IN (
          SELECT id FROM services
          WHERE auto_update_interval_minutes IS NOT NULL AND deleted_at IS NULL AND source_type IN ('github', 'git') AND branch IS NOT NULL
            AND (auto_update_checked_at IS NULL OR auto_update_checked_at < now() - make_interval(mins => auto_update_interval_minutes))
          ORDER BY auto_update_checked_at NULLS FIRST LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
        RETURNING id, organization_id, name, source_type, repo_url, repo_full_name, github_installation_id, branch`;
      let queued = 0;
      for (const s of due) {
        try {
          if (await check(s)) queued++;
          await sql`UPDATE services SET auto_update_last_error = NULL WHERE id = ${s.id} AND auto_update_last_error IS NOT NULL`;
        } catch (err) {
          const msg = (err as Error).message.slice(0, 500);
          log.warn({ service: s.id, err: msg }, "auto-update check failed");
          await sql`UPDATE services SET auto_update_last_error = ${msg} WHERE id = ${s.id}`.catch(() => {});
        }
      }
      if (queued) await redis?.publish("arcten:deployments", "schedule").catch(() => {});
    } catch (err) {
      log.error({ err }, "auto-update tick failed");
    } finally {
      running = false;
    }
  }

  void tick();
  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
