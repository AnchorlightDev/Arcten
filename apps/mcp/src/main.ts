#!/usr/bin/env node
/**
 * The Arcten MCP server over stdio, for a client that starts it on the same computer. It uses the
 * login the `arcten` CLI saved, or ARCTEN_URL and ARCTEN_TOKEN. To connect by URL, see http.ts.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createArctenServer } from "./tools.js";

interface CliConfig { url?: string; token?: string; tokenId?: string }

function readConfig(): CliConfig {
  try {
    const configFile = path.join(homedir(), ".arcten", "config.json");
    const value = JSON.parse(readFileSync(configFile, "utf8")) as CliConfig;
    return value && typeof value === "object" ? value : {};
  } catch { return {}; }
}

const server = createArctenServer({
  baseUrl: (process.env.ARCTEN_URL ?? readConfig().url ?? "http://localhost:3000").replace(/\/$/, ""),
  token: () => process.env.ARCTEN_TOKEN ?? readConfig().token,
});
await server.connect(new StdioServerTransport());
