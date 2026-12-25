/**
 * Agent state on disk. Everything lives in one directory owned by the agent
 * user; the private key is 0600 and never leaves the node.
 */
import forge from "node-forge";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface Identity {
  nodeId: string;
  nodeName: string;
  controlPlaneUrl: string;
  gatewayAddress: string;
  tunnel?: boolean;
}

export class State {
  constructor(public dir: string) {}

  private p(name: string) {
    return path.join(this.dir, name);
  }

  ensureDir() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }

  /** Atomic write: write a temp file then rename, so a crash never leaves a half-written key. */
  write(name: string, data: string, mode = 0o600) {
    const tmp = this.p(`${name}.tmp`);
    writeFileSync(tmp, data, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, this.p(name));
  }

  read(name: string): string | null {
    return existsSync(this.p(name)) ? readFileSync(this.p(name), "utf8") : null;
  }

  remove(name: string) {
    try { unlinkSync(this.p(name)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  identity(): Identity | null {
    const raw = this.read("node.json");
    return raw ? (JSON.parse(raw) as Identity) : null;
  }

  credentials() {
    const key = this.read("key.pem"), cert = this.read("cert.pem"), ca = this.read("ca.pem");
    if (!key || !cert || !ca) return null;
    return { key, cert, ca };
  }

  enrolled(): boolean {
    return !!this.identity() && !!this.credentials();
  }
}

/** New RSA-2048 key and a CSR for it. The control plane sets the real subject. */
export function newKeyAndCsr(hint: string): { keyPem: string; csrPem: string } {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const key = forge.pki.privateKeyFromPem(privateKey) as forge.pki.rsa.PrivateKey;
  const csr = forge.pki.createCertificationRequest();
  csr.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  csr.setSubject([{ name: "commonName", value: hint.slice(0, 60) }]);
  csr.sign(key, forge.md.sha256.create());
  return { keyPem: privateKey, csrPem: forge.pki.certificationRequestToPem(csr) };
}

export function certValidity(certPem: string): { notBefore: Date; notAfter: Date; serial: string } {
  const c = forge.pki.certificateFromPem(certPem);
  return { notBefore: c.validity.notBefore, notAfter: c.validity.notAfter, serial: c.serialNumber };
}

/** True once 2/3 of the certificate lifetime has elapsed. */
export function shouldRotate(certPem: string, now = Date.now()): boolean {
  const { notBefore, notAfter } = certValidity(certPem);
  const life = notAfter.getTime() - notBefore.getTime();
  return now >= notBefore.getTime() + (life * 2) / 3;
}
