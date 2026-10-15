/**
 * Typed Lodestar API client. Types are generated from packages/contracts/openapi.json
 * (run `pnpm openapi` at the repo root) — never hand-written.
 */
import createClient from "openapi-fetch";
import type { components, paths } from "./schema.js";

export type { paths, components };
export type Schemas = components["schemas"];

export interface ApiErrorBody {
  error: { code: string; message: string; correlationId: string; details?: { field: string; message: string }[] };
}

export class LodestarApiError extends Error {
  constructor(
    public status: number,
    public body: ApiErrorBody["error"],
  ) {
    super(body.message);
  }
  fieldErrors(): Record<string, string> {
    return Object.fromEntries((this.body.details ?? []).map((d) => [d.field, d.message]));
  }
}

export function createLodestarClient(baseUrl = "") {
  const client = createClient<paths>({ baseUrl, credentials: "include" });
  client.use({
    onRequest({ request }) {
      // Required by the API on every state-changing request (CSRF defence).
      if (request.method !== "GET") request.headers.set("x-lodestar-csrf", "1");
      return request;
    },
  });
  return client;
}

/** Unwraps an openapi-fetch result, throwing a typed error for non-2xx responses. */
export async function unwrap<T>(p: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const { data, error, response } = await p;
  if (!response.ok) {
    const body = (error as ApiErrorBody | undefined)?.error ?? {
      code: "network",
      message: `Request failed (${response.status})`,
      correlationId: response.headers.get("x-correlation-id") ?? "",
    };
    throw new LodestarApiError(response.status, body);
  }
  return data as T;
}
