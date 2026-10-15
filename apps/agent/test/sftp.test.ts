import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, utils } from "ssh2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SftpGateway } from "../src/sftp.js";

const hostKey = utils.generateKeyPairSync("ed25519").private;
const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");

let dir: string;
let root: string;
let gateway: SftpGateway;
let port: number;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lodestar-sftp-"));
  root = path.join(dir, "server-root");
  mkdirSync(path.join(root, "plugins"), { recursive: true });
  writeFileSync(path.join(root, "server.properties"), "motd=Hello\n");
  // A symlink pointing outside the root must not be traversable.
  writeFileSync(path.join(dir, "secret.txt"), "top secret");

  gateway = new SftpGateway({ hostKeyPem: hostKey, rootFor: () => root });
  gateway.configure([
    { username: "rw", passwordSha256: sha256hex("hunter2password"), serverId: "s1", readOnly: false },
    { username: "ro", passwordSha256: sha256hex("hunter2password"), serverId: "s1", readOnly: true },
  ]);
  port = await gateway.listen(0, "127.0.0.1");
});
afterAll(async () => {
  await gateway.close();
  rmSync(dir, { recursive: true, force: true });
});

function connect(username: string, password: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.on("ready", () => resolve(c)).on("error", reject);
    c.connect({ host: "127.0.0.1", port, username, password, timeout: 5000 });
  });
}
const sftpOf = (c: Client) => new Promise<import("ssh2").SFTPWrapper>((res, rej) => c.sftp((e, s) => (e ? rej(e) : res(s))));

describe("SFTP gateway", () => {
  it("has a stable SHA256 host fingerprint", () => {
    expect(gateway.fingerprint()).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
  });

  it("rejects a wrong password and an unknown user", async () => {
    await expect(connect("rw", "nope")).rejects.toBeTruthy();
    await expect(connect("ghost", "hunter2password")).rejects.toBeTruthy();
  });

  it("lists, reads, writes and deletes within the root", async () => {
    const c = await connect("rw", "hunter2password");
    const sftp = await sftpOf(c);
    const list = await new Promise<string[]>((res, rej) => sftp.readdir("/", (e, l) => (e ? rej(e) : res(l.map((x) => x.filename)))));
    expect(list).toEqual(expect.arrayContaining(["plugins", "server.properties"]));

    const read = await new Promise<string>((res, rej) => sftp.readFile("/server.properties", (e, d) => (e ? rej(e) : res(d.toString()))));
    expect(read).toContain("motd=Hello");

    await new Promise<void>((res, rej) => sftp.writeFile("/config.yml", "key: value\n", (e) => (e ? rej(e) : res())));
    expect(readFileSync(path.join(root, "config.yml"), "utf8")).toBe("key: value\n");

    await new Promise<void>((res, rej) => sftp.unlink("/config.yml", (e) => (e ? rej(e) : res())));
    expect(existsSync(path.join(root, "config.yml"))).toBe(false);
    c.end();
  });

  it("refuses path traversal out of the root", async () => {
    const c = await connect("rw", "hunter2password");
    const sftp = await sftpOf(c);
    await expect(new Promise((res, rej) => sftp.readFile("/../secret.txt", (e, d) => (e ? rej(e) : res(d))))).rejects.toBeTruthy();
    c.end();
  });

  it("enforces read-only credentials", async () => {
    const c = await connect("ro", "hunter2password");
    const sftp = await sftpOf(c);
    // Reading is fine.
    const read = await new Promise<string>((res, rej) => sftp.readFile("/server.properties", (e, d) => (e ? rej(e) : res(d.toString()))));
    expect(read).toContain("motd");
    // Writing is denied.
    await expect(new Promise((res, rej) => sftp.writeFile("/nope.txt", "x", (e) => (e ? rej(e) : res(true))))).rejects.toBeTruthy();
    c.end();
  });

  it("tracks and releases sessions", async () => {
    const c = await connect("rw", "hunter2password");
    await sftpOf(c);
    expect(gateway.activeSessions().some((s) => s.username === "rw")).toBe(true);
    c.end();
    await new Promise((r) => setTimeout(r, 200));
    expect(gateway.activeSessions().some((s) => s.username === "rw")).toBe(false);
  });

  it("rejects a credential once it has expired", async () => {
    gateway.configure([{ username: "exp", passwordSha256: sha256hex("hunter2password"), serverId: "s1", readOnly: false, expiresUnixMs: Date.now() - 1000 }]);
    await expect(connect("exp", "hunter2password")).rejects.toBeTruthy();
    gateway.configure([{ username: "rw", passwordSha256: sha256hex("hunter2password"), serverId: "s1", readOnly: false }, { username: "ro", passwordSha256: sha256hex("hunter2password"), serverId: "s1", readOnly: true }]);
  });
});
