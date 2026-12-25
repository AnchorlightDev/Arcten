// Stands in for the Shockbyte CLI: same commands, output and exit codes, with the login kept under HOME.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
// The real CLI joins every word after "console send" into the command.
if (command.startsWith("console send ")) done({ ok: true, command: command.slice("console send ".length) });
if (command === "server start" && args.includes("--yes")) fail("Nonexistent flag: --yes", 2);
if (["server stop", "server restart"].includes(command) && !args.includes("--yes")) fail("Aborted", 2);
if (/^server (start|stop|restart)$/.test(command)) done({ ok: true });
fail(`command ${command} not found`, 2);
