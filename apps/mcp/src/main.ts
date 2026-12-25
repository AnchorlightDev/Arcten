#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const VERSION = "1.2.0";

interface CliConfig { url?: string; token?: string; tokenId?: string }
function readConfig(): CliConfig {
  try {
    const configFile = path.join(homedir(), ".arcten", "config.json");
    const value = JSON.parse(readFileSync(configFile, "utf8")) as CliConfig;
    return value && typeof value === "object" ? value : {};
  } catch { return {}; }
}

function baseUrl(): string {
  return (process.env.ARCTEN_URL ?? readConfig().url ?? "http://localhost:3000").replace(/\/$/, "");
}

function bearerToken(): string | undefined {
  return process.env.ARCTEN_TOKEN ?? readConfig().token;
}

async function api<T>(resource: string, init: RequestInit = {}): Promise<T> {
  const token = bearerToken();
  if (!token) throw new Error("Not authenticated. Set ARCTEN_TOKEN or run `arcten login` first.");
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("accept", "application/json");
  const res = await fetch(`${baseUrl()}/api/v1${resource}`, { ...init, headers });
  const body = await res.json().catch(() => ({})) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  return body;
}

async function getOrganization(orgSlug?: string) {
  const { organizations } = await api<{ organizations: { id: string; slug: string; name: string }[] }>("/auth/me");
  if (orgSlug) {
    const org = organizations.find((o) => o.id === orgSlug || o.slug === orgSlug);
    if (!org) throw new Error(`Organisation "${orgSlug}" not found. Available: ${organizations.map((o) => o.slug).join(", ")}`);
    return org;
  }
  if (organizations.length === 1) return organizations[0]!;
  throw new Error(`Multiple organisations. Specify org: ${organizations.map((o) => o.slug).join(", ")}`);
}

const server = new McpServer({
  name: "arcten",
  version: VERSION,
});

// ── List projects ──────────────────────────────────────────────────────────

server.tool(
  "list_projects",
  "List all projects in the organisation",
  { org: z.string().optional().describe("Organisation slug or ID") },
  async ({ org }) => {
    const o = await getOrganization(org);
    const result = await api<{ items: { id: string; name: string; slug: string; environment: string }[] }>(`/organizations/${o.id}/projects?limit=100`);
    return { content: [{ type: "text" as const, text: JSON.stringify(result.items, null, 2) }] };
  },
);

// ── List services ──────────────────────────────────────────────────────────

server.tool(
  "list_services",
  "List all services, optionally filtered by project",
  {
    org: z.string().optional().describe("Organisation slug or ID"),
    projectId: z.string().optional().describe("Filter by project ID"),
  },
  async ({ org, projectId }) => {
    const o = await getOrganization(org);
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    const result = await api<{ items: { id: string; name: string; slug: string; status: string; kind: string; node: { name: string } | null }[] }>(`/organizations/${o.id}/services${q}`);
    return { content: [{ type: "text" as const, text: JSON.stringify(result.items, null, 2) }] };
  },
);

// ── Service actions ────────────────────────────────────────────────────────

server.tool(
  "service_action",
  "Start, stop, restart, or deploy a service",
  {
    org: z.string().optional().describe("Organisation slug or ID"),
    serviceId: z.string().describe("Service ID"),
    action: z.enum(["start", "stop", "restart", "deploy"]).describe("Action to perform"),
  },
  async ({ org, serviceId, action }) => {
    const o = await getOrganization(org);
    const path = `/organizations/${o.id}/services/${encodeURIComponent(serviceId)}`;
    if (action === "deploy") {
      const result = await api<{ id: string; number: number; status: string }>(`${path}/deployments`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      return { content: [{ type: "text" as const, text: `Deployment ${result.number} queued (${result.id}, ${result.status}).` }] };
    }
    const result = await api<{ operationId: string }>(`${path}/actions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }),
    });
    return { content: [{ type: "text" as const, text: `${action} queued (operation ${result.operationId}).` }] };
  },
);

// ── Service logs ───────────────────────────────────────────────────────────

server.tool(
  "service_logs",
  "Get recent runtime logs from a running service container",
  {
    org: z.string().optional().describe("Organisation slug or ID"),
    serviceId: z.string().describe("Service ID"),
    tail: z.number().min(1).max(2000).default(100).describe("Number of recent log lines"),
  },
  async ({ org, serviceId, tail }) => {
    const o = await getOrganization(org);
    const result = await api<{ container: string | null; lines: { at: string; stream: string; text: string }[] }>(
      `/organizations/${o.id}/services/${encodeURIComponent(serviceId)}/logs?tail=${tail}`,
    );
    if (!result.lines.length) {
      return { content: [{ type: "text" as const, text: result.container ? `No recent logs from ${result.container}.` : "No running container." }] };
    }
    const text = result.lines.map((l) => `${l.at} [${l.stream}] ${l.text}`).join("\n");
    return { content: [{ type: "text" as const, text }] };
  },
);

// ── Search centralized logs ────────────────────────────────────────────────

server.tool(
  "search_logs",
  "Search centralized stored logs across all services with filters",
  {
    org: z.string().optional().describe("Organisation slug or ID"),
    serviceId: z.string().optional().describe("Filter by service ID"),
    level: z.enum(["debug", "info", "warn", "error", "fatal"]).optional().describe("Exact log level"),
    minLevel: z.enum(["debug", "info", "warn", "error", "fatal"]).optional().describe("Minimum severity level"),
    stream: z.enum(["stdout", "stderr"]).optional().describe("Filter by output stream"),
    search: z.string().optional().describe("Text search in log messages"),
    since: z.string().optional().describe("ISO 8601 start time"),
    until: z.string().optional().describe("ISO 8601 end time"),
    limit: z.number().min(1).max(500).default(50).describe("Max entries"),
  },
  async ({ org, serviceId, level, minLevel, stream, search, since, until, limit }) => {
    const o = await getOrganization(org);
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    if (serviceId) params.set("serviceId", serviceId);
    if (level) params.set("level", level);
    if (minLevel) params.set("minLevel", minLevel);
    if (stream) params.set("stream", stream);
    if (search) params.set("search", search);
    if (since) params.set("since", since);
    if (until) params.set("until", until);
    const result = await api<{ items: { occurredAt: string; level: string; stream: string; serviceName: string; message: string; nodeName: string | null }[]; total: number }>(
      `/organizations/${o.id}/logs?${params}`,
    );
    const header = `${result.total} total entries matching query\n\n`;
    const text = result.items.map((e) =>
      `${e.occurredAt} [${e.level.toUpperCase()}] [${e.stream}] ${e.serviceName}${e.nodeName ? ` (${e.nodeName})` : ""}: ${e.message}`
    ).join("\n");
    return { content: [{ type: "text" as const, text: header + (text || "No log entries match the query.") }] };
  },
);

// ── List databases ─────────────────────────────────────────────────────────

server.tool(
  "list_databases",
  "List all managed databases in the organisation",
  { org: z.string().optional().describe("Organisation slug or ID") },
  async ({ org }) => {
    const o = await getOrganization(org);
    const result = await api<{ items: { id: string; name: string; engineName: string; version: string; status: string; node: { name: string } | null; address: string | null }[] }>(
      `/organizations/${o.id}/databases`,
    );
    return { content: [{ type: "text" as const, text: JSON.stringify(result.items, null, 2) }] };
  },
);

// ── Database actions ───────────────────────────────────────────────────────

server.tool(
  "database_action",
  "Start, stop, or restart a managed database",
  {
    org: z.string().optional().describe("Organisation slug or ID"),
    databaseId: z.string().describe("Database ID"),
    action: z.enum(["start", "stop", "restart"]).describe("Action to perform"),
  },
  async ({ org, databaseId, action }) => {
    const o = await getOrganization(org);
    const result = await api<{ operationId: string }>(
      `/organizations/${o.id}/databases/${encodeURIComponent(databaseId)}/actions/${action}`,
      { method: "POST" },
    );
    return { content: [{ type: "text" as const, text: `Database ${action} queued (operation ${result.operationId}).` }] };
  },
);

// ── List alerts ────────────────────────────────────────────────────────────

server.tool(
  "list_alerts",
  "List active, resolved, or all alerts",
  {
    org: z.string().optional().describe("Organisation slug or ID"),
    status: z.enum(["active", "resolved", "all"]).default("active").describe("Alert status filter"),
  },
  async ({ org, status }) => {
    const o = await getOrganization(org);
    const result = await api<{ items: { id: string; kind: string; severity: string; status: string; targetLabel: string; message: string; firstSeenAt: string; lastSeenAt: string }[] }>(
      `/organizations/${o.id}/alerts?status=${encodeURIComponent(status)}`,
    );
    return { content: [{ type: "text" as const, text: JSON.stringify(result.items, null, 2) }] };
  },
);

// ── Alert rules ────────────────────────────────────────────────────────────

server.tool(
  "list_alert_rules",
  "List configured alert rules",
  { org: z.string().optional().describe("Organisation slug or ID") },
  async ({ org }) => {
    const o = await getOrganization(org);
    const result = await api<{ items: { id: string; name: string; enabled: boolean; conditionType: string; targetType: string; targetId: string | null; severity: string; cooldownMinutes: number }[] }>(
      `/organizations/${o.id}/alert-rules`,
    );
    return { content: [{ type: "text" as const, text: JSON.stringify(result.items, null, 2) }] };
  },
);

// ── Audit events ───────────────────────────────────────────────────────────

server.tool(
  "search_audit_events",
  "Search the organisation audit log",
  {
    org: z.string().optional().describe("Organisation slug or ID"),
    action: z.string().optional().describe("Filter by action prefix (e.g. 'service.deploy')"),
    outcome: z.enum(["success", "failure", "denied"]).optional().describe("Filter by outcome"),
    actor: z.string().optional().describe("Filter by actor name (substring)"),
    targetType: z.string().optional().describe("Filter by target type"),
    search: z.string().optional().describe("Text search across actor, action, target"),
    since: z.string().optional().describe("ISO 8601 start time"),
    until: z.string().optional().describe("ISO 8601 end time"),
    limit: z.number().min(1).max(100).default(25).describe("Max entries"),
  },
  async ({ org, action, outcome, actor, targetType, search, since, until, limit }) => {
    const o = await getOrganization(org);
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    if (action) params.set("action", action);
    if (outcome) params.set("outcome", outcome);
    if (actor) params.set("actor", actor);
    if (targetType) params.set("targetType", targetType);
    if (search) params.set("search", search);
    if (since) params.set("since", since);
    if (until) params.set("until", until);
    const result = await api<{ items: { id: string; occurredAt: string; actor: string; action: string; targetType: string; targetId: string | null; outcome: string; ip: string | null }[]; total: number }>(
      `/organizations/${o.id}/audit-events?${params}`,
    );
    const header = `${result.total} total audit events\n\n`;
    const text = result.items.map((e) =>
      `${e.occurredAt} [${e.outcome.toUpperCase()}] ${e.actor}: ${e.action} on ${e.targetType}${e.targetId ? ` (${e.targetId})` : ""}${e.ip ? ` from ${e.ip}` : ""}`
    ).join("\n");
    return { content: [{ type: "text" as const, text: header + (text || "No audit events match the query.") }] };
  },
);

// ── List nodes ─────────────────────────────────────────────────────────────

server.tool(
  "list_nodes",
  "List all nodes in the infrastructure",
  {},
  async () => {
    const result = await api<{ items: { name: string; status: string; publicIp: string | null; roles: string[]; agentVersion: string | null }[] }>("/nodes");
    return { content: [{ type: "text" as const, text: JSON.stringify(result.items, null, 2) }] };
  },
);

// ── Monitoring metrics ─────────────────────────────────────────────────────

server.tool(
  "monitoring_metrics",
  "Get Prometheus-format monitoring metrics for the organisation",
  { org: z.string().optional().describe("Organisation slug or ID") },
  async ({ org }) => {
    const o = await getOrganization(org);
    const token = bearerToken();
    if (!token) throw new Error("Not authenticated.");
    const res = await fetch(`${baseUrl()}/api/v1/organizations/${encodeURIComponent(o.id)}/monitoring/metrics`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/plain" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    return { content: [{ type: "text" as const, text }] };
  },
);

// ── Health check ───────────────────────────────────────────────────────────

server.tool(
  "health_check",
  "Check control plane health status",
  {},
  async () => {
    const url = baseUrl();
    const res = await fetch(`${url}/api/v1/health`);
    const body = await res.json() as { status: string; version: string; checks: Record<string, string> };
    const lines = [
      `Control plane: ${url}`,
      `Version: ${body.version}`,
      `Status: ${body.status}`,
      ...Object.entries(body.checks).map(([k, v]) => `  ${k}: ${v}`),
    ];
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  },
);

// ── Start the server ───────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
