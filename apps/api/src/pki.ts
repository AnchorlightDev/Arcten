/**
 * Lodestar internal PKI for agent mutual TLS.
 *
 * - One CA per installation. Its private key is stored encrypted (secrets.ts).
 * - Node certificates: CN=node:<id>, URI SAN lodestar://node/<id>, clientAuth only,
 *   short-lived (default 30 days) and rotated by the agent at 2/3 of lifetime.
 * - The gateway's server certificate is re-issued on every start from the same CA.
 */
import forge from "node-forge";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import type { Sql } from "./db.js";
import { putSecretIfAbsent, type MasterKey } from "./secrets.js";

export interface CA {
  certPem: string;
  cert: forge.pki.Certificate;
  key: forge.pki.rsa.PrivateKey;
}

function serial(): string {
  // Positive 128-bit serial.
  const b = randomBytes(16);
  b[0] = b[0]! & 0x7f;
  return b.toString("hex");
}

function rsaKeyPem(): { privatePem: string } {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { privatePem: privateKey };
}

export function fingerprint(certPem: string): string {
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(certPem))).getBytes();
  return createHash("sha256").update(Buffer.from(der, "binary")).digest("hex").toUpperCase().replace(/(..)(?!$)/g, "$1:");
}

export async function loadOrCreateCA(sql: Sql, mk: MasterKey): Promise<CA> {
  const existing = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM platform_secrets WHERE key = 'pki.ca'`;
  let bundle: Buffer;
  if (existing[0]!.n === 0) {
    const { privatePem } = rsaKeyPem();
    const key = forge.pki.privateKeyFromPem(privatePem) as forge.pki.rsa.PrivateKey;
    const cert = forge.pki.createCertificate();
    cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
    cert.serialNumber = serial();
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 3600_000);
    const attrs = [{ name: "commonName", value: "Lodestar Internal CA" }, { name: "organizationName", value: "Anchorlight" }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
      { name: "basicConstraints", cA: true, pathLenConstraint: 0, critical: true },
      { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
      { name: "subjectKeyIdentifier" },
    ]);
    cert.sign(key, forge.md.sha256.create());
    bundle = await putSecretIfAbsent(
      sql, mk, "pki.ca",
      Buffer.from(JSON.stringify({ certPem: forge.pki.certificateToPem(cert), keyPem: privatePem })),
    );
  } else {
    const { getSecret } = await import("./secrets.js");
    bundle = (await getSecret(sql, mk, "pki.ca"))!;
  }
  const { certPem, keyPem } = JSON.parse(bundle.toString()) as { certPem: string; keyPem: string };
  return { certPem, cert: forge.pki.certificateFromPem(certPem), key: forge.pki.privateKeyFromPem(keyPem) as forge.pki.rsa.PrivateKey };
}

export interface IssuedCert {
  certPem: string;
  serial: string;
  fingerprint: string;
  notBefore: Date;
  notAfter: Date;
}

/** Signs an agent CSR. The CSR's own subject is ignored; identity comes from the node ID. */
export function signNodeCsr(ca: CA, csrPem: string, nodeId: string, ttlMs: number): IssuedCert {
  let csr: ReturnType<typeof forge.pki.certificationRequestFromPem>;
  try {
    csr = forge.pki.certificationRequestFromPem(csrPem);
  } catch {
    throw new Error("Malformed certificate signing request");
  }
  if (!csr.verify()) throw new Error("CSR signature is invalid");
  const pub = csr.publicKey as forge.pki.rsa.PublicKey;
  if (!pub?.n || pub.n.bitLength() < 2048) throw new Error("CSR key must be RSA 2048 bits or larger");

  const cert = forge.pki.createCertificate();
  cert.publicKey = pub;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + ttlMs);
  cert.setSubject([{ name: "commonName", value: `node:${nodeId}` }, { name: "organizationName", value: "Lodestar Nodes" }]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: "basicConstraints", cA: false, critical: true },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
    { name: "extKeyUsage", clientAuth: true },
    { name: "subjectAltName", altNames: [{ type: 6, value: `lodestar://node/${nodeId}` }] },
    { name: "authorityKeyIdentifier", keyIdentifier: ca.cert.generateSubjectKeyIdentifier().getBytes() },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(cert);
  return { certPem, serial: cert.serialNumber, fingerprint: fingerprint(certPem), notBefore: cert.validity.notBefore, notAfter: cert.validity.notAfter };
}

/** Gateway TLS server certificate for the configured hostnames/IPs. */
export function issueServerCert(ca: CA, names: string[]): { certPem: string; keyPem: string } {
  const { privatePem } = rsaKeyPem();
  const key = forge.pki.privateKeyFromPem(privatePem) as forge.pki.rsa.PrivateKey;
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 90 * 24 * 3600_000);
  cert.setSubject([{ name: "commonName", value: "lodestar-agent-gateway" }]);
  cert.setIssuer(ca.cert.subject.attributes);
  const isIp = (n: string) => /^\d+\.\d+\.\d+\.\d+$/.test(n) || n.includes(":");
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames: [...new Set(names)].map((n) => (isIp(n) ? { type: 7, ip: n } : { type: 2, value: n })) },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  return { certPem: forge.pki.certificateToPem(cert), keyPem: privatePem };
}
