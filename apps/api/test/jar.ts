/** A zip with the given files, for tests that need a plugin jar. `pack` compresses them; without it they are stored as they are. */
export function makeJar(files: Record<string, string | Buffer>, pack?: (b: Buffer) => Buffer): Buffer {
  const local: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.isBuffer(text) ? text : Buffer.from(text), data = pack ? pack(raw) : raw, n = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(pack ? 8 : 0, 8); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(pack ? 8 : 0, 10); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(raw.length, 24); entry.writeUInt16LE(n.length, 28); entry.writeUInt32LE(at, 42);
    local.push(head, n, data);
    central.push(entry, n);
    at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, dir, end]);
}

/**
 * A class file that mentions the given things, for tests of what is read from one. It holds just enough to be read, and no server could load it.
 * `bytes` is text the code spells out as an array, one byte at a time. `call` is the code before a call of the last of `calls`.
 */
export function makeClass({ strings = [], calls = [], classes = [], bytes, call }: { strings?: string[]; calls?: string[]; classes?: string[]; bytes?: string; call?: number[] }): Buffer {
  const pool: Buffer[] = [];
  const add = (...parts: Buffer[]) => pool.push(Buffer.concat(parts));
  const u2 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  const tag = (n: number, ...refs: number[]) => add(Buffer.from([n]), ...refs.map(u2));
  const utf8 = (s: string) => { const b = Buffer.from(s); return add(Buffer.from([1]), u2(b.length), b); };
  for (const s of strings) tag(8, utf8(s));
  for (const c of classes) tag(7, utf8(c));
  for (const call of calls) {
    const dot = call.lastIndexOf("."), owner = tag(7, utf8(call.slice(0, dot)));
    tag(10, owner, tag(12, utf8(call.slice(dot + 1)), utf8("()V")));
  }
  // dup, bipush position, bipush value, bastore
  const code = [...Buffer.from(bytes ?? "")].flatMap((value, i) => [0x59, ...(i <= 5 ? [3 + i] : [0x10, i]), 0x10, value, 0x54]);
  return Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61]), u2(pool.length + 1), ...pool, Buffer.from(code), ...(call ? [Buffer.from([0, 0, 0, ...call, 0xb6]), u2(pool.length)] : [])]);
}
