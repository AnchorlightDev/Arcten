/**
 * Host ports that something on the node is already using, read from /proc/net (the agent runs in
 * the host's network namespace). The control plane checks these before it hands out a published
 * port, so Arcten never picks a port another program — or a container Arcten doesn't manage — holds.
 */
import { readFileSync } from "node:fs";

const TCP_LISTEN = "0A";
const UDP_UNCONNECTED = "07";

/** Local ports in a /proc/net/{tcp,udp}[6] table whose state matches. */
export function parseProcNet(text: string, state: string): number[] {
  const ports: number[] = [];
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4 || f[3] !== state) continue;
    const port = parseInt(f[1]!.split(":").at(-1) ?? "", 16);
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.push(port);
  }
  return ports;
}

function table(file: string): string {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

export function listeningPorts(root = "/proc/net"): { tcp: number[]; udp: number[] } {
  const uniq = (xs: number[]) => [...new Set(xs)].sort((a, b) => a - b);
  return {
    tcp: uniq([...parseProcNet(table(`${root}/tcp`), TCP_LISTEN), ...parseProcNet(table(`${root}/tcp6`), TCP_LISTEN)]),
    udp: uniq([...parseProcNet(table(`${root}/udp`), UDP_UNCONNECTED), ...parseProcNet(table(`${root}/udp6`), UDP_UNCONNECTED)]),
  };
}
