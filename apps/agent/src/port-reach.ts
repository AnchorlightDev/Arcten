/**
 * Checks whether a TCP port on this node can be reached from the internet.
 *
 * A check from the node itself (or the control-plane host) passes even when a cloud firewall or
 * home router blocks the port, so an outside service has to connect back. When nothing is
 * listening yet, the agent opens a temporary listener on the port for the duration of the check.
 * The probe service (ifconfig.co by default) connects to the address the request came from, so it
 * tests this node's outbound public IP.
 *
 * Caveat: a host firewall such as ufw can block the temporary listener even though Docker-published
 * ports bypass it; the result for an in-use (published) port is always accurate.
 */
import net from "node:net";

export interface ReachResult { port: number; reachable: boolean | null; ip: string | null; error: string | null }

export const DEFAULT_PROBE_URL = "https://ifconfig.co/port/{port}";

function listen(port: number): Promise<net.Server | null> {
  return new Promise((resolve) => {
    const s = net.createServer((c) => c.end());
    s.once("error", () => resolve(null)); // in use (e.g. a published container): probe it as is
    s.listen({ port, host: "0.0.0.0", exclusive: true }, () => resolve(s));
  });
}

/** Parses a probe response: ifconfig.co's {"ip","port","reachable"}, or a plain true/false body. */
export function parseProbe(body: string): { reachable: boolean; ip: string | null } | null {
  try {
    const j = JSON.parse(body) as { reachable?: unknown; ip?: unknown };
    if (typeof j.reachable === "boolean") return { reachable: j.reachable, ip: typeof j.ip === "string" ? j.ip : null };
  } catch { /* not JSON */ }
  const t = body.trim().toLowerCase();
  if (t === "true" || t === "false") return { reachable: t === "true", ip: null };
  return null;
}

export async function probePort(port: number, probeUrl = DEFAULT_PROBE_URL, fetchImpl: typeof fetch = fetch): Promise<ReachResult> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { port, reachable: null, ip: null, error: "Invalid port." };
  const url = probeUrl.replace("{port}", String(port));
  if (!/^https:\/\//.test(url)) return { port, reachable: null, ip: null, error: "The probe URL must use https://." };
  const server = await listen(port);
  try {
    const res = await fetchImpl(url, { headers: { accept: "application/json", "user-agent": "Arcten-agent port check" }, signal: AbortSignal.timeout(20_000) });
    const body = await res.text();
    if (!res.ok) return { port, reachable: null, ip: null, error: `Probe service returned HTTP ${res.status}.` };
    const parsed = parseProbe(body);
    if (!parsed) return { port, reachable: null, ip: null, error: "Probe service gave an unexpected answer." };
    return { port, ...parsed, error: null };
  } catch (e) {
    return { port, reachable: null, ip: null, error: `Probe service unreachable: ${(e as Error).message}` };
  } finally {
    if (server) await new Promise<void>((r) => server.close(() => r()));
  }
}

/**
 * Probes ports one at a time (probe services rate-limit). `stopAfter` ends the run once that many
 * reachable ports were found (`stopAtFirst` is `stopAfter: 1`).
 */
export async function probePorts(ports: number[], o: { probeUrl?: string; stopAtFirst?: boolean; stopAfter?: number; gapMs?: number } = {}, fetchImpl: typeof fetch = fetch): Promise<ReachResult[]> {
  const out: ReachResult[] = [];
  const stopAfter = o.stopAtFirst ? 1 : o.stopAfter && o.stopAfter > 0 ? o.stopAfter : Infinity;
  let hits = 0;
  for (const [i, p] of ports.slice(0, 10).entries()) {
    if (i) await new Promise((r) => setTimeout(r, o.gapMs ?? 1200));
    const r = await probePort(p, o.probeUrl, fetchImpl);
    out.push(r);
    if (r.reachable && ++hits >= stopAfter) break;
    if (r.reachable === null && r.error?.startsWith("Probe service")) break; // service down: don't hammer it
  }
  return out;
}
