/**
 * Makes one uptime request. People choose the address, so it may only ever reach the public internet:
 * names are looked up here, every address a name has must be public, and the connection goes to exactly
 * those addresses. A name that changes its answer in between, or a redirect, can't get around that.
 */
import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const MAX_REDIRECTS = 5;
const REDIRECTS = [301, 302, 303, 307, 308];

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(net, bits);
// Within the public IPv6 range: special uses, documentation, and 6to4, which can hold a private IPv4 address.
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) blocked.addSubnet(net, bits, "ipv6");
const publicIpv6 = new BlockList();
publicIpv6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return !blocked.check(ip);
  return version === 6 && publicIpv6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
}

export interface UptimeTarget { url: string; method: string; timeoutSeconds: number; expectedStatus: number; headers: Record<string, string> }
export interface UptimeResult { status: "up" | "down"; latencyMs: number | null; statusCode: number | null; error: string | null }
/** Replaced in tests, which have only this computer to talk to. */
export interface UptimeNetwork { allowed: (ip: string) => boolean; resolve: (host: string, signal: AbortSignal) => Promise<string[]> }

/** A problem to show to the person as it is. */
class CheckError extends Error {}

/** Asks DNS directly. The system's own lookup can't be cancelled, and slow names would hold up the rest of the worker. */
async function resolve(host: string, signal: AbortSignal): Promise<string[]> {
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export const internet: UptimeNetwork = { allowed: isPublicAddress, resolve };

interface Answer { statusCode: number; location: string | undefined }

async function request(url: URL, method: string, headers: Record<string, string>, network: UptimeNetwork, signal: AbortSignal): Promise<Answer> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CheckError("Only http and https addresses can be checked.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : await network.resolve(host, signal);
  signal.throwIfAborted();
  if (!addresses.length) throw new CheckError(`No address was found for ${host}.`);
  if (!addresses.every(network.allowed)) throw new CheckError(`${host} is on a private network. Monitors can only check public addresses.`);
  const found = addresses.map((address) => ({ address, family: isIP(address) }));
  const lookup: LookupFunction = (_host, options, done) =>
    options.all ? done(null, found) : done(null, found[0]!.address, found[0]!.family);
  // Node gives each address a quarter of a second by default, too little for a far away server. Its types don't know the option here.
  const options: http.RequestOptions & { autoSelectFamilyAttemptTimeout: number } = {
    method, lookup, signal, agent: false, autoSelectFamilyAttemptTimeout: 3_000,
    headers: { "user-agent": "Arcten-Uptime/1", accept: "*/*", ...headers },
  };
  return new Promise((answer, fail) => {
    const req = (url.protocol === "https:" ? https : http).request(url, options, (res) => {
      answer({ statusCode: res.statusCode!, location: res.headers.location });
      // Only the status matters, and the page can be any size.
      res.on("error", () => {});
      res.destroy();
    });
    req.on("error", fail);
    req.end();
  });
}

function explain(err: unknown): string {
  if (err instanceof CheckError) return err.message;
  // Several addresses tried: each has its own reason.
  const first = err instanceof AggregateError && err.errors.length ? err.errors[0] : err;
  const { code = "", message = "" } = first as { code?: string; message?: string };
  if (code === "ECONNREFUSED") return "The connection was refused.";
  if (code === "ECONNRESET") return "The connection was closed before an answer came.";
  if (["ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"].includes(code)) return "The server couldn't be reached.";
  if (code === "CERT_HAS_EXPIRED") return "The security certificate has expired.";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code)) return "The security certificate isn't valid for this address.";
  return (message || code || "The request failed.").slice(0, 300);
}

/** Never throws: whatever goes wrong is the result. */
export async function checkUptime(target: UptimeTarget, network: UptimeNetwork = internet): Promise<UptimeResult> {
  const started = performance.now();
  const signal = AbortSignal.timeout(target.timeoutSeconds * 1000);
  // Someone who expects a redirect wants to see it, not where it leads.
  const follow = !REDIRECTS.includes(target.expectedStatus);
  try {
    let url = new URL(target.url), method = target.method, headers = target.headers;
    for (let redirects = 0; ; redirects++) {
      const { statusCode, location } = await request(url, method, headers, network, signal);
      if (follow && location && REDIRECTS.includes(statusCode)) {
        if (redirects === MAX_REDIRECTS) throw new CheckError("The address redirects too many times.");
        if (!URL.canParse(location, url)) throw new CheckError("The address redirects to something that isn't an address.");
        const next = new URL(location, url);
        // The headers can hold a key that is meant for this site only.
        if (next.origin !== url.origin) headers = {};
        if (method === "POST" && statusCode < 307) method = "GET";
        url = next;
        continue;
      }
      const up = statusCode === target.expectedStatus;
      return {
        status: up ? "up" : "down", latencyMs: Math.round(performance.now() - started), statusCode,
        error: up ? null : `It answered with status ${statusCode} instead of ${target.expectedStatus}.`,
      };
    }
  } catch (err) {
    const error = signal.aborted ? `No answer within ${target.timeoutSeconds} ${target.timeoutSeconds === 1 ? "second" : "seconds"}.` : explain(err);
    return { status: "down", latencyMs: null, statusCode: null, error };
  }
}
