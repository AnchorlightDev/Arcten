/**
 * Finds the port a web app actually listens on, for services with automatic port detection.
 *
 * Arcten passes PORT to every web container, but plenty of apps ignore it and listen on a fixed
 * port. With detection on, the agent starts the revision, then looks for a listening TCP port on
 * the container's private bridge address: first the PORT it was given, then the image's EXPOSEd
 * ports and common defaults, and finally every port. Nothing is published on the host, so this
 * can't clash with anything else on the node.
 */
import net from "node:net";

/** Ports apps commonly default to, checked before a full scan. */
export const COMMON_PORTS = [3000, 8080, 80, 8000, 5000, 4000, 8081, 3001, 5173, 4173, 4321, 8888, 9000, 1337, 8443, 443];

/** True if something accepts a TCP connection on host:port. */
export function tcpOpen(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    const done = (ok: boolean) => { s.removeAllListeners(); s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** The listening ports among `ports`, checked `concurrency` at a time. */
export async function openPorts(host: string, ports: number[], concurrency = 500, timeoutMs = 400): Promise<number[]> {
  const found: number[] = [];
  for (let i = 0; i < ports.length; i += concurrency) {
    const batch = ports.slice(i, i + concurrency);
    const results = await Promise.all(batch.map((p) => tcpOpen(host, p, timeoutMs)));
    results.forEach((ok, j) => { if (ok) found.push(batch[j]!); });
  }
  return found.sort((a, b) => a - b);
}

/** Parses `docker image inspect --format '{{json .Config.ExposedPorts}}'` output into TCP ports. */
export function parseExposedPorts(json: string): number[] {
  try {
    const v = JSON.parse(json.trim() || "null") as Record<string, unknown> | null;
    if (!v || typeof v !== "object") return [];
    return Object.keys(v)
      .map((k) => /^(\d{1,5})(?:\/tcp)?$/.exec(k)?.[1])
      .filter((x): x is string => !!x)
      .map(Number)
      .filter((p) => p >= 1 && p <= 65535)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/**
 * Picks the app's port from the listening ones: the given PORT if it's listening, else the first
 * one that answers the health check, else the first EXPOSEd one, else the lowest.
 */
export async function choosePort(listening: number[], o: { preferred: number; exposed: number[]; answersHealth: (port: number) => Promise<boolean> }): Promise<number | null> {
  if (!listening.length) return null;
  if (listening.includes(o.preferred)) return o.preferred;
  for (const port of listening.slice(0, 10)) if (await o.answersHealth(port)) return port;
  return o.exposed.find((p) => listening.includes(p)) ?? listening[0]!;
}
