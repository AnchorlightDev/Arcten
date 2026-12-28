/**
 * One way to control a Minecraft server, wherever it runs.
 *
 * Restarts, updates, the Arcten plugin and alerts work the same for a server at a hosting provider and for
 * one of Arcten's own. The difference is only who is asked to do things: the provider (through its runner,
 * see provider-runner.ts) or the node the server runs on (see minecraft-nodes.ts). A server without a
 * connection is one of Arcten's own, and its id is the one in minecraft_servers.
 *
 * Whoever does the work, what goes wrong is a RunnerError. Node only: must not be exported from index.ts.
 */
import { Readable } from "node:stream";
import type postgres from "postgres";
import { onlineCommand, onlineFrom, type OnlinePlayer } from "./minecraft-players.js";
import { MinecraftError, minecraftNodes } from "./minecraft-nodes.js";
import { MAX_PROVIDER_FILE_BYTES, type ProviderRunnerClient, RunnerError, type RunnerErrorCode, type RunnerFileEntry, type RunnerSoftwareTarget } from "./provider-runner.js";
import { UpstreamUnavailable } from "./provider-software.js";

/** The biggest file a node sends or takes in one go. Must match MAX_FILE_WRITE in apps/agent/src/minecraft.ts. */
export const MAX_NODE_FILE_BYTES = 48 * 1024 * 1024;

/** What an audit event about a server calls it. Events about Arcten's own servers go with that server's others. */
export function serverAudit(connectionId: string | null, action: string): { action: string; targetType: string } {
  return connectionId
    ? { action, targetType: "external_server_binding" }
    : { action: action.replace(/^provider\.(server\.)?/, "minecraft."), targetType: "minecraft_server" };
}

/** What a node's answer means. It only sends words. */
function codeOf(err: MinecraftError): RunnerErrorCode {
  if (err.code === "node_offline" || err.code === "not_placed") return "runner_unavailable";
  if (err.code === "operation_timeout") return "timeout";
  if (err.code === "server_busy" || err.code === "restore_in_progress") return "busy";
  if (err.code !== "operation_failed") return "provider_error";
  if (/^(Not found\.|This server has no files on the node yet)/.test(err.message)) return "not_found";
  return /^File (is larger than|too large)/.test(err.message) ? "too_large" : "provider_error";
}

export class ServerControl {
  private nodes: ReturnType<typeof minecraftNodes>;

  constructor(private sql: postgres.Sql, private runner: ProviderRunnerClient, publish: (nodeId: string) => Promise<unknown>) {
    this.nodes = minecraftNodes(sql, publish);
  }

  /** Restart a server. For one of Arcten's own, returns the operation its node will report on. */
  async restart(connectionId: string | null, serverId: string): Promise<string | null> {
    if (!connectionId) return this.own(async () => this.nodes.restart(await this.nodes.byId(serverId), null));
    await this.runner.power(connectionId, serverId, "restart");
    return null;
  }

  /** Install the newest build, or a proxy's newest version, which restarts a running server. Returns what `restart` does. */
  async updateSoftware(connectionId: string | null, serverId: string, to: RunnerSoftwareTarget): Promise<string | null> {
    if (!connectionId) return this.own(async () => this.nodes.updateSoftware(await this.nodes.byId(serverId), to, null));
    await this.runner.updateSoftware(connectionId, serverId, to);
    return null;
  }

  async consoleSend(connectionId: string | null, serverId: string, command: string): Promise<void> {
    if (connectionId) await this.runner.consoleSend(connectionId, serverId, command);
    else await this.node(serverId, "mc.command", { command });
  }

  /** What a server's console printed after line `after`, oldest first. */
  private async consoleSince(connectionId: string | null, serverId: string, after?: number): Promise<{ id: number; text: string }[]> {
    if (connectionId) return this.runner.consoleHistory(connectionId, serverId, after);
    const rows = await this.sql<{ seq: string; line: string }[]>`
      SELECT seq, line FROM (SELECT seq, line FROM minecraft_console_lines WHERE server_id = ${serverId} AND seq > ${after ?? -1} AND stream = 'stdout' ORDER BY seq DESC LIMIT 500) x ORDER BY seq`;
    return rows.map((r) => ({ id: Number(r.seq), text: r.line }));
  }

  /** Ask a server's console who is on right now. A proxy answers for its whole network. Null when it gives no answer in time. */
  async onlinePlayers(connectionId: string | null, serverId: string, software: string | null, waitMs = 12_000): Promise<OnlinePlayer[] | null> {
    const last = (await this.consoleSince(connectionId, serverId)).at(-1)?.id ?? -1;
    await this.consoleSend(connectionId, serverId, onlineCommand(software));
    for (const end = Date.now() + waitMs; ;) {
      const on = onlineFrom(software, (await this.consoleSince(connectionId, serverId, last)).filter((l) => l.id > last).map((l) => l.text));
      if (on || Date.now() > end) return on;
      await new Promise((r) => setTimeout(r, connectionId ? 1000 : 300));
    }
  }

  /** What is in a folder: folders first, then files, each by name. */
  async listFiles(connectionId: string | null, serverId: string, dir: string): Promise<RunnerFileEntry[]> {
    if (connectionId) return this.runner.listFiles(connectionId, serverId, dir);
    const { entries } = await this.node<{ entries: { name: string; type: "dir" | "file"; size: number; modifiedUnixMs: number }[] }>(serverId, "mc.files.list", { path: dir });
    return entries.map((e) => ({ name: e.name, isDirectory: e.type === "dir", size: e.type === "dir" ? null : e.size, modifiedAt: new Date(e.modifiedUnixMs).toISOString() }));
  }

  async deleteFile(connectionId: string | null, serverId: string, path: string): Promise<void> {
    if (connectionId) await this.runner.deleteFile(connectionId, serverId, path);
    else await this.node(serverId, "mc.files.delete", { path });
  }

  /** Move a file to another folder of the server, which is made when it isn't there. Never replaces a file on Arcten's own servers. */
  async moveFile(connectionId: string | null, serverId: string, from: string, to: string): Promise<void> {
    if (!connectionId) { await this.node(serverId, "mc.files.rename", { from, to }); return; }
    const folder = to.slice(0, to.lastIndexOf("/")) || "/";
    if (folder !== "/") {
      try {
        await this.runner.listFiles(connectionId, serverId, folder);
      } catch (err) {
        if (!(err instanceof RunnerError) || err.code !== "not_found") throw err;
        await this.runner.makeDirectory(connectionId, serverId, folder);
      }
    }
    await this.runner.moveFile(connectionId, serverId, from, to);
  }

  /** Fetch one file. `maxBytes` refuses a bigger one. With `head`, only that much of its start is sent. */
  async downloadFile(connectionId: string | null, serverId: string, path: string, maxBytes = MAX_PROVIDER_FILE_BYTES, head?: number): Promise<{ size: number; stream: Readable }> {
    if (connectionId) return this.runner.downloadFile(connectionId, serverId, path, maxBytes, head);
    const file = await this.node<{ size: number; base64: string }>(serverId, "mc.files.read", { path, base64: true, maxBytes, ...(head === undefined ? {} : { head }) }, 60, true);
    // An agent from before this version ignores both limits.
    if (file.size > maxBytes) throw new RunnerError("too_large", `File is larger than ${Math.max(1, Math.round(maxBytes / 1024 / 1024))} MiB.`);
    const content = Buffer.from(file.base64, "base64").subarray(0, head);
    return { size: content.length, stream: Readable.from([content]) };
  }

  /** Put a file on the server, replacing one with the same name. */
  async uploadFile(connectionId: string | null, serverId: string, path: string, body: Buffer): Promise<void> {
    if (connectionId) { await this.runner.uploadFile(connectionId, serverId, path, body, body.length); return; }
    if (body.length > MAX_NODE_FILE_BYTES) throw new RunnerError("too_large", "This file is over 48 MiB, the most Arcten puts on its own servers in one go. Upload it with SFTP instead.");
    await this.node(serverId, "mc.files.write", { path, base64: body.toString("base64") }, 60, true);
  }

  /** Have the node do something quick and wait for its answer. `scrub` keeps a file's content out of the database afterwards. */
  private node<T>(serverId: string, kind: string, params: Record<string, unknown>, timeoutS = 20, scrub = false): Promise<T> {
    return this.own(async () => this.nodes.runOp<T>(await this.nodes.byId(serverId), kind, params, null, { timeoutS, scrub }));
  }

  private async own<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof MinecraftError) throw new RunnerError(codeOf(err), err.message);
      if (err instanceof UpstreamUnavailable) throw new RunnerError("provider_error", err.message);
      throw err;
    }
  }
}
