import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import type { State } from "./state.js";

const execFile = promisify(execFileCallback);

const POLICY_FILE = "minecraft-spectrum-firewall.json";
const CHAIN_PREFIX = "ARCTENCF";
const HOOK_COMMENT = "arcten-spectrum-firewall";
const MAX_AGE_MS = 24 * 60 * 60_000;

type PortPolicy = { port: number; protocol?: "tcp" | "udp"; ranges: string[]; fetchedAtUnixMs: number };
type Policies = Record<string, PortPolicy>;

function validPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function validIpv4Cidr(value: string): boolean {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d|[12]\d|3[0-2])$/.exec(value);
  if (!match) return false;
  return match[1]!.split(".").every((part) => Number(part) >= 0 && Number(part) <= 255);
}

export class HostFirewall {
  private work = Promise.resolve();

  constructor(private state: State) {}

  async setMinecraftCloudflarePolicy(input: { serverId: string; port: number; protocol?: "tcp" | "udp"; enabled: boolean; ranges?: string[]; fetchedAtUnixMs?: number }) {
    if (!/^[0-9a-f-]{36}$/i.test(input.serverId) || !validPort(input.port)) throw new Error("The Minecraft firewall server or port is invalid.");
    const raw = this.state.read(POLICY_FILE);
    const policies = raw ? JSON.parse(raw) as Policies : {};
    const key = input.serverId;
    if (!input.enabled) {
      // A delayed cleanup for an old port must not erase a newer policy for
      // the same server after it was moved and protected again.
      if (policies[key]?.port === input.port) delete policies[key];
    } else {
      const ranges = [...new Set(input.ranges ?? [])];
      if (!ranges.length || ranges.length > 64 || ranges.some((range) => !validIpv4Cidr(range))) {
        throw new Error("The Cloudflare IPv4 range list is missing or invalid.");
      }
      if (!Number.isSafeInteger(input.fetchedAtUnixMs) || input.fetchedAtUnixMs! <= 0 || input.fetchedAtUnixMs! > Date.now()) {
        throw new Error("The Cloudflare IPv4 range timestamp is invalid.");
      }
      policies[key] = { port: input.port, protocol: input.protocol ?? "tcp", ranges, fetchedAtUnixMs: input.fetchedAtUnixMs! };
    }
    if (Object.keys(policies).length) this.state.write(POLICY_FILE, JSON.stringify(policies));
    else this.state.remove(POLICY_FILE);
    await this.refresh();
    return { serverId: input.serverId, port: input.port, enabled: input.enabled, stale: input.enabled && Date.now() - policies[key]!.fetchedAtUnixMs >= MAX_AGE_MS };
  }

  async refresh() {
    const next = this.work.then(() => this.reconcile());
    this.work = next.catch(() => {});
    await next;
  }

  private async reconcile() {
    const raw = this.state.read(POLICY_FILE);
    const policies = raw ? JSON.parse(raw) as Policies : {};
    const active = Object.entries(policies).flatMap(([rawPort, policy]) => {
      const serverId = rawPort;
      const port = Number(policy.port);
      const protocol = policy.protocol ?? "tcp";
      if (!/^[0-9a-f-]{36}$/i.test(serverId) || !validPort(port) || !["tcp", "udp"].includes(protocol) || !Array.isArray(policy.ranges) || !Number.isSafeInteger(policy.fetchedAtUnixMs)) return [];
      const fresh = Date.now() >= policy.fetchedAtUnixMs && Date.now() - policy.fetchedAtUnixMs < MAX_AGE_MS;
      const ranges = fresh ? [...new Set(policy.ranges.filter(validIpv4Cidr))] : [];
      return [{ serverId, port, protocol, ranges }];
    }).sort((a, b) => a.port - b.port);

    const rules = active.map(({ serverId, port, protocol, ranges }) => ({ serverId, port, protocol, ranges }));
    const signature = createHash("sha256").update(JSON.stringify(rules)).digest("hex").slice(0, 12).toUpperCase();
    const chain = `${CHAIN_PREFIX}${signature}`;
    let listing: string;
    try {
      listing = await this.exec("iptables", ["-S", "DOCKER-USER"]);
    } catch (error) {
      const msg = (error as Error).message;
      // Nothing to enforce: an agent without firewall rights (or iptables) has nothing to do here.
      if (!active.length) return;
      if (/permission denied|must be root|operation not permitted/i.test(msg)) {
        throw new Error("The agent isn't allowed to change the firewall (iptables needs root or CAP_NET_ADMIN), so Cloudflare Spectrum restrictions can't be applied on this node. Re-run the agent installer to grant it, or turn Spectrum filtering off for these servers.");
      }
      throw error;
    }
    if (!listing.includes("-N DOCKER-USER") && !listing.includes("-A DOCKER-USER")) {
      if (!active.length) return;
      throw new Error("Docker's DOCKER-USER firewall chain is unavailable; start Docker before restricting Minecraft ports.");
    }
    const previousChains = [...listing.matchAll(/^-A DOCKER-USER .*?-m comment --comment arcten-spectrum-firewall -j (ARCTENCF[A-F0-9]{12})$/gm)].map((match) => match[1]!);

    if (active.length) {
      if (!previousChains.includes(chain)) {
        const chains = await this.exec("iptables", ["-S"]);
        if (!chains.split(/\r?\n/).some((line) => line.trim() === `-N ${chain}`)) await this.exec("iptables", ["-N", chain]);
        else await this.exec("iptables", ["-F", chain]);
        for (const { port, protocol, ranges } of active) {
          for (const range of ranges) await this.exec("iptables", ["-A", chain, "-p", protocol, "-s", range, "-m", "conntrack", "--ctorigdstport", String(port), "-j", "ACCEPT"]);
          // An expired range snapshot deliberately leaves no allow rules: this
          // catch-all for the protected original port then fails closed.
          await this.exec("iptables", ["-A", chain, "-p", protocol, "-m", "conntrack", "--ctorigdstport", String(port), "-j", "DROP"]);
        }
        await this.exec("iptables", ["-A", chain, "-j", "RETURN"]);
      }
      if (previousChains.length) {
        const rules = listing.split(/\r?\n/).filter((line) => line.startsWith("-A DOCKER-USER "));
        const hookIndex = rules.findIndex((line) => line.includes(`--comment ${HOOK_COMMENT}`)) + 1;
        if (hookIndex < 1) throw new Error("The existing Minecraft firewall hook could not be located safely.");
        await this.exec("iptables", ["-R", "DOCKER-USER", String(hookIndex), "-m", "comment", "--comment", HOOK_COMMENT, "-j", chain]);
      } else {
        await this.exec("iptables", ["-I", "DOCKER-USER", "1", "-m", "comment", "--comment", HOOK_COMMENT, "-j", chain]);
      }
    } else {
      for (const line of listing.split(/\r?\n/)) {
        if (!line.includes(`--comment ${HOOK_COMMENT}`)) continue;
        const match = /^-A DOCKER-USER (.+)$/.exec(line.trim());
        if (match) await this.exec("iptables", ["-D", "DOCKER-USER", ...match[1]!.split(/\s+/)]);
      }
    }

    const after = await this.exec("iptables", ["-S"]);
    const referenced = new Set([...after.matchAll(/^-A DOCKER-USER .*?-m comment --comment arcten-spectrum-firewall -j (ARCTENCF[A-F0-9]{12})$/gm)].map((match) => match[1]!));
    const managed = [...after.matchAll(new RegExp(`^-N (${CHAIN_PREFIX}[A-F0-9]{12})$`, "gm"))].map((match) => match[1]!);
    for (const old of managed) if (!referenced.has(old)) {
      await this.exec("iptables", ["-F", old]).catch(() => {});
      await this.exec("iptables", ["-X", old]).catch(() => {});
    }
  }

  private async exec(command: string, args: string[]): Promise<string> {
    const result = await execFile(command, args, { timeout: 5_000, windowsHide: true });
    return result.stdout;
  }
}
