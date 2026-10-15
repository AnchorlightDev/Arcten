#!/usr/bin/env node
/**
 * `lodestar` CLI. Uses the same public API as the web panel.
 * Milestone 0 ships `version` and `status`; `login`, `projects list`,
 * `services …` and `agent install` follow with API tokens (Milestone 1–2).
 */
const VERSION = "0.4.0";
const api = (process.env.LODESTAR_URL ?? "http://localhost:3000").replace(/\/$/, "");

const commands: Record<string, () => Promise<number>> = {
  async version() {
    console.log(`lodestar ${VERSION}`);
    return 0;
  },
  async status() {
    try {
      const res = await fetch(`${api}/api/v1/health`);
      const body = (await res.json()) as { status: string; version: string; checks: Record<string, string> };
      console.log(`Control plane  ${api}`);
      console.log(`Version        ${body.version}`);
      console.log(`Status         ${body.status}`);
      for (const [k, v] of Object.entries(body.checks)) console.log(`  ${k.padEnd(12)} ${v}`);
      return body.status === "ok" ? 0 : 1;
    } catch (err) {
      console.error(`Can't reach ${api}: ${(err as Error).message}`);
      return 1;
    }
  },
};

const cmd = process.argv[2] ?? "help";
if (!commands[cmd]) {
  console.log(`Usage: lodestar <command>\n\nCommands:\n  status    Check control plane health\n  version   Print CLI version\n\nSet LODESTAR_URL to point at your panel (default ${api}).`);
  process.exit(cmd === "help" || cmd === "--help" ? 0 : 1);
}
process.exit(await commands[cmd]!());
