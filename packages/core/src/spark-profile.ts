/**
 * Reads the profile files that spark saves (`*.sparkprofile`). They are protobuf messages, described in
 * spark's own spark_sampler.proto. Only the parts Arcten needs are read, everything else is skipped.
 * The file comes from a game server, so its sizes and references are checked before they are used.
 */

/** A method that was running, and for how long in each of the profile's time windows, in milliseconds. */
export interface ProfileNode { className: string; method: string; desc: string; line: number; times: number[]; children: number[] }
export interface ProfileThread { name: string; nodes: ProfileNode[]; roots: number[] }
/** One minute of the server's life. */
export interface ProfileWindow { id: number; start: number; end: number; ticks: number; tps: number; msptMedian: number; msptMax: number; players: number }
export interface SparkProfile {
  threads: ProfileThread[];
  /** In the order that `times` uses. */
  windows: ProfileWindow[];
  /** Which plugin a class, a method ("class;method;desc") or a line ("class:line") belongs to. */
  classSources: Map<string, string>; methodSources: Map<string, string>; lineSources: Map<string, string>;
}

const MAX_NODES = 1_500_000;
const MAX_WINDOWS = 200;

class Reader {
  pos = 0;
  private view: DataView;
  constructor(private buf: Uint8Array) { this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); }
  get more() { return this.pos < this.buf.length; }
  varint(): number {
    let value = 0, scale = 1;
    for (let i = 0; i < 10; i++) {
      const b = this.buf[this.pos++];
      if (b === undefined) throw new Error("The profile is cut short.");
      value += (b & 127) * scale;
      if (b < 128) return value;
      scale *= 128;
    }
    throw new Error("The profile is damaged.");
  }
  double(): number {
    if (this.pos + 8 > this.buf.length) throw new Error("The profile is cut short.");
    this.pos += 8;
    return this.view.getFloat64(this.pos - 8, true);
  }
  bytes(): Uint8Array {
    const n = this.varint();
    if (n > this.buf.length - this.pos) throw new Error("The profile is cut short.");
    this.pos += n;
    return this.buf.subarray(this.pos - n, this.pos);
  }
  text() { return Buffer.from(this.bytes()).toString("utf8").slice(0, 400); }
  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.double();
    else if (wire === 2) this.bytes();
    else if (wire === 5 && this.pos + 4 <= this.buf.length) this.pos += 4;
    else throw new Error("The profile is damaged.");
  }
}

/** Go through a message's fields. `on` returns false for the ones it doesn't want. */
function each(buf: Uint8Array, on: (field: number, wire: number, r: Reader) => boolean) {
  const r = new Reader(buf);
  while (r.more) {
    const tag = r.varint(), wire = tag % 8;
    if (!on(Math.floor(tag / 8), wire, r)) r.skip(wire);
  }
}
/** A list of numbers, packed into one field or one per field. */
function numbers(into: number[], wire: number, r: Reader, single: number, read: (r: Reader) => number): boolean {
  if (wire === single) { into.push(read(r)); return true; }
  if (wire !== 2) return false;
  const inner = new Reader(r.bytes());
  while (inner.more) into.push(read(inner));
  return true;
}
const varint = (r: Reader) => r.varint();
const double = (r: Reader) => { const v = r.double(); return Number.isFinite(v) && v > 0 ? v : 0; };

function mapEntry(buf: Uint8Array, into: Map<string, string>) {
  let key = "", value = "";
  each(buf, (f, w, r) => (w === 2 && f === 1 ? ((key = r.text()), true) : w === 2 && f === 2 ? ((value = r.text()), true) : false));
  if (key && value) into.set(key, value);
}

function windowStats(buf: Uint8Array): ProfileWindow {
  const s: ProfileWindow = { id: 0, start: 0, end: 0, ticks: 0, tps: 0, msptMedian: 0, msptMax: 0, players: 0 };
  each(buf, (f, w, r) => {
    if (w === 1 && f >= 4 && f <= 6) { const v = double(r); if (f === 4) s.tps = v; else if (f === 5) s.msptMedian = v; else s.msptMax = v; return true; }
    if (w === 0 && (f === 1 || f === 7 || f === 11 || f === 12)) { const v = r.varint(); if (f === 1) s.ticks = v; else if (f === 7) s.players = v; else if (f === 11) s.start = v; else s.end = v; return true; }
    return false;
  });
  return s;
}

/** Throws when the file isn't a profile that can be read. */
export function readSparkProfile(file: Uint8Array): SparkProfile {
  const p: SparkProfile = { threads: [], windows: [], classSources: new Map(), methodSources: new Map(), lineSources: new Map() };
  const order: number[] = [], stats = new Map<number, ProfileWindow>();
  let count = 0;
  each(file, (field, wire, r) => {
    if (field === 6) return numbers(order, wire, r, 0, varint);
    if (wire !== 2) return false;
    if (field === 2) {
      const t: ProfileThread = { name: "", nodes: [], roots: [] };
      each(r.bytes(), (f, w, tr) => {
        if (f === 1 && w === 2) { t.name = tr.text(); return true; }
        if (f === 5) return numbers(t.roots, w, tr, 0, varint);
        if (f !== 3 || w !== 2) return false;
        if (++count > MAX_NODES) throw new Error("The profile is too big.");
        const n: ProfileNode = { className: "", method: "", desc: "", line: 0, times: [], children: [] };
        each(tr.bytes(), (nf, nw, nr) => {
          if (nf === 8) return numbers(n.times, nw, nr, 1, double);
          if (nf === 9) return numbers(n.children, nw, nr, 0, varint);
          if (nf === 6 && nw === 0) { n.line = nr.varint(); return true; }
          if (nw !== 2 || (nf !== 3 && nf !== 4 && nf !== 7)) return false;
          const v = nr.text();
          if (nf === 3) n.className = v; else if (nf === 4) n.method = v; else n.desc = v;
          return true;
        });
        t.nodes.push(n);
        return true;
      });
      p.threads.push(t);
      return true;
    }
    if (field === 3 || field === 4 || field === 5) { mapEntry(r.bytes(), field === 3 ? p.classSources : field === 4 ? p.methodSources : p.lineSources); return true; }
    if (field === 7) {
      let id = 0, s: ProfileWindow | null = null;
      each(r.bytes(), (f, w, er) => (f === 1 && w === 0 ? ((id = er.varint()), true) : f === 2 && w === 2 ? ((s = windowStats(er.bytes())), true) : false));
      if (s) stats.set(id, { ...(s as ProfileWindow), id });
      return true;
    }
    return false;
  });
  if (!p.threads.length || !order.length || order.length > MAX_WINDOWS) throw new Error("This isn't a spark profile.");
  p.windows = order.map((id) => stats.get(id) ?? { id, start: 0, end: 0, ticks: 0, tps: 0, msptMedian: 0, msptMax: 0, players: 0 });
  return p;
}
