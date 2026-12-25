import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { installCli } from "../dist/install.js";

const CLI = "node_modules/@shockbyte/panel-cli";
const url = (name) => `https://registry.npmjs.org/${name}.tgz`;
let root, manifest, target, archives, asked;
const get = async (u) => { asked.push(u); return archives[u]; };

/** Packs files the way npm does, under one top folder, and returns its lock file entry. */
async function pack(name, files) {
  const dir = path.join(root, "pack", name);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, "package", file)), { recursive: true });
    await writeFile(path.join(dir, "package", file), text);
  }
  const archive = execFileSync("tar", ["-czf", "-", "-C", dir, "package"]);
  archives[url(name)] = archive;
  return { resolved: url(name), integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}` };
}
const lock = (packages) => writeFile(path.join(manifest, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }));

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "install-"));
  manifest = path.join(root, "manifest");
  target = path.join(root, "cli");
  archives = {};
  asked = [];
  await mkdir(manifest);
  await mkdir(target);
  await writeFile(path.join(manifest, "package.json"), "{}");
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("installs the pinned packages, nested ones included, and leaves out optional and dev ones", async () => {
  await lock({
    [CLI]: await pack("cli", { "bin/run.js": "// cli" }),
    [`${CLI}/node_modules/dep`]: await pack("dep", { "index.js": "// dep" }),
    "node_modules/@napi-rs/keyring": { ...(await pack("keyring", { "index.js": "" })), optional: true },
    "node_modules/tool": { ...(await pack("tool", { "index.js": "" })), dev: true },
  });
  const entry = await installCli(manifest, target, get);
  assert.equal(await readFile(entry, "utf8"), "// cli");
  assert.equal(await readFile(path.join(path.dirname(entry), "../node_modules/dep/index.js"), "utf8"), "// dep");
  assert.deepEqual(asked.sort(), [url("cli"), url("dep")]);
  assert.equal(await installCli(manifest, target, get), entry);
  assert.equal(asked.length, 2); // already installed, so nothing is downloaded again
});

test("refuses a package that doesn't match its checksum, and recovers on the next try", async () => {
  await lock({ [CLI]: await pack("cli", { "bin/run.js": "// cli" }) });
  const good = archives[url("cli")];
  archives[url("cli")] = Buffer.concat([good, Buffer.from("x")]);
  await assert.rejects(installCli(manifest, target, get), /doesn't match its checksum/);
  assert.deepEqual((await readdir(target)).filter((n) => n !== ".installing"), []);
  archives[url("cli")] = good;
  assert.equal(await readFile(await installCli(manifest, target, get), "utf8"), "// cli");
  assert.equal((await readdir(target)).length, 1);
});

test("refuses other hosts, missing checksums and locations outside node_modules", async () => {
  const ok = await pack("cli", { "bin/run.js": "" });
  for (const packages of [
    { [CLI]: { ...ok, resolved: "https://example.com/cli.tgz" } },
    { [CLI]: { resolved: ok.resolved } },
    { "node_modules/../../outside": ok },
    { "elsewhere/cli": ok },
  ]) {
    await lock(packages);
    await assert.rejects(installCli(manifest, target, get), /isn't pinned|Unexpected location/);
  }
  assert.deepEqual(asked, []);
});
