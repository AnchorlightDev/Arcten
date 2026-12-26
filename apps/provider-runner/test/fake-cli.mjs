// Stands in for the Shockbyte CLI: same commands, output and exit codes, with the login kept under HOME.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const home = process.env.HOME;
const root = path.dirname(path.dirname(home));
const dir = path.join(home, ".config/shockbyte/panel-cli");
const file = path.join(dir, "credentials-shockbyte.json");
const control = (name) => existsSync(path.join(root, name));
appendFileSync(path.join(root, "calls.log"), JSON.stringify({ args, home: path.basename(home), env: Object.keys(process.env) }) + "\n");

const done = (body) => { console.log(JSON.stringify(body)); process.exit(0); };
const fail = (message, exit) => { console.log(JSON.stringify({ error: { message, exit } })); process.exit(exit); };
const command = args.slice(0, args.findIndex((a) => a.startsWith("--"))).join(" ");

if (command === "login") {
  const host = control("evil-link") ? "https://evil.example" : "https://auth.shockbyte.com";
  process.stderr.write(`To sign in to shockbyte, open:\n\n  ${host}/realms/shockbyte/device\n\nand enter the code:\n\n  ABCD-EFGH\n\nOnly enter this code if you started this login yourself.\n\nWaiting for authorization…\n`);
  for (;;) {
    // An empty file is still being written.
    if (control("approve") && readFileSync(path.join(root, "approve"), "utf8")) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({ user: readFileSync(path.join(root, "approve"), "utf8") }));
      done({ ok: true, user: JSON.parse(readFileSync(file)).user, env: "shockbyte" });
    }
    if (control("expire")) fail("Device code expired before authorization. Run `panel login --device` again.", 1);
    await new Promise((r) => setTimeout(r, 20));
  }
}
if (!existsSync(file)) fail("You are not logged in. Run 'panel login' first.", 2);
if (command === "logout") { rmSync(file); done({ ok: true, revoked: true }); }
if (command === "whoami") done({ user: JSON.parse(readFileSync(file)).user, env: "shockbyte" });

const id = "11111111-2222-4333-8444-555555555555";
const server = {
  id, name: "Lobby\u001b[31m", cpu: 3, memory: 1024, loadingState: "ready", dedicatedPort: "none", suspended: false,
  slots: 50, ip: "203.0.113.10", port: "20879", serverStatus: control("status") ? readFileSync(path.join(root, "status"), "utf8") : "ONLINE", playerCount: 0, user: { email: "owner@example.com" }, participants: [{ email: "friend@example.com" }],
};
if (command === "server list") done({ items: [server], total: 1 });
if (command === "server show") {
  if (control("show-fails")) fail("Failed to get server: {\"access_token\":\"eyJabc.def.ghi\"}", 1);
  done({ ...server, game: "Minecraft", region: { name: "Melbourne" }, activeInstance: { type: "Paper", version: "1.21" } });
}
if (command === "console history") {
  if (control("console-broken")) done({ items: "nope" });
  done({ items: [
    { id: 3, pid: 1, output: "[12:00:03 INFO]: \u001b[32mSteve joined the game\u001b[0m\n", outputType: "stdout", timestamp: "2026-12-25T12:00:03.000Z" },
    { id: 1, pid: 1, output: "[12:00:01 INFO]: Done (3.2s)! For help, type \"help\"", outputType: "stdout", timestamp: "2026-12-25T12:00:01.000Z" },
    { id: 2, pid: 1, output: "[12:00:02 WARN]: Can't keep up!\u0007", outputType: "stderr", timestamp: "not a time" },
    { id: "4", output: "no number" }, { id: 5 }, null,
  ] });
}
// Files live in a "remote" folder beside the logins, standing in for the game server's disk.
const positional = args.slice(0, args.findIndex((a) => a.startsWith("--")));
const flag = (name) => {
  const joined = args.find((a) => a.startsWith(`--${name}=`));
  return joined ? joined.slice(name.length + 3) : args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined;
};
if (positional[0] === "file") {
  const remote = (p) => path.join(root, "remote", ...p.split("/").filter(Boolean));
  const [, verb, a, b] = positional;
  const missing = () => fail(`server interface ${verb} failed (404): path_not_found`, 1);
  if (verb === "ls") {
    if (!existsSync(remote(a))) missing();
    const items = readdirSync(remote(a), { withFileTypes: true }).map((e) => (e.isDirectory()
      ? { name: e.name, type: "directory", size: 4096, modified: 1798156800 }
      : { name: e.name, type: "file", size: statSync(path.join(remote(a), e.name)).size, modified: "2026-12-25T00:00:00.000Z" }));
    done({ items: control("odd-entries") ? [...items, { name: "../escape", type: "file", size: 1 }, { name: "bell\u0007", type: "file" }, { name: "a/b", type: "file" }, { type: "file" }, null] : items });
  }
  if (verb === "read") {
    const output = flag("output");
    if (!output || !args.includes("--yes")) fail("Aborted", 2);
    if (a === "/growing.bin") {
      // A file far bigger than anyone asked for, arriving a megabyte at a time.
      for (let i = 0; i < 400; i++) { appendFileSync(output, Buffer.alloc(1024 * 1024)); await new Promise((r) => setTimeout(r, 25)); }
      done({ path: a, bytes: 400 * 1024 * 1024, binary: true });
    }
    if (!existsSync(remote(a))) missing();
    if (a === "/slow.bin") await new Promise((r) => setTimeout(r, 600));
    copyFileSync(remote(a), output);
    done({ path: a, bytes: statSync(output).size, binary: true });
  }
  if (verb === "upload") {
    if (!args.includes("--yes")) fail("Aborted", 2);
    mkdirSync(remote(b), { recursive: true });
    copyFileSync(a, path.join(remote(b), flag("as")));
    done({ ok: true, filename: flag("as"), bytes: statSync(a).size, remoteDir: b });
  }
  if (verb === "rm") {
    if (!args.includes("--yes")) fail("Aborted", 2);
    if (!existsSync(remote(a))) missing();
    rmSync(remote(a), { recursive: true });
    done({ ok: true, deleted: [a] });
  }
  if (verb === "mkdir") { mkdirSync(remote(a), { recursive: true }); done({ ok: true, path: a }); }
  if (verb === "mv") {
    if (!existsSync(remote(a))) missing();
    renameSync(remote(a), remote(b));
    done({ ok: true, old: a, new: b });
  }
}
// The real CLI joins every word after "console send" into the command.
if (command.startsWith("console send ")) done({ ok: true, command: command.slice("console send ".length) });
if (command === "server start" && args.includes("--yes")) fail("Nonexistent flag: --yes", 2);
if (positional.slice(0, 3).join(" ") === "server config set") {
  if (flag("build") === "arcten-no-such-build") fail(`Unknown build "arcten-no-such-build". Choose from: ${control("odd-builds") ? "1, 2, 3" : control("one-build") ? "45" : "273, 272, 271, 270, 266, 265, 264, 263, 262, 261, 260, and 152 more"}.`, 1);
  if (!args.includes("--yes")) fail("Aborted", 2);
  if (control("config-fails")) fail('Unknown build "latest". Choose from: 1, 2.', 1);
  done({ ok: true, instanceId: "i-1", configuration: { buildId: "Latest" }, resync: "skipped" });
}
if (["server stop", "server restart"].includes(command) && !args.includes("--yes")) fail("Aborted", 2);
if (/^server (start|stop|restart)$/.test(command)) done({ ok: true });
fail(`command ${command} not found`, 2);
