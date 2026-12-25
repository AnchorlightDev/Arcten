/**
 * The Arcten MCP server and its tools. Both ways of running it (stdio in main.ts, HTTP in http.ts)
 * build the server here, so they always offer the same tools.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createApiClient, post, type ApiContext } from "./api.js";

export const VERSION = "1.3.0";

/**
 * What a tool does to the platform. Clients use this to decide when to ask the person first.
 * - read: only looks things up
 * - write: changes something that can be put back (start, restart, take a backup)
 * - destructive: can lose data or interrupt players (kill a server, cancel a deployment)
 */
type ToolKind = "read" | "write" | "destructive";

const LEVELS = ["debug", "info", "warn", "error", "fatal"] as const;
const org = z.string().optional().describe("Organisation slug or ID. Only needed when the token can see more than one.");
const id = (what: string) => z.string().min(1).describe(`${what} ID`);
const enc = encodeURIComponent;

/** Build a query string from the values that are set. */
function query(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined && value !== "") params.set(key, String(value));
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function createArctenServer(ctx: ApiContext): McpServer {
  const api = createApiClient(ctx);
  const server = new McpServer({ name: "arcten", version: VERSION });

  /** Register a tool. `run` returns the text to show, or a value that is shown as JSON. */
  function tool<S extends z.ZodRawShape>(
    name: string, kind: ToolKind, description: string, shape: S,
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ) {
    server.registerTool(name, {
      description,
      inputSchema: shape,
      annotations: { readOnlyHint: kind === "read", destructiveHint: kind === "destructive", openWorldHint: false },
    }, (async (args: z.infer<z.ZodObject<S>>) => {
      try {
        const result = await run(args);
        const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
      }
    }) as never);
  }

  /** The API path of an organisation, e.g. `/organizations/abc`. */
  const orgPath = async (slug?: string) => `/organizations/${enc((await api.organization(slug)).id)}`;

  // ── Projects and services ────────────────────────────────────────────────

  tool("list_projects", "read", "List all projects in the organisation", { org }, async ({ org }) => {
    const result = await api.json<{ items: unknown[] }>(`${await orgPath(org)}/projects?limit=100`);
    return result.items;
  });

  tool("list_services", "read", "List all services, optionally filtered by project",
    { org, projectId: z.string().optional().describe("Filter by project ID") },
    async ({ org, projectId }) => {
      const result = await api.json<{ items: unknown[] }>(`${await orgPath(org)}/services${query({ projectId })}`);
      return result.items;
    });

  tool("service_action", "write", "Start, stop, restart, or deploy a service",
    { org, serviceId: id("Service"), action: z.enum(["start", "stop", "restart", "deploy"]).describe("Action to perform") },
    async ({ org, serviceId, action }) => {
      const service = `${await orgPath(org)}/services/${enc(serviceId)}`;
      if (action === "deploy") {
        const result = await api.json<{ id: string; number: number; status: string }>(`${service}/deployments`, post());
        return `Deployment ${result.number} queued (${result.id}, ${result.status}).`;
      }
      const result = await api.json<{ operationId: string }>(`${service}/actions`, post({ action }));
      return `${action} queued (operation ${result.operationId}).`;
    });

  tool("service_logs", "read", "Get recent runtime logs from a running service container",
    { org, serviceId: id("Service"), tail: z.number().int().min(1).max(2000).default(100).describe("Number of recent log lines") },
    async ({ org, serviceId, tail }) => {
      const result = await api.json<{ container: string | null; lines: { at: string; stream: string; text: string }[] }>(
        `${await orgPath(org)}/services/${enc(serviceId)}/logs${query({ tail })}`);
      if (!result.lines.length) return result.container ? `No recent logs from ${result.container}.` : "No running container.";
      return result.lines.map((l) => `${l.at} [${l.stream}] ${l.text}`).join("\n");
    });

  // ── Deployments ──────────────────────────────────────────────────────────

  tool("list_deployments", "read", "List recent deployments, across all services or for one service",
    { org, serviceId: z.string().optional().describe("Only this service's deployments"), limit: z.number().int().min(1).max(100).default(20).describe("Max entries") },
    async ({ org, serviceId, limit }) => {
      const base = await orgPath(org);
      const path = serviceId ? `${base}/services/${enc(serviceId)}/deployments` : `${base}/deployments`;
      const result = await api.json<{ items: Record<string, unknown>[] }>(`${path}${query({ limit })}`);
      // The pipeline steps are long and get_deployment shows them, so leave them out of the list.
      return result.items.map(({ pipeline: _pipeline, ...deployment }) => deployment);
    });

  tool("get_deployment", "read", "Get one deployment with its pipeline steps and its build and deploy logs",
    { org, serviceId: id("Service"), deploymentId: id("Deployment"), tail: z.number().int().min(1).max(2000).default(200).describe("Number of recent lines to show from each log") },
    async ({ org, serviceId, deploymentId, tail }) => {
      type Line = { at: string; line: string };
      const result = await api.json<{ deployment: unknown; logs: { build: Line[]; deploy: Line[] } }>(
        `${await orgPath(org)}/services/${enc(serviceId)}/deployments/${enc(deploymentId)}`);
      const show = (lines: Line[]) => lines.slice(-tail).map((l) => l.line).join("\n") || "(empty)";
      return `${JSON.stringify(result.deployment, null, 2)}\n\n── Build log ──\n${show(result.logs.build)}\n\n── Deploy log ──\n${show(result.logs.deploy)}`;
    });

  tool("cancel_deployment", "destructive", "Cancel a queued or building deployment. A deployment that is already switching traffic finishes safely.",
    { org, serviceId: id("Service"), deploymentId: id("Deployment") },
    async ({ org, serviceId, deploymentId }) => {
      const result = await api.json<{ number: number; status: string }>(
        `${await orgPath(org)}/services/${enc(serviceId)}/deployments/${enc(deploymentId)}/cancel`, { method: "POST" });
      return `Deployment ${result.number} is now ${result.status}.`;
    });

  // ── Logs ─────────────────────────────────────────────────────────────────

  tool("search_logs", "read", "Search centralized stored logs across all services with filters",
    {
      org,
      serviceId: z.string().optional().describe("Filter by service ID"),
      level: z.enum(LEVELS).optional().describe("Exact log level"),
      minLevel: z.enum(LEVELS).optional().describe("Minimum severity level"),
      stream: z.enum(["stdout", "stderr"]).optional().describe("Filter by output stream"),
      search: z.string().optional().describe("Text search in log messages"),
      since: z.string().optional().describe("ISO 8601 start time"),
      until: z.string().optional().describe("ISO 8601 end time"),
      limit: z.number().int().min(1).max(500).default(50).describe("Max entries"),
    },
    async ({ org, ...filters }) => {
      const result = await api.json<{ items: { occurredAt: string; level: string; stream: string; serviceName: string; message: string; nodeName: string | null }[]; total: number }>(
        `${await orgPath(org)}/logs${query(filters)}`);
      const text = result.items.map((e) =>
        `${e.occurredAt} [${e.level.toUpperCase()}] [${e.stream}] ${e.serviceName}${e.nodeName ? ` (${e.nodeName})` : ""}: ${e.message}`).join("\n");
      return `${result.total} total entries matching query\n\n${text || "No log entries match the query."}`;
    });

  // ── Databases ────────────────────────────────────────────────────────────

  tool("list_databases", "read", "List all managed databases in the organisation", { org }, async ({ org }) => {
    const result = await api.json<{ items: unknown[] }>(`${await orgPath(org)}/databases`);
    return result.items;
  });

  tool("database_action", "write", "Start, stop, or restart a managed database",
    { org, databaseId: id("Database"), action: z.enum(["start", "stop", "restart"]).describe("Action to perform") },
    async ({ org, databaseId, action }) => {
      const result = await api.json<{ operationId: string }>(
        `${await orgPath(org)}/databases/${enc(databaseId)}/actions/${action}`, { method: "POST" });
      return `Database ${action} queued (operation ${result.operationId}).`;
    });

  tool("create_database_backup", "write", "Take an off-node backup of a managed database now. Needs backup storage to be set up.",
    { org, databaseId: id("Database") },
    async ({ org, databaseId }) => {
      const result = await api.json<{ id: string; status: string }>(`${await orgPath(org)}/databases/${enc(databaseId)}/backups`, { method: "POST" });
      return `Database backup ${result.id} started (${result.status}).`;
    });

  // ── Backups ──────────────────────────────────────────────────────────────

  tool("list_backups", "read", "List the off-node backups that can be used for recovery: Minecraft servers, databases, or service volumes",
    { org, kind: z.enum(["minecraft", "database", "service-volume"]).describe("Which kind of backup to list") },
    async ({ org, kind }) => {
      const result = await api.json<{ items: unknown[] }>(`${await orgPath(org)}/${kind}-backups`);
      return result.items;
    });

  // ── Minecraft servers ────────────────────────────────────────────────────

  tool("list_minecraft_servers", "read", "List Minecraft servers and proxies with their status, address, version and player counts",
    { org, projectId: z.string().optional().describe("Filter by project ID") },
    async ({ org, projectId }) => {
      const result = await api.json<{ items: Record<string, unknown>[] }>(`${await orgPath(org)}/minecraft/servers${query({ projectId })}`);
      // server.properties is long; get_minecraft_server shows it.
      return result.items.map(({ properties: _properties, jvmExtraArgs: _jvm, ...server }) => server);
    });

  tool("get_minecraft_server", "read", "Get one Minecraft server in full, including its server.properties settings",
    { org, serverId: id("Minecraft server") },
    async ({ org, serverId }) => api.json(`${await orgPath(org)}/minecraft/servers/${enc(serverId)}`));

  tool("minecraft_server_action", "write",
    "Start, stop (saves the world first), restart, or apply (recreate with the current settings and start) a Minecraft server. Stop and restart disconnect players.",
    { org, serverId: id("Minecraft server"), action: z.enum(["start", "stop", "restart", "apply"]).describe("Action to perform") },
    async ({ org, serverId, action }) => {
      const result = await api.json<{ name: string; status: string; pendingAction: string | null }>(
        `${await orgPath(org)}/minecraft/servers/${enc(serverId)}/actions/${action}`, { method: "POST" });
      return `${action} queued for ${result.name} (status ${result.status}${result.pendingAction ? `, pending ${result.pendingAction}` : ""}).`;
    });

  tool("minecraft_kill_server", "destructive",
    "Force a Minecraft server to stop without saving. Anything since the last save is lost, so use this only when a normal stop doesn't work.",
    { org, serverId: id("Minecraft server") },
    async ({ org, serverId }) => {
      const result = await api.json<{ name: string; status: string }>(
        `${await orgPath(org)}/minecraft/servers/${enc(serverId)}/actions/kill`, { method: "POST" });
      return `Kill queued for ${result.name} (status ${result.status}).`;
    });

  tool("minecraft_console", "read", "Read a Minecraft server's console output. Pass the returned nextSeq as `after` to read only newer lines.",
    {
      org, serverId: id("Minecraft server"),
      after: z.number().int().min(0).optional().describe("Only lines after this sequence number"),
      limit: z.number().int().min(1).max(1000).default(200).describe("Max lines"),
    },
    async ({ org, serverId, after, limit }) => {
      const result = await api.json<{ lines: { seq: number; at: string; stream: string; text: string }[]; nextSeq: number }>(
        `${await orgPath(org)}/minecraft/servers/${enc(serverId)}/console${query({ after, limit })}`);
      const text = result.lines.map((l) => `${l.at} ${l.text}`).join("\n");
      return `${text || "No console output."}\n\nnextSeq: ${result.nextSeq}`;
    });

  tool("minecraft_send_command", "destructive",
    "Send a command to a running Minecraft server's console, as if typed there (for example `say hello` or `whitelist add Steve`). It runs with full operator rights and is written to the audit log.",
    { org, serverId: id("Minecraft server"), command: z.string().min(1).max(1000).describe("The console command, without a leading slash") },
    async ({ org, serverId, command }) => {
      const result = await api.json<{ sent: boolean }>(`${await orgPath(org)}/minecraft/servers/${enc(serverId)}/console`, post({ command }));
      return result.sent ? "Command sent. Read the console to see its output." : "The command was not sent. The server may not be running.";
    });

  tool("minecraft_metrics", "read", "Get a Minecraft server's recent players, CPU, memory, TPS and tick time (MSPT), kept for 24 hours",
    { org, serverId: id("Minecraft server"), minutes: z.number().int().min(1).max(1440).default(60).describe("How far back to look") },
    async ({ org, serverId, minutes }) => {
      const result = await api.json<{ points: Record<string, unknown>[]; dataUsage: { byteLimit: number; inodeLimit: number; points: unknown[] } }>(
        `${await orgPath(org)}/minecraft/servers/${enc(serverId)}/metrics${query({ minutes })}`);
      // Keep the answer short: at most 60 evenly spaced points, and only the newest disk reading.
      const step = Math.max(1, Math.ceil(result.points.length / 60));
      const points = result.points.filter((_, index) => index % step === 0 || index === result.points.length - 1);
      return { points, dataUsage: { byteLimit: result.dataUsage.byteLimit, inodeLimit: result.dataUsage.inodeLimit, latest: result.dataUsage.points.at(-1) ?? null } };
    });

  tool("list_minecraft_server_backups", "read", "List one Minecraft server's backups, its backup schedule and its last restore",
    { org, serverId: id("Minecraft server") },
    async ({ org, serverId }) => api.json(`${await orgPath(org)}/minecraft/servers/${enc(serverId)}/backups`));

  tool("create_minecraft_backup", "write", "Take a backup of a Minecraft server now. A running server keeps running while its world is saved.",
    { org, serverId: id("Minecraft server"), note: z.string().max(200).optional().describe("A short note to remember why the backup was taken") },
    async ({ org, serverId, note }) => {
      const result = await api.json<{ id: string; status: string }>(
        `${await orgPath(org)}/minecraft/servers/${enc(serverId)}/backups`, post(note ? { note } : {}));
      return `Backup ${result.id} started (${result.status}).`;
    });

  tool("list_minecraft_networks", "read", "List Minecraft networks: a Velocity proxy with the backend servers behind it", { org }, async ({ org }) => {
    const result = await api.json<{ items: unknown[] }>(`${await orgPath(org)}/minecraft/networks`);
    return result.items;
  });

  // ── External hosting providers ───────────────────────────────────────────

  tool("list_provider_connections", "read", "List connected external hosting provider accounts (such as Shockbyte) and whether each is signed in",
    { org }, async ({ org }) => api.json(`${await orgPath(org)}/providers/connections`));

  tool("list_provider_servers", "read", "List servers hosted at an external provider, with status, address and player counts",
    { org, connectionId: z.string().optional().describe("Only servers from this provider connection") },
    async ({ org, connectionId }) => api.json(`${await orgPath(org)}/providers/servers${query({ connectionId })}`));

  tool("provider_server_power", "write", "Start, stop, or restart a server hosted at an external provider. Stop and restart disconnect players.",
    { org, bindingId: id("External server (the `id` from list_provider_servers)"), action: z.enum(["start", "stop", "restart"]).describe("Action to perform") },
    async ({ org, bindingId, action }) => {
      const result = await api.json<{ success: boolean; error: string | null }>(
        `${await orgPath(org)}/providers/servers/${enc(bindingId)}/power`, post({ action }));
      if (!result.success) throw new Error(result.error ?? `The provider did not accept the ${action}.`);
      return `${action} sent to the provider.`;
    });

  // ── Alerts and audit ─────────────────────────────────────────────────────

  tool("list_alerts", "read", "List active, resolved, or all alerts",
    { org, status: z.enum(["active", "resolved", "all"]).default("active").describe("Alert status filter") },
    async ({ org, status }) => {
      const result = await api.json<{ items: unknown[] }>(`${await orgPath(org)}/alerts${query({ status })}`);
      return result.items;
    });

  tool("list_alert_rules", "read", "List configured alert rules", { org }, async ({ org }) => {
    const result = await api.json<{ items: unknown[] }>(`${await orgPath(org)}/alert-rules`);
    return result.items;
  });

  tool("search_audit_events", "read", "Search the organisation audit log",
    {
      org,
      action: z.string().optional().describe("Filter by action prefix (e.g. 'service.deploy')"),
      outcome: z.enum(["success", "failure", "denied"]).optional().describe("Filter by outcome"),
      actor: z.string().optional().describe("Filter by actor name (substring)"),
      targetType: z.string().optional().describe("Filter by target type"),
      search: z.string().optional().describe("Text search across actor, action, target"),
      since: z.string().optional().describe("ISO 8601 start time"),
      until: z.string().optional().describe("ISO 8601 end time"),
      limit: z.number().int().min(1).max(100).default(25).describe("Max entries"),
    },
    async ({ org, ...filters }) => {
      const result = await api.json<{ items: { occurredAt: string; actor: string; action: string; targetType: string; targetId: string | null; outcome: string; ip: string | null }[]; total: number }>(
        `${await orgPath(org)}/audit-events${query(filters)}`);
      const text = result.items.map((e) =>
        `${e.occurredAt} [${e.outcome.toUpperCase()}] ${e.actor}: ${e.action} on ${e.targetType}${e.targetId ? ` (${e.targetId})` : ""}${e.ip ? ` from ${e.ip}` : ""}`).join("\n");
      return `${result.total} total audit events\n\n${text || "No audit events match the query."}`;
    });

  // ── Infrastructure ───────────────────────────────────────────────────────

  tool("list_nodes", "read", "List all nodes in the infrastructure", {}, async () => {
    const result = await api.json<{ items: unknown[] }>("/nodes");
    return result.items;
  });

  tool("monitoring_metrics", "read", "Get Prometheus-format monitoring metrics for the organisation", { org },
    async ({ org }) => api.text(`${await orgPath(org)}/monitoring/metrics`));

  tool("health_check", "read", "Check control plane health status", {}, async () => {
    const res = await fetch(`${api.baseUrl}/api/v1/health`);
    const body = await res.json() as { status: string; version: string; checks?: Record<string, string> };
    return [`Version: ${body.version}`, `Status: ${body.status}`, ...Object.entries(body.checks ?? {}).map(([k, v]) => `  ${k}: ${v}`)].join("\n");
  });

  return server;
}
