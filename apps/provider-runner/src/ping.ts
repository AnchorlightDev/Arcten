/**
 * Asks a Minecraft: Java Edition server how many people are playing, the way the game's own server list
 * does. Shockbyte's count is wrong for proxies, so the server's own answer is preferred.
 */
import { BlockList, connect, isIPv4 } from "node:net";

export interface PingResult {
  online: number;
  max: number;
}

const MAX_REPLY_BYTES = 256 * 1024;

/** The address comes from the provider, so never let it point Arcten at a private network. */
const privateRanges = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) privateRanges.addSubnet(net, bits);
export const isPublicIp = (ip: string) => isIPv4(ip) && !privateRanges.check(ip);

function varint(n: number): Buffer {
  const bytes: number[] = [];
  do {
    bytes.push((n & 127) | (n > 127 ? 128 : 0));
    n >>>= 7;
  } while (n);
  return Buffer.from(bytes);
}

/** The number at `at` and where it ends, or null if more bytes are needed. */
function readVarint(buf: Buffer, at: number): [value: number, end: number] | null {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = buf[at + i];
    if (byte === undefined) return null;
    value |= (byte & 127) << (7 * i);
    if (!(byte & 128)) return [value >>> 0, at + i + 1];
  }
  throw new Error("Invalid number in reply");
}

function packet(...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([varint(body.length), body]);
}

/** Null while the reply is incomplete. Throws if it isn't a valid status reply. */
function parseReply(buf: Buffer): PingResult | null {
  const length = readVarint(buf, 0);
  if (!length) return null;
  if (length[0] > MAX_REPLY_BYTES) throw new Error("Reply too large");
  if (buf.length < length[1] + length[0]) return null;
  const id = readVarint(buf, length[1]);
  const text = id && readVarint(buf, id[1]);
  if (!text || id[0] !== 0) throw new Error("Unexpected reply");
  const { players } = JSON.parse(buf.toString("utf8", text[1], text[1] + text[0])) as { players?: Partial<PingResult> };
  const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!count(players?.online) || !count(players?.max)) throw new Error("No player count");
  return { online: players!.online!, max: players!.max! };
}

/** Null if the server doesn't answer properly in time. Never throws. */
export function pingJava(host: string, port: number, timeoutMs = 3_000): Promise<PingResult | null> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let reply: Buffer = Buffer.alloc(0);
    const finish = (result: PingResult | null) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
    socket.on("connect", () => {
      const name = Buffer.from(host);
      const portBytes = Buffer.from([port >> 8, port & 255]);
      // Handshake (packet 0, any protocol version, next state 1 = status), then an empty status request.
      socket.write(Buffer.concat([packet(varint(0), varint(767), varint(name.length), name, portBytes, varint(1)), packet(varint(0))]));
    });
    socket.on("data", (chunk) => {
      reply = Buffer.concat([reply, chunk]);
      try {
        const result = parseReply(reply);
        if (result) finish(result);
        else if (reply.length > MAX_REPLY_BYTES + 5) finish(null);
      } catch {
        finish(null);
      }
    });
  });
}
