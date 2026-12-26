/** Writes spark profile files for tests, in the format spark saves. */
const varint = (n: number) => { const out: number[] = []; while (n > 127) { out.push((n % 128) + 128); n = Math.floor(n / 128); } return Buffer.from([...out, n]); };
const int = (field: number, n: number) => Buffer.concat([varint(field * 8), varint(n)]);
const len = (field: number, b: Buffer | string) => { const d = Buffer.from(b as string); return Buffer.concat([varint(field * 8 + 2), varint(d.length), d]); };
const dbl = (n: number) => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
const packedInts = (field: number, ns: number[]) => len(field, Buffer.concat(ns.map(varint)));

/** A call and what it called. `ms` is its total time in each window, calls included. */
export interface Call { at: string; ms: number[]; calls?: Call[] }
export interface Minute { start: number; msptMax: number }

export function sparkFile(minutes: Minute[], calls: Call[], sources: Record<string, string>): Buffer {
  const nodes: Buffer[] = [];
  const write = (c: Call): number => {
    const refs = (c.calls ?? []).map(write), dot = c.at.lastIndexOf(".");
    nodes.push(Buffer.concat([len(3, c.at.slice(0, dot)), len(4, c.at.slice(dot + 1)), len(8, Buffer.concat(c.ms.map(dbl))), packedInts(9, refs)]));
    return nodes.length - 1;
  };
  const roots = calls.map(write);
  const id = (i: number) => 29_000_000 + i;
  return Buffer.concat([
    len(1, int(3, 4000)),
    len(2, Buffer.concat([len(1, "Server thread"), ...nodes.map((n) => len(3, n)), packedInts(5, roots)])),
    ...Object.entries(sources).map(([k, v]) => len(3, Buffer.concat([len(1, k), len(2, v)]))),
    packedInts(6, minutes.map((_, i) => id(i))),
    ...minutes.map((m, i) => len(7, Buffer.concat([int(1, id(i)), len(2, Buffer.concat([int(1, 1200), Buffer.from([6 * 8 + 1]), dbl(m.msptMax), int(11, m.start), int(12, m.start + 60_000)]))]))),
  ]);
}
