/** Optional host WireGuard interface managed through a tightly shaped operation. */
import { execFile as execFileCallback, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { State } from "./state.js";

const execFile = promisify(execFileCallback);
const PRIVATE_KEY_FILE = "wireguard-private.key";
const INTERFACE = "arcten0";
const KEY = /^[A-Za-z0-9+/]{43}=$/;
const IPV4_CIDR = /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const RULE_MARKER = "arcten-wireguard-workload";
const ROUTED_NETWORK = /^(?:bridge|arcten-edge|ls-net-[a-z0-9-]{4,60})$/;

export interface WireGuardPeer {
  publicKey: string;
  allowedIp: string;
  endpoint?: string;
  keepaliveSeconds?: number;
}

export interface WireGuardConfig {
  address: string;
  listenPort: number;
  peers: WireGuardPeer[];
}

/**
 * The private key is generated and retained on the node. The control plane only
 * receives its public half. Applying a tunnel requires an explicit installer
 * opt-in that grants CAP_NET_ADMIN to the agent service.
 */
export class WireGuard {
  private readonly enabled = process.env.ARCTEN_AGENT_WIREGUARD === "1";
  private readonly workloadRoutingEnabled = process.env.ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING === "1";
  private lastRoutingRefresh = 0;
  private lastHandshakeTelemetryAt = 0;
  private cachedHandshakeTelemetry?: { available: boolean; peerCount: number; peersHandshakenRecently: number; latestHandshakeUnixTime: number };

  constructor(private readonly state: State) {
    // A crash between writing the transient wg setconf file and its cleanup
    // must not leave a plaintext copy of the node's private key behind.
    state.remove("wireguard-setconf.conf");
    state.remove("wireguard-setconf.conf.tmp");
  }

  async facts(): Promise<{ wireguardEnabled: boolean; wireguardAvailable: boolean; wireguardConfigured: boolean; wireguardPublicKey: string; wireguardRoutingEnabled: boolean; wireguardRoutingConfigured: boolean; wireguardPeerCount: number; wireguardPeersHandshakenRecently: number; wireguardLatestHandshakeUnixSeconds: number; wireguardHandshakeTelemetryAvailable: boolean }> {
    if (!this.enabled) return { wireguardEnabled: false, wireguardAvailable: false, wireguardConfigured: false, wireguardPublicKey: "", wireguardRoutingEnabled: false, wireguardRoutingConfigured: false, wireguardPeerCount: 0, wireguardPeersHandshakenRecently: 0, wireguardLatestHandshakeUnixSeconds: 0, wireguardHandshakeTelemetryAvailable: false };
    try {
      await execFile("wg", ["--version"], { timeout: 3_000, windowsHide: true });
      await execFile("ip", ["-Version"], { timeout: 3_000, windowsHide: true });
      const status = readFileSync("/proc/self/status", "utf8");
      const effectiveCaps = /^CapEff:\s+([a-f\d]+)$/im.exec(status)?.[1];
      if (!effectiveCaps || (BigInt(`0x${effectiveCaps}`) & (1n << 12n)) === 0n) throw new Error("CAP_NET_ADMIN isn't effective for this process.");
      const privateKey = this.getOrCreatePrivateKey();
      const publicKey = execFileSync("wg", ["pubkey"], { input: privateKey, encoding: "utf8", timeout: 3_000, windowsHide: true }).trim();
      if (!KEY.test(publicKey)) throw new Error("WireGuard returned an invalid public key.");
      let configured = false;
      let peerCount = 0;
      let recentlyHandshakenPeers = 0;
      let latestHandshakeUnixSeconds = 0;
      let handshakeTelemetryAvailable = false;
      const savedConfig = this.state.read("wireguard-config.json");
      if (savedConfig) {
        const config = validateConfig(JSON.parse(savedConfig));
        peerCount = config.peers.length;
        try {
          await execFile("wg", ["show", INTERFACE], { timeout: 3_000, windowsHide: true });
          const link = await execFile("ip", ["-o", "link", "show", "dev", INTERFACE], { timeout: 3_000, windowsHide: true });
          const addresses = await execFile("ip", ["-4", "-o", "address", "show", "dev", INTERFACE], { timeout: 3_000, windowsHide: true });
          configured = /<[^>]*\bUP\b[^>]*>/.test(link.stdout) && addresses.stdout.split(/\s+/).includes(config.address);
        } catch { /* tools exist, but no live Arcten interface is configured */ }
        if (configured && config.peers.length) {
          try {
            const result = await execFile("wg", ["show", INTERFACE, "latest-handshakes"], { timeout: 3_000, windowsHide: true });
            handshakeTelemetryAvailable = true;
            const expected = new Set(config.peers.map((peer) => peer.publicKey));
            const now = Math.floor(Date.now() / 1000);
            for (const line of result.stdout.split(/\r?\n/)) {
              const [key, rawTimestamp] = line.trim().split(/\s+/);
              const timestamp = Number(rawTimestamp);
              if (!key || !expected.has(key) || !Number.isSafeInteger(timestamp) || timestamp <= 0) continue;
              latestHandshakeUnixSeconds = Math.max(latestHandshakeUnixSeconds, timestamp);
              if (timestamp <= now && now - timestamp <= 180) recentlyHandshakenPeers++;
            }
          } catch { /* retain configured state; handshake telemetry can be temporarily unavailable */ }
        }
      }
      const routingConfigured = configured && this.workloadRoutingEnabled && this.rulesConfigured();
      return { wireguardEnabled: true, wireguardAvailable: true, wireguardConfigured: configured, wireguardPublicKey: publicKey, wireguardRoutingEnabled: this.workloadRoutingEnabled, wireguardRoutingConfigured: routingConfigured, wireguardPeerCount: peerCount, wireguardPeersHandshakenRecently: recentlyHandshakenPeers, wireguardLatestHandshakeUnixSeconds: latestHandshakeUnixSeconds, wireguardHandshakeTelemetryAvailable: handshakeTelemetryAvailable };
    } catch (error) {
      return { wireguardEnabled: true, wireguardAvailable: false, wireguardConfigured: false, wireguardPublicKey: "", wireguardRoutingEnabled: this.workloadRoutingEnabled, wireguardRoutingConfigured: false, wireguardPeerCount: 0, wireguardPeersHandshakenRecently: 0, wireguardLatestHandshakeUnixSeconds: 0, wireguardHandshakeTelemetryAvailable: false };
    }
  }

  /** Current aggregate peer health for heartbeats; no keys or addresses leave the node. */
  async handshakeTelemetry(): Promise<{ available: boolean; peerCount: number; peersHandshakenRecently: number; latestHandshakeUnixTime: number }> {
    if (!this.enabled) return { available: false, peerCount: 0, peersHandshakenRecently: 0, latestHandshakeUnixTime: 0 };
    if (this.cachedHandshakeTelemetry && Date.now() - this.lastHandshakeTelemetryAt < 30_000) return this.cachedHandshakeTelemetry;
    const savedConfig = this.state.read("wireguard-config.json");
    if (!savedConfig) return this.rememberHandshakeTelemetry({ available: false, peerCount: 0, peersHandshakenRecently: 0, latestHandshakeUnixTime: 0 });
    try {
      const config = validateConfig(JSON.parse(savedConfig));
      const result = await execFile("wg", ["show", INTERFACE, "latest-handshakes"], { timeout: 3_000, windowsHide: true });
      const expected = new Set(config.peers.map((peer) => peer.publicKey));
      const now = Math.floor(Date.now() / 1000);
      let peersHandshakenRecently = 0;
      let latestHandshakeUnixTime = 0;
      for (const line of result.stdout.split(/\r?\n/)) {
        const [key, rawTimestamp] = line.trim().split(/\s+/);
        const timestamp = Number(rawTimestamp);
        if (!key || !expected.has(key) || !Number.isSafeInteger(timestamp) || timestamp <= 0) continue;
        latestHandshakeUnixTime = Math.max(latestHandshakeUnixTime, timestamp);
        if (timestamp <= now && now - timestamp <= 180) peersHandshakenRecently++;
      }
      return this.rememberHandshakeTelemetry({ available: true, peerCount: config.peers.length, peersHandshakenRecently, latestHandshakeUnixTime });
    } catch {
      return this.rememberHandshakeTelemetry({ available: false, peerCount: 0, peersHandshakenRecently: 0, latestHandshakeUnixTime: 0 });
    }
  }

  private rememberHandshakeTelemetry(value: { available: boolean; peerCount: number; peersHandshakenRecently: number; latestHandshakeUnixTime: number }) {
    this.cachedHandshakeTelemetry = value;
    this.lastHandshakeTelemetryAt = Date.now();
    return value;
  }

  async apply(value: unknown): Promise<{ interface: string; peers: number }> {
    if (!this.enabled) throw new Error("WireGuard is disabled. Reinstall the agent with ARCTEN_AGENT_WIREGUARD=1 to enable it.");
    const config = validateConfig(value);
    const probe = await this.facts();
    if (!probe.wireguardAvailable) throw new Error("WireGuard prerequisites are unavailable. Install wireguard-tools, enable the CAP_NET_ADMIN service capability, and restart the agent.");

    const previousRaw = this.state.read("wireguard-config.json");
    const previous = previousRaw ? validateConfig(JSON.parse(previousRaw)) : null;
    try {
      await this.applyNetwork(config, previous);
      await this.reconcileWorkloadRouting(config);
      this.state.write("wireguard-config.json", JSON.stringify(config));
      this.lastHandshakeTelemetryAt = 0;
    } catch (error) {
      await this.removeManagedFirewallRules().catch(() => {});
      if (previous) {
        try { await this.applyNetwork(previous, config); await this.reconcileWorkloadRouting(previous); }
        catch (rollbackError) { throw new Error(`WireGuard update failed (${(error as Error).message}); restoring the previous peer set also failed (${(rollbackError as Error).message}).`); }
      }
      throw error;
    }
    return { interface: INTERFACE, peers: config.peers.length };
  }

  /** Recreate the host interface after a machine reboot from its protected saved config. */
  async restoreStoredConfiguration(): Promise<boolean> {
    if (!this.enabled) return false;
    const raw = this.state.read("wireguard-config.json");
    if (!raw) return false;
    const config = validateConfig(JSON.parse(raw));
    const probe = await this.facts();
    if (!probe.wireguardAvailable) throw new Error("WireGuard prerequisites are unavailable while restoring the saved tunnel.");
    let previous: WireGuardConfig | null = null;
    try {
      await execFile("wg", ["show", INTERFACE], { timeout: 3_000, windowsHide: true });
      previous = config;
    } catch {
      // A reboot removes the transient interface. Do not treat matching routes as ours during restoration.
      try {
        await execFile("ip", ["link", "show", "dev", INTERFACE], { timeout: 3_000, windowsHide: true });
        throw new Error(`Refusing to restore WireGuard: ${INTERFACE} exists but isn't a WireGuard interface.`);
      } catch (error) {
        if (String((error as { code?: string | number }).code) !== "1") throw error;
      }
    }
    await this.applyNetwork(config, previous);
    await this.reconcileWorkloadRouting(config);
    return true;
  }

  /** Periodically discovers newly created Arcten bridges and removes stale peer rules. */
  async refreshWorkloadRouting(): Promise<void> {
    if (!this.enabled || !this.workloadRoutingEnabled || Date.now() - this.lastRoutingRefresh < 60_000) return;
    this.lastRoutingRefresh = Date.now();
    const raw = this.state.read("wireguard-config.json");
    if (!raw) return;
    await this.reconcileWorkloadRouting(validateConfig(JSON.parse(raw)));
  }

  private async applyNetwork(config: WireGuardConfig, previous: WireGuardConfig | null) {
    const privateKey = this.getOrCreatePrivateKey();
    await this.assertRoutesAvailable(config);
    let exists = false;
    try {
      await execFile("ip", ["link", "show", "dev", INTERFACE], { timeout: 3_000, windowsHide: true });
      exists = true;
    } catch { /* the interface isn't created yet */ }
    if (exists) {
      try {
        await execFile("wg", ["show", INTERFACE], { timeout: 3_000, windowsHide: true });
      } catch {
        throw new Error(`Refusing to modify ${INTERFACE}: an existing non-WireGuard interface uses that name.`);
      }
      if (!previous) throw new Error(`Refusing to replace ${INTERFACE}: it is a WireGuard interface, but Arcten has no saved configuration proving ownership.`);
    } else {
      await execFile("ip", ["link", "add", "dev", INTERFACE, "type", "wireguard"], { timeout: 5_000, windowsHide: true });
    }
    const createdInterface = !exists;

    const conf = [
      "[Interface]",
      `PrivateKey = ${privateKey}`,
      `ListenPort = ${config.listenPort}`,
      ...config.peers.flatMap((peer) => [
        "",
        "[Peer]",
        `PublicKey = ${peer.publicKey}`,
        `AllowedIPs = ${peer.allowedIp}`,
        ...(peer.endpoint ? [`Endpoint = ${peer.endpoint}`] : []),
        ...(peer.keepaliveSeconds ? [`PersistentKeepalive = ${peer.keepaliveSeconds}`] : []),
      ]),
      "",
    ].join("\n");
    const confPath = `${this.state.dir}/wireguard-setconf.conf`;
    try {
      this.state.write("wireguard-setconf.conf", conf);
      await execFile("wg", ["setconf", INTERFACE, confPath], { timeout: 8_000, windowsHide: true });
      await execFile("ip", ["address", "replace", config.address, "dev", INTERFACE], { timeout: 5_000, windowsHide: true });
      for (const peer of config.peers) await execFile("ip", ["route", "replace", peer.allowedIp, "dev", INTERFACE], { timeout: 5_000, windowsHide: true });
      const currentRoutes = new Set(config.peers.map((peer) => peer.allowedIp));
      for (const peer of previous?.peers ?? []) {
        if (!currentRoutes.has(peer.allowedIp)) await execFile("ip", ["route", "del", peer.allowedIp, "dev", INTERFACE], { timeout: 5_000, windowsHide: true }).catch(() => {});
      }
      if (previous && previous.address !== config.address) await execFile("ip", ["address", "del", previous.address, "dev", INTERFACE], { timeout: 5_000, windowsHide: true }).catch(() => {});
      await execFile("ip", ["link", "set", "mtu", "1380", "dev", INTERFACE], { timeout: 5_000, windowsHide: true });
      await execFile("ip", ["link", "set", "up", "dev", INTERFACE], { timeout: 5_000, windowsHide: true });
      if (!this.workloadRoutingEnabled) await this.removeManagedFirewallRules();
    } catch (error) {
      if (createdInterface) {
        try { await execFile("ip", ["link", "delete", "dev", INTERFACE], { timeout: 5_000, windowsHide: true }); }
        catch (cleanupError) { throw new Error(`WireGuard setup failed (${(error as Error).message}); cleanup of the partially created interface also failed (${(cleanupError as Error).message}).`); }
      }
      throw error;
    } finally {
      this.state.remove("wireguard-setconf.conf");
    }
  }

  private async reconcileWorkloadRouting(config: WireGuardConfig) {
    if (!this.workloadRoutingEnabled) return;
    if (!this.enabled) throw new Error("Workload routing requires ARCTEN_AGENT_WIREGUARD=1.");
    if (!config.peers.length) { await this.removeManagedFirewallRules(); return; }
    await execFile("iptables", ["--version"], { timeout: 3_000, windowsHide: true });
    const networksRaw = await execFile("docker", ["network", "ls", "--format", "{{.Name}}"], { timeout: 10_000, windowsHide: true });
    const networks = networksRaw.stdout.split(/\r?\n/).map((name) => name.trim()).filter((name) => ROUTED_NETWORK.test(name));
    const bridges: { name: string; subnet: string }[] = [];
    for (const name of networks) {
      const inspected = await execFile("docker", ["network", "inspect", name], { timeout: 10_000, windowsHide: true });
      const data = JSON.parse(inspected.stdout) as { Id?: string; IPAM?: { Config?: { Subnet?: string }[] } }[];
      const network = data[0];
      const subnet = network?.IPAM?.Config?.map((entry) => entry.Subnet).find((value) => typeof value === "string" && IPV4_CIDR.test(value));
      const id = network?.Id;
      if (!subnet || !id || !/^[a-f0-9]{64}$/i.test(id)) continue;
      const bridge = name === "bridge" ? "docker0" : `br-${id.slice(0, 12)}`;
      if (/^(?:docker0|br-[a-f0-9]{12})$/.test(bridge)) bridges.push({ name: bridge, subnet });
    }
    if (!bridges.length) throw new Error("No Arcten-managed Docker bridges are available for WireGuard workload routing.");
    await execFile("sysctl", ["-w", "net.ipv4.ip_forward=1"], { timeout: 5_000, windowsHide: true });
    const userChain = await execFile("iptables", ["-S", "DOCKER-USER"], { timeout: 5_000, windowsHide: true });
    if (!userChain.stdout.includes("-N DOCKER-USER") && !userChain.stdout.includes("-A DOCKER-USER")) {
      throw new Error("Docker's DOCKER-USER firewall chain is unavailable; start Docker before enabling workload routing.");
    }

    const desired = new Map<string, { table: "filter" | "nat"; chain: string; args: string[] }>();
    for (const bridge of bridges) for (const peer of config.peers) {
      const peerIp = peer.allowedIp;
      const outbound = ["-i", bridge.name, "-o", INTERFACE, "-s", bridge.subnet, "-d", peerIp, "-m", "comment", "--comment", RULE_MARKER, "-j", "ACCEPT"];
      const inbound = ["-i", INTERFACE, "-o", bridge.name, "-s", peerIp, "-d", bridge.subnet, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-m", "comment", "--comment", RULE_MARKER, "-j", "ACCEPT"];
      const masquerade = ["-s", bridge.subnet, "-d", peerIp, "-o", INTERFACE, "-m", "comment", "--comment", RULE_MARKER, "-j", "MASQUERADE"];
      for (const [table, chain, args] of [["filter", "DOCKER-USER", outbound], ["filter", "DOCKER-USER", inbound], ["nat", "POSTROUTING", masquerade]] as const) {
        desired.set(`${table}|${chain}|${args.join(" ")}`, { table, chain, args });
      }
    }
    await this.reconcileFirewallRules(desired);
    this.state.write("wireguard-routing-configured", "1");
  }

  private async reconcileFirewallRules(desired: Map<string, { table: "filter" | "nat"; chain: string; args: string[] }>) {
    const existing = await this.listManagedFirewallRules();
    const present = new Set(existing.map((rule) => rule.key));
    const added: typeof existing = [];
    try {
      for (const [key, rule] of desired) if (!present.has(key)) {
        await this.iptables(rule.table, ["-I", rule.chain, ...(rule.chain === "DOCKER-USER" ? ["1"] : []), ...rule.args]);
        added.push({ ...rule, key });
      }
    } catch (error) {
      for (const rule of added.reverse()) await this.iptables(rule.table, ["-D", rule.chain, ...rule.args]).catch(() => {});
      throw error;
    }
    for (const rule of existing) if (!desired.has(rule.key)) await this.iptables(rule.table, ["-D", rule.chain, ...rule.args]).catch(() => {});
  }

  private async listManagedFirewallRules() {
    const all: { table: "filter" | "nat"; chain: string; args: string[]; key: string }[] = [];
    for (const table of ["filter", "nat"] as const) {
      const listing = table === "filter"
        ? await execFile("iptables", ["-S", "DOCKER-USER"], { timeout: 5_000, windowsHide: true }).catch(() => ({ stdout: "" }))
        : await execFile("iptables", ["-t", "nat", "-S", "POSTROUTING"], { timeout: 5_000, windowsHide: true }).catch(() => ({ stdout: "" }));
      for (const line of listing.stdout.split(/\r?\n/)) {
        const match = /^-A\s+(DOCKER-USER|POSTROUTING)\s+(.+)$/.exec(line.trim());
        if (!match || !match[2]!.includes(`--comment ${RULE_MARKER}`)) continue;
        const chain = match[1]!;
        const args = match[2]!.split(/\s+/);
        all.push({ table, chain, args, key: `${table}|${chain}|${args.join(" ")}` });
      }
    }
    return all;
  }

  private async removeManagedFirewallRules() {
    for (const rule of (await this.listManagedFirewallRules()).reverse()) await this.iptables(rule.table, ["-D", rule.chain, ...rule.args]).catch(() => {});
    this.state.remove("wireguard-routing-configured");
  }

  private async iptables(table: "filter" | "nat", args: string[]) {
    await execFile("iptables", [...(table === "nat" ? ["-t", "nat"] : []), ...args], { timeout: 5_000, windowsHide: true });
  }

  private rulesConfigured() {
    return this.state.read("wireguard-routing-configured") === "1";
  }

  private async assertRoutesAvailable(config: WireGuardConfig) {
    const routes = (await execFile("ip", ["-4", "route", "show", "table", "all"], { timeout: 5_000, windowsHide: true })).stdout;
    for (const target of [config.address, ...config.peers.map((peer) => peer.allowedIp)]) {
      const host = target.split("/")[0]!;
      for (const line of routes.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (!parts[0] || parts[0] === "default") continue;
        const typeRoute = ["local", "broadcast", "unicast", "unreachable", "prohibit", "blackhole", "throw"].includes(parts[0]);
        const destination = parts[typeRoute ? 1 : 0];
        if (!destination || destination === "default" || !ipv4RouteContains(destination, host)) continue;
        const devIndex = parts.indexOf("dev");
        if (devIndex >= 0 && parts[devIndex + 1] === INTERFACE) continue;
        throw new Error(`WireGuard address ${target} overlaps an existing host route (${line.trim()}). Choose a non-overlapping private address pool.`);
      }
    }
  }

  private getOrCreatePrivateKey(): string {
    const existing = this.state.read(PRIVATE_KEY_FILE)?.trim();
    if (existing && KEY.test(existing)) return existing;
    if (existing) throw new Error("The stored WireGuard private key is invalid; refusing to replace node identity automatically.");
    if (this.state.read("wireguard-config.json")) throw new Error("The WireGuard private key is missing while an overlay is configured; restore it from a protected node backup instead of generating a new peer identity.");
    const privateKey = execFileSync("wg", ["genkey"], { encoding: "utf8", timeout: 3_000, windowsHide: true }).trim();
    if (!KEY.test(privateKey)) throw new Error("WireGuard returned an invalid private key.");
    this.state.write(PRIVATE_KEY_FILE, `${privateKey}\n`, 0o600);
    return privateKey;
  }
}

function validateConfig(value: unknown): WireGuardConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid WireGuard configuration.");
  const v = value as Record<string, unknown>;
  if (typeof v.address !== "string" || !IPV4_CIDR.test(v.address) || !v.address.endsWith("/32")) throw new Error("WireGuard address must be a single IPv4 /32.");
  const [ip, prefix] = v.address.split("/");
  if (!validOverlayHost(ip!) || Number(prefix) !== 32) throw new Error("WireGuard interface address must be a private IPv4 /32 host address.");
  if (!Number.isInteger(v.listenPort) || Number(v.listenPort) < 1 || Number(v.listenPort) > 65535) throw new Error("WireGuard listen port is invalid.");
  if (!Array.isArray(v.peers) || v.peers.length > 256) throw new Error("WireGuard peer list is invalid.");
  const peers = v.peers.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid WireGuard peer.");
    const peer = entry as Record<string, unknown>;
    if (typeof peer.publicKey !== "string" || !KEY.test(peer.publicKey)) throw new Error("Invalid WireGuard peer public key.");
    if (typeof peer.allowedIp !== "string" || !IPV4_CIDR.test(peer.allowedIp) || !peer.allowedIp.endsWith("/32") || !validOverlayHost(peer.allowedIp.slice(0, -3))) throw new Error("WireGuard peers must use a private IPv4 /32 host address.");
    if (peer.endpoint !== undefined && (typeof peer.endpoint !== "string" || !validEndpoint(peer.endpoint))) throw new Error("Invalid WireGuard peer endpoint.");
    if (peer.keepaliveSeconds !== undefined && (!Number.isInteger(peer.keepaliveSeconds) || Number(peer.keepaliveSeconds) < 1 || Number(peer.keepaliveSeconds) > 120)) throw new Error("Invalid WireGuard keepalive interval.");
    return {
      publicKey: peer.publicKey,
      allowedIp: peer.allowedIp,
      ...(typeof peer.endpoint === "string" ? { endpoint: peer.endpoint } : {}),
      ...(typeof peer.keepaliveSeconds === "number" ? { keepaliveSeconds: peer.keepaliveSeconds } : {}),
    };
  });
  const allowed = new Set<string>();
  for (const peer of peers) {
    if (peer.allowedIp === v.address) throw new Error("A WireGuard peer cannot use this node's interface address.");
    if (allowed.has(peer.allowedIp)) throw new Error("WireGuard peer address must be unique.");
    allowed.add(peer.allowedIp);
  }
  return { address: v.address, listenPort: Number(v.listenPort), peers };
}

function validIpv4(value: string) {
  const octets = value.split(".");
  return octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

function isPrivateIpv4(value: string) {
  const [a, b] = value.split(".").map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

function validOverlayHost(value: string) {
  if (!validIpv4(value) || !isPrivateIpv4(value)) return false;
  const last = Number(value.split(".")[3]);
  return last > 0 && last < 255;
}

function validEndpoint(value: string) {
  if (value.length > 260) return false;
  const match = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+):(\d{1,5})$/i.exec(value);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return false;
  const host = match[1]!;
  if (host.startsWith("[")) return isIP(host.slice(1, -1)) === 6;
  if (isIP(host) === 4) return true;
  return host.length <= 253 && host.split(".").every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

function ipv4RouteContains(route: string, address: string) {
  const [network, rawPrefix] = route.split("/");
  if (!network || !validIpv4(network)) return false;
  const prefix = rawPrefix === undefined ? 32 : Number(rawPrefix);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const toInt = (ip: string) => ip.split(".").reduce((sum, octet) => ((sum << 8) | Number(octet)) >>> 0, 0);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (toInt(network) & mask) === (toInt(address) & mask);
}
