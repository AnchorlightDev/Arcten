#!/usr/bin/env node
/**
 * The Arcten MCP server over HTTP, so a client can connect by URL with nothing to install.
 *
 * It holds no login of its own. Every request must carry an Arcten API token as a Bearer token, and
 * the tools call the Arcten API with that same token, so a caller can do exactly what the token
 * allows and nothing more. No state is kept between requests: each one gets a fresh server.
 *
 * The token is either an API token made in the panel, or one a client got by signing in with OAuth.
 * For OAuth this server only points the way (see protectedResourceMetadata). The panel and the API
 * do the signing in.
 *
 * Environment:
 *   ARCTEN_API_ORIGIN  where the Arcten API is (default http://localhost:8080)
 *   ARCTEN_MCP_PORT    port to listen on (default 8090)
 *   ARCTEN_MCP_HOST    address to listen on (default 127.0.0.1; the container sets 0.0.0.0)
 *   ARCTEN_PUBLIC_URL  the panel's public address, e.g. https://arcten.example.com. Clients that sign
 *                      in with OAuth are pointed there. Without it the address is taken from the request.
 */
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { createApiClient, ApiError, type ApiContext } from "./api.js";
import { createArctenServer, VERSION } from "./tools.js";

/** Tool calls are small. Anything bigger than this is refused before it is read into memory. */
const MAX_BODY_BYTES = 1024 * 1024;

export interface HttpOptions {
  /** Where the Arcten API is, without a trailing slash. */
  apiOrigin: string;
  /** The panel's public address, without a trailing slash. Worked out from each request when not set. */
  publicUrl?: string;
}

/** The address people use to reach the panel, which is where this server is reached too. */
function publicUrl(req: IncomingMessage, options: HttpOptions): string {
  if (options.publicUrl) return options.publicUrl;
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim();
  const host = first(req.headers["x-forwarded-host"]) ?? req.headers.host ?? "localhost";
  const proto = first(req.headers["x-forwarded-proto"]) ?? (/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https");
  return `${proto}://${host}`;
}

/**
 * Tells a client that has no token where to get one (RFC 9728). Arcten's panel is the OAuth
 * authorization server: the client registers there and sends the person to its consent page.
 */
function protectedResourceMetadata(base: string) {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["arcten:read", "arcten:manage"],
    bearer_methods_supported: ["header"],
    resource_name: "Arcten",
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

/** A JSON-RPC error that isn't about one particular request. */
function sendRpcError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, "The request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "The request body is not valid JSON.");
  }
}

/**
 * Tokens that the API accepted a moment ago, by their hash, with the time until which that still
 * counts. It saves asking the API twice for every tool call. The API checks the token again on the
 * tool's own call, so a revoked token can never do anything: at worst the client learns 30 seconds
 * late that it needs a new one.
 */
const TOKEN_OK_MS = 30_000;
const recentlyAccepted = new Map<string, number>();

/** Is this token one the API accepts right now? Throws when the API can't be reached. */
async function tokenAccepted(context: ApiContext, token: string): Promise<boolean> {
  const key = createHash("sha256").update(token).digest("base64");
  const now = Date.now();
  if ((recentlyAccepted.get(key) ?? 0) > now) return true;
  try {
    await createApiClient(context).json("/auth/me");
  } catch (error) {
    recentlyAccepted.delete(key);
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return false;
    throw error;
  }
  if (recentlyAccepted.size >= 1000) for (const [k, until] of recentlyAccepted) if (until <= now || recentlyAccepted.size >= 1000) recentlyAccepted.delete(k);
  recentlyAccepted.set(key, now + TOKEN_OK_MS);
  return true;
}

async function handleMcp(req: IncomingMessage, res: ServerResponse, options: HttpOptions) {
  // Nothing is kept between requests, so there is no stream to open (GET) or session to end (DELETE).
  if (req.method !== "POST") {
    return sendRpcError(res, 405, "Method not allowed. Send MCP requests with POST.", { allow: "POST" });
  }

  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  // The challenge points an OAuth client at the metadata above. A client with an API token ignores it.
  const challenge = { "www-authenticate": `Bearer realm="Arcten", resource_metadata="${publicUrl(req, options)}/.well-known/oauth-protected-resource/mcp"` };
  // An OAuth client reads `invalid_token` as "refresh the access token and try again".
  const invalidToken = { "www-authenticate": `${challenge["www-authenticate"]}, error="invalid_token"` };
  if (!token) return sendRpcError(res, 401, "Sign in to Arcten, or send an Arcten API token as a Bearer token.", challenge);

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return sendRpcError(res, error instanceof ApiError ? error.status : 400, error instanceof Error ? error.message : "Bad request");
  }

  // Pass the caller's address on, so the API's audit log and rate limit see the person and not this server.
  const forwardedFor = [req.headers["x-forwarded-for"], req.socket.remoteAddress].flat().filter(Boolean).join(", ");
  const context = { baseUrl: options.apiOrigin, token: () => token, headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : undefined };

  // Check the token before doing anything. A token that has expired must be answered with 401 and
  // not with a failed tool call: that is how a client that signed in with OAuth knows to refresh it.
  try {
    if (!(await tokenAccepted(context, token))) {
      return sendRpcError(res, 401, "The Arcten token is not valid, has expired, or was revoked.", invalidToken);
    }
  } catch {
    return sendRpcError(res, 502, "The Arcten API can't be reached right now.");
  }

  const server = createArctenServer(context);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

export function createHttpServer(options: HttpOptions): Server {
  return createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/health" && req.method === "GET") return sendJson(res, 200, { status: "ok", version: VERSION });
    if (path === "/.well-known/oauth-protected-resource" && req.method === "GET") {
      return sendJson(res, 200, protectedResourceMetadata(publicUrl(req, options)), { "cache-control": "public, max-age=300" });
    }
    if (path !== "/mcp") return sendJson(res, 404, { error: { message: "Not found" } });
    handleMcp(req, res, options).catch((error) => {
      console.error("MCP request failed:", error instanceof Error ? error.message : error);
      if (!res.headersSent) sendRpcError(res, 500, "Internal server error");
      else res.end();
    });
  });
}

// Start listening when this file is run directly (not when a test imports it).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const apiOrigin = (process.env.ARCTEN_API_ORIGIN ?? "http://localhost:8080").replace(/\/$/, "");
  const port = Number(process.env.ARCTEN_MCP_PORT ?? 8090);
  const host = process.env.ARCTEN_MCP_HOST ?? "127.0.0.1";
  const httpServer = createHttpServer({ apiOrigin, publicUrl: process.env.ARCTEN_PUBLIC_URL?.replace(/\/$/, "") || undefined });
  httpServer.listen(port, host, () => console.log(`Arcten MCP server ${VERSION} listening on http://${host}:${port}/mcp (API: ${apiOrigin})`));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => httpServer.close(() => process.exit(0)));
}
