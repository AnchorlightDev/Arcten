/**
 * A small client for the Arcten API. Every MCP connection gets its own client, so a token is only
 * ever used for the person who sent it.
 */

export interface ApiContext {
  /** Where the Arcten API is, without a trailing slash, e.g. `http://api:8080`. */
  baseUrl: string;
  /** Looked up on every call, so the stdio server notices a new `arcten login` without a restart. */
  token: () => string | undefined;
  /** Extra headers for every API call. The HTTP server uses this to pass on the caller's address. */
  headers?: Record<string, string>;
}

export interface Organization { id: string; slug: string; name: string }

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface ApiClient {
  baseUrl: string;
  /** Call a JSON endpoint under `/api/v1`. */
  json<T>(resource: string, init?: RequestInit): Promise<T>;
  /** Call an endpoint under `/api/v1` that answers with plain text. */
  text(resource: string): Promise<string>;
  /** Work out which organisation a tool call is for. */
  organization(orgSlug?: string): Promise<Organization>;
}

export function createApiClient(ctx: ApiContext): ApiClient {
  async function send(resource: string, accept: string, init: RequestInit = {}): Promise<Response> {
    const token = ctx.token();
    if (!token) throw new ApiError(401, "Not authenticated. Set ARCTEN_TOKEN or run `arcten login` first.");
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(ctx.headers ?? {})) headers.set(name, value);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", accept);
    return fetch(`${ctx.baseUrl}/api/v1${resource}`, { ...init, headers });
  }

  async function json<T>(resource: string, init: RequestInit = {}): Promise<T> {
    const res = await send(resource, "application/json", init);
    const body = await res.json().catch(() => ({})) as T & { error?: { message?: string } };
    if (!res.ok) throw new ApiError(res.status, body?.error?.message ?? `HTTP ${res.status}`);
    return body;
  }

  async function text(resource: string): Promise<string> {
    const res = await send(resource, "text/plain");
    if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
    return res.text();
  }

  async function organization(orgSlug?: string): Promise<Organization> {
    const { organizations } = await json<{ organizations: Organization[] }>("/auth/me");
    if (orgSlug) {
      const org = organizations.find((o) => o.id === orgSlug || o.slug === orgSlug);
      if (!org) throw new Error(`Organisation "${orgSlug}" not found. Available: ${organizations.map((o) => o.slug).join(", ")}`);
      return org;
    }
    if (organizations.length === 1) return organizations[0]!;
    if (organizations.length === 0) throw new Error("This token has no organisation.");
    throw new Error(`Multiple organisations. Specify org: ${organizations.map((o) => o.slug).join(", ")}`);
  }

  return { baseUrl: ctx.baseUrl, json, text, organization };
}

/** Send a JSON body, with a POST unless another method is named. */
export function post(body: unknown = {}, method: "POST" | "PUT" = "POST"): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}
