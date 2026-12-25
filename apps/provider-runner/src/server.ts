/**
 * HTTP over a Unix socket. Requests carry no body: the path is the whole request, matched against a fixed
 * list. The two that need a value (which console lines, and the console command) take it from the query.
 */
import { createServer, type Server } from "node:http";
import type { RunnerErrorCode, RunnerPowerAction } from "@arcten/core/provider-runner";
import { RunnerFailure } from "./errors.js";
import { UUID, type Shockbyte } from "./shockbyte.js";

const HTTP_STATUS: Record<RunnerErrorCode, number> = {
  bad_request: 400,
  not_signed_in: 401,
  busy: 429,
  provider_error: 502,
  cli_unavailable: 503,
  runner_unavailable: 503,
  timeout: 504,
};

type Log = (entry: Record<string, unknown>) => void;

export function createRunnerServer(shockbyte: Shockbyte, cliReady: () => boolean, log: Log): Server {
  async function route(method: string, url: URL): Promise<{ action: string; body: unknown }> {
    if (method === "GET" && url.pathname === "/health") return { action: "health", body: { ok: true, cliReady: cliReady() } };
    const [, provider, connectionId, area, serverId, verb, ...rest] = url.pathname.split("/");
    const notFound = new RunnerFailure("bad_request", "Unknown action.");
    if (provider !== "shockbyte" || rest.length) throw notFound;
    if (connectionId === undefined && method === "GET") return { action: "connections", body: { connections: await shockbyte.connections() } };
    if (!connectionId || !UUID.test(connectionId)) throw new RunnerFailure("bad_request", "Invalid connection ID.");
    if (serverId !== undefined && !UUID.test(serverId)) throw new RunnerFailure("bad_request", "Invalid server ID.");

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
      default:
        throw notFound;
    }
  }

  return createServer((req, res) => {
    const started = Date.now();
    req.resume();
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
    route(method, url).then(
      ({ action, body }) => {
        reply(200, body);
        if (action !== "health" && action !== "login.state") log({ msg: "done", action, ms: Date.now() - started });
      },
      (err: unknown) => {
        const f = err instanceof RunnerFailure ? err : new RunnerFailure("provider_error", "The provider service hit an unexpected error.");
        reply(HTTP_STATUS[f.code], { error: { code: f.code, message: f.message } });
        // The code only: messages can quote the provider, and paths hold IDs.
        log({ msg: "failed", method, code: f.code, ms: Date.now() - started, ...(f === err ? {} : { error: (err as Error)?.name }) });
      },
    );
  });
}
