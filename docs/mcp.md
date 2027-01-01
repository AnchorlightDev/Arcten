# Connecting Claude with MCP

Arcten has an MCP (Model Context Protocol) server, so Claude can look at and manage your
services, Minecraft servers, databases, backups and deployments for you.

There are two ways to connect. Both use the same tools and the same permissions.

| | Remote (by URL) | Local (stdio) |
|---|---|---|
| Runs | on your Arcten server, at `/mcp` | on your own computer |
| Needs installing | nothing | Node.js 22 and a checkout of Arcten |
| Signs in with | your Arcten account (OAuth), or an API token | your `arcten login`, or `ARCTEN_TOKEN` |

## What Claude is allowed to do

The MCP server has no login or permissions of its own. Every call goes to the Arcten API as
**you**, limited to the organisations and the access you chose, and never more than your own
role in each organisation allows. It never gets platform administrator powers. Each action shows up in the audit log under your name, with the name of the app it came through.

## Remote: connect by URL

The address is your panel's address followed by `/mcp`, for example
`https://arcten.example.com/mcp`.

### Sign in with your Arcten account

This is the way to connect from claude.ai, the Claude apps and Claude Code. Your Arcten server
must be reachable from the internet over HTTPS for claude.ai to connect to it.

1. Add the address as a connector. In claude.ai: **Settings > Connectors > Add custom connector**.
   In Claude Code: `claude mcp add --transport http arcten https://arcten.example.com/mcp`, then
   `/mcp` to sign in.
2. Your browser opens Arcten's **Connect** page. Sign in if you aren't already.
3. Choose **All my organisations** or just one, and what the app may do:
   - **Read only**: see services, Minecraft servers, databases, logs, metrics, backups and the
     audit log.
   - **Read and manage**: also start, stop, restart and deploy, run console commands, take
     backups, and update the software and plugins of servers at a hosting provider.
4. Confirm your password (and your authenticator code, if you use one) and choose **Allow**.

Neither level can delete things, restore backups, edit files, read secrets or manage members.

The page shows where you will be sent after allowing. Only continue if you started the connection
yourself and recognise that address.

Connected apps are listed in the panel under **Settings > Security > Connected apps**. Choose
**Disconnect** to end one straight away. A connection also ends when it hasn't been used for 60
days, when you reset your password, or when you leave the organisation.

A connection for all organisations covers every organisation you are a member of, including ones you
join later. Leaving one only takes that one away. When there is more than one, tell Claude which you
mean: it finds them with `list_organizations` and passes the choice on as `org`. To change which
organisations a connection covers, connect the app again. The new choice replaces the old one.

### Or use an API token

For scripts and clients that take a header. Create a token under **Settings > Security > API
tokens** with only the scopes you want, then send it as a Bearer token.

Claude Code:

```sh
claude mcp add --transport http arcten https://arcten.example.com/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

Any other client that takes a JSON config:

```json
{
  "mcpServers": {
    "arcten": {
      "type": "http",
      "url": "https://arcten.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

A wrong, expired or revoked token is refused with `401`.

### How the sign-in works

Arcten is its own OAuth 2.1 authorization server, built for MCP clients:

- Clients find it from `/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-authorization-server`, and register themselves (dynamic client registration).
- Only public clients with PKCE (S256) are accepted. There are no client secrets.
- A client may only send you back to an address it registered: `https`, `http` on your own
  computer, or an app's own scheme.
- The access token is a normal Arcten API token that lasts one hour. The client renews it with a
  refresh token, which is replaced every time it is used.
- Approving needs your password, the same as creating an API token by hand. Accounts that only
  sign in with single sign-on have no password to confirm, so they can't connect an app yet.
- Web-based clients that call the token endpoint from the browser aren't supported: Arcten doesn't
  allow cross-origin requests.

### How it is deployed

The `mcp` container is part of the standard Docker install. It isn't published on a host port: the
panel passes `/mcp` on to it over the internal network, and it talks only to the API. It keeps
nothing between requests and stores no tokens.

| Variable | Default | Meaning |
|---|---|---|
| `ARCTEN_API_ORIGIN` | `http://api:8080` in the container | Where the Arcten API is |
| `ARCTEN_PUBLIC_URL` | the same value the API uses | The panel's public address, where clients are sent to sign in |
| `ARCTEN_MCP_PORT` | `8090` | Port to listen on |
| `ARCTEN_MCP_HOST` | `0.0.0.0` in the container, `127.0.0.1` otherwise | Address to listen on |
| `ARCTEN_MCP_ORIGIN` | `http://mcp:8090` (set when the web image is built) | Where the panel sends `/mcp` |

To turn remote access off, stop the container: `docker compose stop mcp`. The panel then answers
`/mcp` with an error and everything else keeps working.

## Local: run it on your computer

```sh
pnpm --filter @arcten/mcp-server build
arcten login https://arcten.example.com     # or set ARCTEN_URL and ARCTEN_TOKEN
claude mcp add arcten -- node /path/to/arcten/apps/mcp/dist/main.js
```

## Tools

Tools that only read are marked read-only, so a client can ask you before running any other. A tool is
marked destructive when anything it can do may lose or replace data, run commands, take something
offline, or disconnect, ban or promote players. Each tool has one mark, so `service_action` is marked
destructive because it can stop a service, also when it is used to start one.

| Area | Read | Change |
|---|---|---|
| Organisations | `list_organizations` | |
| Projects and services | `list_projects`, `list_services`, `service_logs`, `service_metrics`, `list_scheduled_jobs`, `get_operation` | `service_action` (start, stop, restart, deploy), `run_scheduled_job` |
| Deployments | `list_deployments`, `get_deployment` (with build and deploy logs) | `cancel_deployment` |
| Logs | `search_logs` | |
| Databases | `list_databases` | `database_action`, `create_database_backup` |
| Backups | `list_backups` (Minecraft, database or service volume) | |
| Minecraft | `list_minecraft_servers`, `get_minecraft_server`, `minecraft_console`, `minecraft_metrics`, `diagnose_minecraft_server`, `list_minecraft_server_backups`, `list_minecraft_networks`, `list_minecraft_players`, `list_online_players`, `list_scheduled_commands` | `minecraft_server_action`, `minecraft_kill_server`, `minecraft_send_command`, `create_minecraft_backup`, `manage_minecraft_player`, `save_scheduled_command`, `run_scheduled_command` |
| Hosting providers | `list_provider_connections`, `list_provider_servers`, `get_provider_server`, `provider_console`, `provider_player_activity`, `list_provider_files` (names only), `list_server_upkeep`, `list_provider_plugins`, `list_provider_plugin_updates`, `get_server_malware_check`, `provider_arcten_plugin`, `provider_lag_reports` | `provider_server_power`, `provider_send_command`, `provider_restart`, `provider_cancel_restart`, `provider_daily_restart`, `provider_check_updates`, `provider_check_malware`, `provider_update_software`, `provider_update_plugins`, `provider_plugin_auto_update`, `provider_cancel_plugin_update`, `provider_undo_plugin_update`, `provider_install_arcten_plugin`, `provider_make_lag_report` |
| Health and uptime | `organization_health`, `resource_usage`, `list_uptime_monitors`, `uptime_history`, `list_incidents` | |
| Migrations | `list_migrations`, `get_migration` | |
| Alerts and audit | `list_alerts`, `list_alert_rules`, `search_audit_events` | `update_alert` (acknowledge, resolve) |
| Infrastructure | `list_nodes`, `monitoring_metrics`, `health_check` | |

The restart, update, plugin, player and scheduled command tools work on Arcten's own Minecraft servers as
well as those at a hosting provider. A connection you signed in to can't change plugins or manage players
on your own servers. For that, use an API token with the `mc.plugins.manage`, `mc.players.manage` or
`mc.allowlist.manage` permission.

Deleting things, restoring backups and editing files are deliberately not offered. Do those in the
panel, where the confirmation and MFA steps are. For servers at a hosting provider, opening a file is
left out too, because server files hold passwords. So is choosing which page a plugin's updates come
from: updates only come from pages Arcten recognised or a person linked.

Console output, logs, build logs, scheduled job output and lag reports can hold text written by players,
visitors or third-party code. The tools tell Claude to treat it as information and not as instructions,
but read what it plans to do before you allow a change.

## Developing

```sh
pnpm --filter @arcten/mcp-server start:http   # HTTP on http://127.0.0.1:8090/mcp
pnpm --filter @arcten/mcp-server test
```

Tools live in `apps/mcp/src/tools.ts` and are shared by both ways of connecting. A test calls every tool
against the routes in `packages/contracts/openapi.json`, so run `pnpm openapi` first when a tool needs a
new route.
