/**
 * HTTP over a Unix socket. The path is the whole request, matched against a fixed list. The few that
 * need a value (which console lines, the console command, a file's path) take it from the query.
 *
 * Requests carry no body, with one exception: uploading a file sends the file's bytes. Answers are JSON,
 * with one exception: downloading a file sends its bytes back.
 */
import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { RunnerErrorCode, RunnerPowerAction } from "@arcten/core/provider-runner";
import { RunnerFailure } from "./errors.js";
import { UUID, type Shockbyte } from "./shockbyte.js";

const HTTP_STATUS: Record<RunnerErrorCode, number> = {
  bad_request: 400,
  not_signed_in: 401,
  not_found: 404,
  busy: 429,
  provider_error: 502,
  cli_unavailable: 503,
  runner_unavailable: 503,
  timeout: 504,
  too_large: 413,
};

/** Node gives a request five minutes to arrive. An upload over a slow connection may take as long as the caller waits for it. */
const REQUEST_TIMEOUT_MS = 15 * 60_000;

type Log = (entry: Record<string, unknown>) => void;

/** What a request is answered with: JSON, or for a download the file itself. */
type Answer = { action: string; body: unknown } | { action: string; file: string; size: number; done: () => Promise<void> };

export function createRunnerServer(shockbyte: Shockbyte, cliReady: () => boolean, log: Log): Server {
  async function route(method: string, url: URL, req: IncomingMessage): Promise<Answer> {
    if (method === "GET" && url.pathname === "/health") return { action: "health", body: { ok: true, cliReady: cliReady() } };
    const [, provider, connectionId, area, serverId, verb, ...rest] = url.pathname.split("/");
    const notFound = new RunnerFailure("bad_request", "Unknown action.");
    // File actions have one more part than the rest: .../servers/{id}/files/{action}.
    const fileVerb = area === "servers" && verb === "files" && rest.length === 1 ? rest.pop()! : null;
    if (provider !== "shockbyte" || rest.length) throw notFound;
    if (connectionId === undefined && method === "GET") return { action: "connections", body: { connections: await shockbyte.connections() } };
    if (!connectionId || !UUID.test(connectionId)) throw new RunnerFailure("bad_request", "Invalid connection ID.");
    if (serverId !== undefined && !UUID.test(serverId)) throw new RunnerFailure("bad_request", "Invalid server ID.");
    if (fileVerb !== null) return fileRoute(method, connectionId, serverId!, fileVerb, url, req);

    switch (`${method} ${area ?? ""}${serverId ? "/id" : ""}${verb ? `/${verb}` : ""}`) {
      case "DELETE ":
        await shockbyte.remove(connectionId);
        return { action: "remove", body: { ok: true } };
      case "POST login":
        return { action: "login.start", body: await shockbyte.startLogin(connectionId) };
      case "GET login":
        return { action: "login.state", body: shockbyte.loginState(connectionId) };
      case "GET account":
        return { action: "account", body: await shockbyte.account(connectionId) };
      case "GET servers":
        return { action: "servers", body: { servers: await shockbyte.servers(connectionId, url.searchParams.get("details") === "1") } };
      case "GET servers/id":
        return { action: "server", body: await shockbyte.server(connectionId, serverId!) };
      case "POST servers/id/start":
      case "POST servers/id/stop":
      case "POST servers/id/restart":
        await shockbyte.power(connectionId, serverId!, verb as RunnerPowerAction);
        return { action: `power.${verb}`, body: { ok: true } };
      case "GET servers/id/console": {
        const after = url.searchParams.get("after");
        if (after !== null && !/^\d{1,15}$/.test(after)) throw new RunnerFailure("bad_request", "Invalid line number.");
        return { action: "console.history", body: { lines: await shockbyte.consoleHistory(connectionId, serverId!, after === null ? null : Number(after)) } };
      }
      case "POST servers/id/console":
        await shockbyte.consoleSend(connectionId, serverId!, url.searchParams.get("command") ?? "");
        return { action: "console.send", body: { ok: true } };
      case "GET servers/id/software":
        return { action: "software.offered", body: { build: await shockbyte.newestOfferedBuild(connectionId, serverId!) } };
      case "POST servers/id/software":
        await shockbyte.updateSoftware(connectionId, serverId!, url.searchParams.get("to"));
        return { action: "software.update", body: { ok: true } };
      case "GET servers/id/files":
        return { action: "files.list", body: { entries: await shockbyte.listFiles(connectionId, serverId!, url.searchParams.get("path")) } };
      case "DELETE servers/id/files":
        await shockbyte.deleteFile(connectionId, serverId!, url.searchParams.get("path"));
        return { action: "files.delete", body: { ok: true } };
      default:
        throw notFound;
    }
  }

  /** Actions on files, such as /shockbyte/{connection}/servers/{server}/files/content. */
  async function fileRoute(method: string, connectionId: string, serverId: string, verb: string, url: URL, req: IncomingMessage): Promise<Answer> {
    const path = url.searchParams.get("path");
    switch (`${method} ${verb}`) {
      case "POST mkdir":
        await shockbyte.makeDirectory(connectionId, serverId, path);
        return { action: "files.mkdir", body: { ok: true } };
      case "POST move":
        await shockbyte.moveFile(connectionId, serverId, path, url.searchParams.get("to"));
        return { action: "files.move", body: { ok: true } };
      case "GET content": {
        const max = url.searchParams.get("max");
        if (max !== null && !/^\d{1,12}$/.test(max)) throw new RunnerFailure("bad_request", "Invalid size limit.");
        const head = url.searchParams.get("head");
        if (head !== null && !/^\d{1,12}$/.test(head)) throw new RunnerFailure("bad_request", "Invalid length.");
        return { action: "files.download", ...(await shockbyte.downloadFile(connectionId, serverId, path, max === null ? Infinity : Number(max), head === null ? Infinity : Number(head))) };
      }
      case "PUT content": {
        const length = req.headers["content-length"];
        const declared = length !== undefined && /^\d{1,15}$/.test(length) ? Number(length) : null;
        return { action: "files.upload", body: { ok: true, bytes: await shockbyte.uploadFile(connectionId, serverId, path, req, declared) } };
      }
      default:
        throw new RunnerFailure("bad_request", "Unknown action.");
    }
  }

  return createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, (req, res) => {
    const started = Date.now();
    // Only an upload has a body worth reading, and its route reads it. Anything else is thrown away.
    const upload = req.method === "PUT";
    if (!upload) req.resume();
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const method = req.method ?? "";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://runner");
    } catch {
      return reply(400, { error: { code: "bad_request", message: "Invalid request." } });
    }
    route(method, url, req).then(
      (answer) => {
        const { action } = answer;
        if (action !== "health" && action !== "login.state") log({ msg: "done", action, ms: Date.now() - started });
        if ("file" in answer) {
          // A download: send the file, then delete the runner's copy whether or not it all arrived.
          if (res.closed) {
            // Whoever asked has gone, and "close" won't come again.
            void answer.done();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": answer.size });
          if (answer.size === 0) {
            res.end();
            void answer.done();
          } else {
            const stream = createReadStream(answer.file, { start: 0, end: answer.size - 1 });
            const finish = () => { stream.destroy(); void answer.done(); };
            stream.on("error", () => { res.destroy(); finish(); });
            res.on("close", finish);
            stream.pipe(res);
          }
        } else {
          reply(200, answer.body);
        }
      },
      (err: unknown) => {
        // An upload that was refused before its body was read: drop what is still arriving.
        if (upload) req.resume();
        const f = err instanceof RunnerFailure ? err : new RunnerFailure("provider_error", "The provider service hit an unexpected error.");
        reply(HTTP_STATUS[f.code], { error: { code: f.code, message: f.message } });
        // The code only: messages can quote the provider, and paths hold IDs.
        log({ msg: "failed", method, code: f.code, ms: Date.now() - started, ...(f === err ? {} : { error: (err as Error)?.name }) });
      },
    );
  });
}
