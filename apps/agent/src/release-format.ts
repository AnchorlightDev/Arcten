/**
 * Lodestar agent release format (canonical copy: apps/agent/src/release-format.ts).
 * apps/api and apps/cli carry byte-identical copies; a test enforces that.
 *
 * A release package is one JSON file:
 *   { format: "lodestar-release/1", manifest: "<exact signed JSON text>", signature: "<base64 Ed25519>",
 *     keyId: "<16 hex>", files: { "<name>": "<base64>" } }
 * The manifest lists each file's sha256 and size, so the signature covers the code.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";

export const RELEASE_FORMAT = "lodestar-release/1";
export const RELEASE_FILES = ["lodestar-agent.mjs", "agent.proto"] as const;
export const CHANNELS = ["stable", "beta"] as const;
export type Channel = (typeof CHANNELS)[number];

export interface ReleaseManifest {
  schema: 1;
  product: "lodestar-agent";
  version: string;
  channel: Channel;
  createdAt: string;
  notes?: string;
  files: { name: string; sha256: string; size: number }[];
  /** Public keys (SPKI PEM) nodes should start trusting, vouched for by this signature. */
  addTrustedKeys?: string[];
}

export interface ReleasePackage {
  format: typeof RELEASE_FORMAT;
  manifest: string;
  signature: string;
  keyId: string;
  files: Record<string, string>;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function isVersion(v: string): boolean {
  return SEMVER.test(v);
}

/** Semver precedence: >0 if a is newer. Pre-releases sort before their release. */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a), pb = SEMVER.exec(b);
  if (!pa || !pb) throw new Error(`Not a version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d;
  }
  if (pa[4] === pb[4]) return 0;
  if (!pa[4]) return 1;
  if (!pb[4]) return -1;
  const xa = pa[4].split("."), xb = pb[4].split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const na = /^\d+$/.test(xa[i]!), nb = /^\d+$/.test(xb[i]!);
    if (na && nb && Number(xa[i]) !== Number(xb[i])) return Number(xa[i]) - Number(xb[i]);
    if (na !== nb) return na ? -1 : 1;
    if (xa[i] !== xb[i]) return xa[i]! < xb[i]! ? -1 : 1;
  }
  return 0;
}

export function keyIdOf(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

export function generateSigningKey(): { privateKeyPem: string; publicKeyPem: string; keyId: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKeyPem, keyId: keyIdOf(publicKeyPem) };
}

export function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function createPackage(o: { privateKeyPem: string; version: string; channel: Channel; files: Record<string, Buffer>; notes?: string; addTrustedKeys?: string[]; createdAt?: string }): ReleasePackage {
  if (!isVersion(o.version)) throw new Error(`Invalid version "${o.version}" (expected x.y.z)`);
  for (const f of RELEASE_FILES) if (!o.files[f]) throw new Error(`Missing ${f}`);
  const manifest: ReleaseManifest = {
    schema: 1, product: "lodestar-agent", version: o.version, channel: o.channel, createdAt: o.createdAt ?? new Date().toISOString(),
    ...(o.notes ? { notes: o.notes } : {}),
    files: Object.entries(o.files).map(([name, buf]) => ({ name, sha256: sha256(buf), size: buf.length })),
    ...(o.addTrustedKeys?.length ? { addTrustedKeys: o.addTrustedKeys } : {}),
  };
  const text = JSON.stringify(manifest);
  const key = createPrivateKey(o.privateKeyPem);
  const pub = createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
  return {
    format: RELEASE_FORMAT,
    manifest: text,
    signature: sign(null, Buffer.from(text), key).toString("base64"),
    keyId: keyIdOf(pub),
    files: Object.fromEntries(Object.entries(o.files).map(([n, b]) => [n, b.toString("base64")])),
  };
}

/**
 * Verifies a package against trusted public keys. Returns the manifest and file bytes, or throws a
 * human-readable reason. Nothing in an unverified package is trusted, including its keyId.
 */
export function verifyPackage(pkg: ReleasePackage, trustedKeys: string[]): { manifest: ReleaseManifest; files: Record<string, Buffer>; keyId: string } {
  if (!pkg || pkg.format !== RELEASE_FORMAT) throw new Error("Not a Lodestar release package.");
  if (typeof pkg.manifest !== "string" || typeof pkg.signature !== "string") throw new Error("The package is missing its manifest or signature.");
  const sig = Buffer.from(pkg.signature, "base64");
  const signer = trustedKeys.find((k) => {
    try {
      return verify(null, Buffer.from(pkg.manifest), createPublicKey(k), sig);
    } catch {
      return false;
    }
  });
  if (!signer) throw new Error(trustedKeys.length ? "The signature doesn't match any trusted release key." : "No release signing keys are trusted yet.");
  let manifest: ReleaseManifest;
  try {
    manifest = JSON.parse(pkg.manifest);
  } catch {
    throw new Error("The signed manifest isn't valid JSON.");
  }
  if (manifest.schema !== 1 || manifest.product !== "lodestar-agent" || !isVersion(manifest.version) || !CHANNELS.includes(manifest.channel)) {
    throw new Error("The manifest isn't a Lodestar agent release.");
  }
  const files: Record<string, Buffer> = {};
  const listed = new Set(manifest.files.map((f) => f.name));
  for (const req of RELEASE_FILES) if (!listed.has(req)) throw new Error(`The release doesn't include ${req}.`);
  for (const f of manifest.files) {
    if (!/^[\w.-]{1,64}$/.test(f.name)) throw new Error("Invalid file name in manifest.");
    const b64 = pkg.files?.[f.name];
    if (typeof b64 !== "string") throw new Error(`The package is missing ${f.name}.`);
    const buf = Buffer.from(b64, "base64");
    if (buf.length !== f.size || sha256(buf) !== f.sha256) throw new Error(`${f.name} doesn't match its signed checksum.`);
    files[f.name] = buf;
  }
  return { manifest, files, keyId: keyIdOf(signer) };
}
