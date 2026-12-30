/**
 * Looks inside a jar for the malware checks in plugin-malware.ts. Nothing in the jar is ever run or written to disk.
 * How much is unpacked is limited, so a jar made to fill up memory can't.
 */
import { inflateRaw } from "node:zlib";
import { promisify } from "node:util";

const inflate = promisify(inflateRaw);

/** Limits for one jar, counting the jars inside it. */
const MAX_ENTRY_BYTES = 32 * 1024 * 1024, MAX_TOTAL_BYTES = 512 * 1024 * 1024, MAX_ENTRIES = 200_000, MAX_DEPTH = 3;

export interface JarEntry { /** With the names of the jars it is in, as in "lib.jar!/a/B.class". */ path: string; /** Its own name, as in "a/B.class". */ name: string; data: Buffer }

/** What a class mentions. Read from its constants, not by running it. */
export interface ClassFacts {
  /** Text the code uses, with text that is put together from single bytes or characters, which hides it from a plain search. */
  strings: Set<string>;
  /** The part of `strings` that was hidden that way. */
  hidden: Set<string>;
  /** Classes it uses, as in "java/net/URL". */
  classes: Set<string>;
  /** Methods it calls, as in "java/lang/Runtime.exec". */
  calls: Set<string>;
  /** It calls setOp, but only ever with a plain "false": it takes operator rights away and never gives them. */
  onlyDeops: boolean;
}

interface Budget { bytes: number; entries: number; complete: boolean }

/**
 * Go through the files in a jar, and in the jars inside it. `wanted` picks which are unpacked. Returns whether everything could be read:
 * false for a damaged or encrypted file, or one that is too large.
 */
export async function readJarEntries(jar: Buffer, wanted: (name: string) => boolean, each: (e: JarEntry) => void, seen: (name: string) => void = () => {}): Promise<boolean> {
  const budget: Budget = { bytes: MAX_TOTAL_BYTES, entries: MAX_ENTRIES, complete: true };
  await walk(jar, "", 0, budget, wanted, each, seen);
  return budget.complete;
}

async function walk(zip: Buffer, inside: string, depth: number, budget: Budget, wanted: (name: string) => boolean, each: (e: JarEntry) => void, seen: (name: string) => void): Promise<void> {
  const end = findEnd(zip);
  if (end < 0) { budget.complete = false; return; }
  // Text can come before the zip itself. Java allows it and counts every position from where the zip begins.
  const shift = end - zip.readUInt32LE(end + 12) - zip.readUInt32LE(end + 16);
  let at = zip.readUInt32LE(end + 16) + Math.max(0, shift);
  const stop = at + zip.readUInt32LE(end + 12);
  for (; at + 46 <= zip.length && zip.readUInt32LE(at) === 0x02014b50;) {
    if (--budget.entries < 0) { budget.complete = false; return; }
    const flags = zip.readUInt16LE(at + 8), method = zip.readUInt16LE(at + 10), packed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28), start = zip.readUInt32LE(at + 42) + Math.max(0, shift);
    // Java loads "a/B.class/" as the class a/B, while other tools take it for a folder.
    const raw = zip.toString("utf8", at + 46, at + 46 + nameLength), name = raw.replace(/\.class\/+$/i, ".class");
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    seen(name);
    const nested = /\.(jar|jarinjar|isolated-jar)$/i.test(name);
    if (!nested && !wanted(name)) continue;
    if ((flags & 1) || (method !== 0 && method !== 8) || start + 30 > zip.length || budget.bytes <= 0 || (nested && depth >= MAX_DEPTH)) { budget.complete = false; continue; }
    const from = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28), bytes = zip.subarray(from, from + packed);
    const most = Math.min(nested ? MAX_TOTAL_BYTES : MAX_ENTRY_BYTES, budget.bytes);
    let data: Buffer;
    try {
      data = method === 0 ? bytes : (await inflate(bytes, { maxOutputLength: most })) as Buffer;
    } catch { budget.complete = false; continue; }
    if (data.length > most) { budget.complete = false; continue; }
    budget.bytes -= data.length;
    if (nested) await walk(data, `${inside}${name}!/`, depth + 1, budget, wanted, each, seen);
    else each({ path: inside + name, name, data });
  }
  if (at !== stop) budget.complete = false;
}

/** Where the zip's closing record starts, or -1. The zip may end in a comment, which can hold a false one to hide the rest. */
function findEnd(zip: Buffer): number {
  const mark = Buffer.from([0x50, 0x4b, 5, 6]);
  for (let end = zip.lastIndexOf(mark); end >= 0; end = end ? zip.lastIndexOf(mark, end - 1) : -1) {
    if (end + 22 <= zip.length && end + 22 + zip.readUInt16LE(end + 20) === zip.length) return end;
  }
  return -1;
}

/** What a class file mentions, or null when it isn't one. */
export function readClass(data: Buffer): ClassFacts | null {
  if (data.length < 10 || data.readUInt32BE(0) !== 0xcafebabe) return null;
  const count = data.readUInt16BE(8);
  const text: (string | undefined)[] = [], refs: [number, number, number][] = [];
  let at = 10;
  try {
    for (let i = 1; i < count; i++) {
      const tag = data[at]!;
      if (tag === 1) {
        const length = data.readUInt16BE(at + 1);
        text[i] = data.toString("utf8", at + 3, at + 3 + length);
        at += 3 + length;
        continue;
      }
      if (tag === 7 || tag === 8) refs.push([tag, data.readUInt16BE(at + 1), i]);
      if (tag === 9 || tag === 10 || tag === 11 || tag === 12) refs.push([tag, data.readUInt16BE(at + 1) * 65536 + data.readUInt16BE(at + 3), i]);
      const size = ({ 3: 5, 4: 5, 5: 9, 6: 9, 7: 3, 8: 3, 9: 5, 10: 5, 11: 5, 12: 5, 15: 4, 16: 3, 17: 5, 18: 5, 19: 3, 20: 3 } as Record<number, number>)[tag];
      if (!size) return null;
      at += size;
      // Long and double count twice.
      if (tag === 5 || tag === 6) i++;
    }
  } catch { return null; }
  const strings = new Set<string>(), classes = new Set<string>(), calls = new Set<string>(), className: string[] = [], names: number[] = [];
  for (const [tag, v, i] of refs) {
    if (tag === 8 && text[v]) strings.add(text[v]!);
    if (tag === 7 && text[v]) { className[i] = text[v]!; classes.add(text[v]!); }
    if (tag === 12) names[i] = Math.floor(v / 65536);
  }
  const setOp: number[] = [];
  for (const [tag, v, i] of refs) {
    if (tag !== 10 && tag !== 11) continue;
    const method = text[names[v % 65536] ?? 0] ?? "";
    calls.add(`${className[Math.floor(v / 65536)] ?? ""}.${method}`);
    if (method === "setOp") setOp.push(i);
  }
  // An array of numbers is filled in as: dup, position, value, store. The values may spell out text.
  const hidden = hiddenText(data, at);
  for (const s of hidden) strings.add(s);
  return { strings, hidden, classes, calls, onlyDeops: setOp.length > 0 && setOp.every((method) => alwaysFalse(data, at, method)) };
}

/** A small number pushed by the code at `at`, and where the next instruction is. */
function pushed(code: Buffer, at: number): [value: number, next: number] | null {
  const op = code[at];
  if (op === undefined) return null;
  if (op >= 2 && op <= 8) return [op - 3, at + 1];
  if (op === 0x10 && at + 2 <= code.length) return [code.readInt8(at + 1), at + 2];
  if (op === 0x11 && at + 3 <= code.length) return [code.readInt16BE(at + 1), at + 3];
  return null;
}

/**
 * Whether every call of a method that takes one yes or no is made with "false", on a variable or on what another call returned. Any other shape,
 * such as "true", a variable or a choice between the two, counts as not. So does a chance match elsewhere in the class.
 */
function alwaysFalse(code: Buffer, from: number, method: number): boolean {
  let any = false;
  for (let at = from + 3; at + 3 <= code.length; at++) {
    // invokevirtual or invokeinterface
    if ((code[at] !== 0xb6 && code[at] !== 0xb9) || code.readUInt16BE(at + 1) !== method) continue;
    const variable = (code[at - 2]! >= 0x2a && code[at - 2]! <= 0x2d) || code[at - 3] === 0x19;
    // invokevirtual, invokespecial and invokestatic, or invokeinterface, which ends in a count and a zero.
    const returned = (code[at - 4]! >= 0xb6 && code[at - 4]! <= 0xb8) || (code[at - 6] === 0xb9 && code[at - 2] === 0);
    if (code[at - 1] !== 3 || !(variable || returned)) return false;
    any = true;
  }
  return any;
}

/** Text written as a byte or char array, one value at a time. */
function hiddenText(code: Buffer, from: number): Set<string> {
  const found = new Set<string>();
  let text = "", at = from;
  const done = () => { if (text.length >= 6 && /^[\x20-\x7e\r\n\t]+$/.test(text)) found.add(text); text = ""; };
  while ((at = text ? at : code.indexOf(0x59, at)) >= 0 && at < code.length) {
    const index = code[at] === 0x59 ? pushed(code, at + 1) : null, value = index && pushed(code, index[1]);
    // bastore or castore
    if (value && index[0] === text.length && (code[value[1]] === 0x54 || code[value[1]] === 0x55)) {
      text += String.fromCharCode(value[0] & 0xffff);
      at = value[1] + 1;
    } else if (text) done();
    else at++;
  }
  done();
  return found;
}
