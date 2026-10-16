# Configuration reference

## API (`apps/api`)

| Variable | Default | Notes |
|---|---|---|
| `ARCTEN_ENV` | `development` | `development` or `production`. Production enforces secure cookies and rejects dev DB credentials. |
| `ARCTEN_DATABASE_URL` | — (required) | PostgreSQL connection URL |
| `ARCTEN_REDIS_URL` | `redis://localhost:6379/0` | Rate limiting and leases. If unavailable, the API runs degraded. |
| `ARCTEN_PUBLIC_URL` | `http://localhost:3000` | Exact panel origin. Used for the Origin check and invite links. |
| `ARCTEN_API_HOST` / `ARCTEN_API_PORT` | `0.0.0.0` / `8080` | |
| `ARCTEN_COOKIE_SECURE` | `true` in production | |
| `ARCTEN_MIGRATIONS_DIR` | repo `database/migrations` | `/app/migrations` in the image |
| `ARCTEN_SESSION_TTL_MS` | 12 h | |
| `ARCTEN_BOOTSTRAP_TTL_MS` | 24 h | |
| `ARCTEN_INVITE_TTL_MS` | 7 days | |
| `ARCTEN_LOGIN_RATE_LIMIT` | `10` | Attempts per IP per minute (login and setup) |
| `ARCTEN_LOCKOUT_ATTEMPTS` / `ARCTEN_LOCKOUT_MS` | `8` / 15 min | Per-account lockout |
| `ARCTEN_LOG_LEVEL` | `info` | Pino level. Cookies and auth headers are redacted. |
| `ARCTEN_MASTER_KEY` | — (required in production) | 32 bytes, base64 (`openssl rand -base64 32`). Encrypts platform secrets such as the internal CA key. **Back it up.** Losing it means re-enrolling every node. Development generates one in `ARCTEN_DATA_DIR`. |
| `ARCTEN_DATA_DIR` | repo `.arcten/` | Development only: where the generated dev master key lives |
| `ARCTEN_AGENT_GATEWAY_PORT` | `8443` | gRPC + mutual TLS listener for agents |
| `ARCTEN_AGENT_GATEWAY_ADDRESS` | `localhost:8443` | `host:port` **nodes** dial. Also added to the gateway certificate's names. |
| `ARCTEN_AGENT_GATEWAY_NAMES` | — | Extra DNS names/IPs for the gateway certificate, comma-separated |
| `ARCTEN_NODE_CERT_TTL_MS` | 30 days | Node certificate lifetime; agents rotate at 2/3 |
| `ARCTEN_ENROLL_TTL_MS` | 1 hour | Enrollment token lifetime |
| `ARCTEN_HEARTBEAT_INTERVAL_S` | `10` | Agent heartbeat period; nodes silent for 45 s are marked offline |
| `ARCTEN_IMAGE_REGISTRY` | — | Optional OCI registry host (for example `registry.example.com:5000`), without scheme or path. Enables pushes of newly built service images and pulls by immutable digest on any node. |
| `ARCTEN_IMAGE_REGISTRY_NAMESPACE` | `arcten` | Optional lowercase repository path prefix in the registry. |
| `ARCTEN_IMAGE_REGISTRY_USERNAME` / `ARCTEN_IMAGE_REGISTRY_PASSWORD` | — | Optional registry credentials. Set both or neither. Credentials are read by the API and injected only into build/deploy operations over agent mutual TLS; prebuilt images receive them only when their registry host matches `ARCTEN_IMAGE_REGISTRY`. They are not written to PostgreSQL. |
| `ARCTEN_SHARED_INGRESS_IP` | — | Stable public IPv4 for the control-plane Traefik ingress. Service DNS A records point here; only use service failover when all domains route through this address. |
| `ARCTEN_INGRESS_SOURCE_IP` | — | Public IPv4 source address the web nodes see for control-plane ingress traffic. Node firewall attestations are bound to this address; changing it requires updating node firewall rules and re-attesting. |
| `ARCTEN_INGRESS_ACME_EMAIL` | — | Required by the Docker Compose ingress for HTTP-01 HTTPS certificates on ports 80/443. |
| `ARCTEN_PROTO_PATH`, `ARCTEN_AGENT_DIST_DIR`, `ARCTEN_AGENT_INSTALLER` | repo paths | Set by the Docker image |

| `ARCTEN_ALLOW_LOCAL_GIT` | off | Tests only: allow `file://` repositories |
| `ARCTEN_ALLOW_HTTP_DOWNLOADS` | off | Tests only: allow `http://` custom server jars |
| `ARCTEN_PAPER_API` / `ARCTEN_PURPUR_API` / `ARCTEN_MOJANG_MANIFEST` | official endpoints | Upstreams for Paper, Purpur and Vanilla (mirrors, tests) |
| `ARCTEN_GITHUB_API` | `https://api.github.com` | GitHub API base (GitHub Enterprise or tests) |
| `ARCTEN_SENTRY_DSN` | unset | Optional HTTPS Sentry DSN for API and worker exceptions. Arcten sends exception type and stack frames only; messages, request data, locals, and customer data are omitted. Reporting failures never block normal service handling. |

Edge proxy settings (image, HTTP/HTTPS ports, Let's Encrypt email, staging) live in the database and are edited under **Settings → Integrations** (`PUT /api/v1/settings/edge`). Minecraft Java images (per Java version) and the game port range are set there too (`PUT /api/v1/settings/minecraft`). The GitHub App (ID, slug, private key, webhook secret) is set there too; the key and secret are stored encrypted.

The Docker Compose stack runs a shared Traefik ingress that serves the panel and routes service domains to the current node through that node's edge proxy. The worker reconciles its dynamic route file from current service placements. Point service A records at `ARCTEN_SHARED_INGRESS_IP`, allow TCP 80 on web nodes only from `ARCTEN_INGRESS_SOURCE_IP`, and block direct public access to node web ports. This shared ingress host is a single ingress failure domain.

The monitoring worker raises node warnings when five-minute CPU average or peak memory use reaches 90%, and a critical alert when free disk reaches 10% or less. It also reports a failed latest deployment or workload backup for 24 hours, alongside node/workload down alerts. Thresholds are currently fixed defaults; per-organisation policy editing, workload-level usage thresholds, and Minecraft TPS/MSPT remain future work. Optional Sentry reporting is configured with `ARCTEN_SENTRY_DSN`.

Service, Minecraft, network member, and logical database disk reservations are included in placement and node capacity views. A reservation is a scheduler allocation against reported node free space; it is not a filesystem or container quota, so a workload can grow beyond its reservation until the node's free-space alert fires. Hard per-workload quotas and inode limits are not implemented yet.

When a registry is configured, Arcten pushes each successful service build to a unique tag, resolves the registry's immutable `repository@sha256:…` reference, and uses that reference for later deployments. Public registries can omit credentials. Only builds made after registry configuration are available for cross-node pulls; rebuild services to publish existing revisions.

The service wizard supports web applications, static sites, and long-running background workers. Workers use the same Git, image, build, environment, resource, deployment-history, and log flows, but have no public domains or HTTP health checks; Arcten verifies that the process remains running during startup before retiring the prior revision. Auto-detected Node.js, Python, PHP, Go, Java, and static-site builds are available for compatible web workloads, plus custom Dockerfiles. See [Web build providers](build-providers.md) for supported manifests, command defaults, and current build-isolation limits.

Application services and standalone scheduled workloads can define up to 10 scheduled commands under **Service → Scheduled jobs**. A standalone scheduled workload prepares a source-built or digest-pinned image on its selected node without leaving an idle container running. Schedules use five-field cron in a selected IANA time zone (the browser time zone is the default), run against the current immutable revision and frozen runtime environment, and execute in one-shot containers with a timeout and a separate CPU/memory reservation. Each schedule can optionally mount one persistent directory at a safe absolute container path outside operating-system directories. Its data lives under the agent's private state directory, isolated by service and schedule ID, and remains on that node; it is not included in Arcten's off-node backups. Deleting a schedule intentionally leaves its volume data in place to avoid silent customer-data loss; operators can archive or remove it from the node after confirming it is no longer needed. Arcten does not enforce a quota on persistent or ephemeral job storage. Parallel runs remain disabled so two executions cannot write the same schedule volume at once.

Existing schedules retain UTC. A local time that does not occur during a spring-forward transition is skipped; a repeated local time during a fall-back transition runs at both matching instants. The worker skips missed runs rather than replaying a backlog; if the service or node is stopped/offline or capacity is unavailable, it defers the run for five minutes. Stopping a standalone scheduled workload prevents newly queued work and cancels runs that have not been dispatched; a job already running is allowed to finish. Run history and bounded output are visible in the panel. The command's writable container layer is removed after the operation is journaled.

Eligible `web_application` and `static_site` services can opt into cold failover in **Service → Settings**. The worker waits the configured disconnect window, checks that all DNS records resolve only to the shared ingress, requires a firewall attestation on the source and target nodes, then rechecks the source fence and target capacity while locking those node records before it reserves capacity. It deploys the last immutable revision, health-checks it, and only then updates the central ingress route. The API prevents clearing a node's fence attestation while that node is participating in a queued or deploying recovery. It does not automatically fail back. Failure or insufficient capacity is recorded for operator review. This does not recover the control-plane host or shared ingress itself.

## Worker (`apps/worker`)

`ARCTEN_DATABASE_URL` and `ARCTEN_MASTER_KEY` (required), plus `ARCTEN_REDIS_URL`. The worker uses the master key to decrypt configured notification destinations and signing secrets. If Redis is down the worker skips leased jobs rather than risk duplicate delivery.

Email notification channels use SMTP over TLS from the worker. Set `ARCTEN_SMTP_HOST`, `ARCTEN_SMTP_PORT` (default `465`; port `587` uses mandatory STARTTLS), `ARCTEN_SMTP_USER`, `ARCTEN_SMTP_PASSWORD`, and `ARCTEN_SMTP_FROM` in the worker environment. Keep these credentials out of API and web environments. Email channels can be configured without SMTP, but delivery will retry and eventually be marked failed until the worker is configured.

Platform administrators can manage outbound alert destinations in **Settings → Notifications** or through `/api/v1/settings/notifications/webhooks`. Webhook destinations must use a public DNS name over HTTPS on port 443; Arcten pins delivery to a validated public address and rejects private or reserved destinations. Email addresses and webhook URLs are encrypted at rest; generic webhook signing secrets are shown once when created. Generic webhook requests include `X-Arcten-Event-ID` and `X-Arcten-Signature: sha256=<hex>`; verify the HMAC-SHA256 signature against the exact request body. Discord channels receive an embed formatted for Discord. Email channels send a plain-text JSON event summary. Alert firing, recovery, and test deliveries are durable, retried with backoff, and marked failed after ten attempts. Recent delivery status and errors appear beside each channel, and the UI can queue a test event.

Prometheus can scrape `GET /api/v1/organizations/{orgId}/monitoring/metrics` using an API bearer token for a user with `project.read` in that organisation. It exports workload and database state counts, Minecraft player/CPU/memory samples, per-node CPU/memory/disk/network/load samples for nodes hosting that organisation's workloads, and alert counts. The endpoint does not expose container-level service metrics, JVM TPS/MSPT, logs, or cross-organisation resource labels. Tokens can be created with `arcten login` and revoked with `arcten logout`.

Platform administrators can configure an S3-compatible backup target in **Settings → Backup storage** (`GET/PUT/DELETE /api/v1/settings/backup-storage`). Credentials are encrypted with `ARCTEN_MASTER_KEY`; agents receive only short-lived signed object URLs. Minecraft archives and compressed logical database dumps are copied to the bucket. The **Backups** overview lists completed off-node database and Minecraft copies and links to the workload page that manages each backup. Database detail pages allow daily or weekly schedules with a retention count, manual backup, same-node restore, and recovery into a compatible database on another node. Restore requires an explicit acknowledgement that every application using the target database is stopped or in maintenance; this assertion is retained in the audit log. Cross-node recovery also requires the source database to be stopped when its node is connected, plus an operator confirmation that the source is stopped or its unreachable host has been externally fenced. This prevents both copies from serving writes after traffic is switched. Applications must be switched to the new database connection after recovery. Restores verify the SHA-256 checksum before applying data. PostgreSQL restore uses a single transaction. MySQL and MariaDB make a compressed snapshot of the target first and attempt to reapply it if the import fails. Redis backups serialize keys under the instance's ACL key prefix and preserve key TTLs; cross-node restore remaps those keys into the target database's prefix and snapshots the target namespace before applying. Pub/sub channels and server configuration are not included. Deleting a backup removes its off-node object. The target location cannot be changed or removed while off-node backups or backup jobs still reference it; rotate keys without changing the endpoint, bucket, region, or prefix. Protect the master key alongside your database backup.

Minecraft recovery restores an off-node world into a compatible standalone Java or Bedrock server on a different node. Daily or weekly schedules can back up either edition. A running Java server stays online while autosave is paused and the world is flushed; a running Bedrock server stops cleanly while the archive is made, then starts again. The recovery target must be stopped and remains stopped after restore. Same-node and cross-node restores require confirmation that applications and players are kept off the target during recovery. If the source node is connected, Arcten requires the source server to be reported stopped; if it is unreachable, the operator must externally fence its host. The operator must also confirm that player traffic has been redirected before Arcten accepts cross-node restore; the acknowledgement is recorded in the audit log. Backup deletion is blocked while that backup is being restored, and recovery operations are queued atomically with their restore records. Database and Minecraft backup migrations refuse rollback while off-node objects, active restore or cleanup work, or enabled schedules remain, so recovery data isn't orphaned.

New managed databases use one shared server per engine on each node, with a separate logical database and credential per Arcten database. The first database of an engine on a node chooses the server CPU and memory reservation; later databases reuse that server. A node can host one shared version per engine. Existing databases stay on their original dedicated containers and volumes. Redis logical databases use an ACL user restricted to a generated key prefix; clients must prefix every key and pub/sub channel with the `keyPrefix` shown in connection details. Server-wide flush/swap commands, cross-server key migration, function-library changes, cross-client pause/kill/unblock commands, and pub/sub channel inspection are denied to shared Redis users so one tenant cannot disrupt another tenant's namespace. Deleting a shared Redis database revokes its user before removing only its generated key prefix; a retry continues a partial cleanup safely. Older shared Redis users are reconciled to this ACL policy by the worker after migration. Shared database servers do not yet have automatic cross-node replication or failover. Migration rollback refuses to remove shared-server mappings while active shared instances exist.

For the Docker control plane, run `bash deploy/docker/backup-control-plane.sh [destination-directory]`. The script validates a PostgreSQL custom-format dump and its bundle, includes the Compose `.env` and current master key, then encrypts the bundle with age. Manual runs can use a passphrase. For daily unattended off-host copies, install age and rclone on the host, configure `ARCTEN_AGE_RECIPIENT`, `ARCTEN_BACKUP_REMOTE`, and `ARCTEN_BACKUP_RETENTION_DAYS` through `deploy/docker/backup.env.example`, and install the supplied systemd service and timer as described in [installation](installation.md). After a new backup and any configured remote upload succeed, the timer prunes only Arcten archive files in the local backup directory and configured remote path after the retention period. Keep the age private key outside the host.

On a replacement host, first recover the encrypted Compose configuration with `bash deploy/docker/restore-control-plane.sh --extract-env /path/to/backup.tar.gz.age /path/to/deploy/docker/.env`. Review the file and start the Compose stack with it. Then run `bash deploy/docker/restore-control-plane.sh /path/to/backup.tar.gz.age`; the script validates archive paths and the matching master key before asking for the explicit `RESTORE` confirmation. It stops API and worker, restores into a fresh staging database, swaps databases only after import succeeds, and checks API health before deleting the previous database. An import failure leaves the live database unchanged; an unhealthy restored database triggers rollback to the previous database. If the database swap and automatic rollback both fail, API and worker stay stopped so the named recovery databases can be handled manually. This does not back up Minecraft node data; configure the S3 target above for that.

## Web (`apps/web`)

The panel provides an installable PWA manifest and a small offline page. Its service worker does not cache API responses, dashboard pages, or user data. Install support requires HTTPS (or localhost); while offline, Arcten clearly reports that live data and control-plane actions are unavailable. New service-worker releases wait until the user chooses **Reload**, so an update does not unexpectedly interrupt an active panel session.

| Variable | Default | Notes |
|---|---|---|
| `ARCTEN_API_ORIGIN` | `http://localhost:8080` | Where `/api/*` is proxied. **Baked in at build time** for standalone builds. |

## Agent (`arcten-agent`)

| Flag / variable | Default | Notes |
|---|---|---|
| `--state-dir` / `ARCTEN_AGENT_STATE` | `/var/lib/arcten-agent` | Identity, key (0600), certificates, operation journal |
| `--disk-path` / `ARCTEN_AGENT_DISK_PATH` | `/` | Filesystem reported as the node's disk |
| `ARCTEN_AGENT_ALLOW_LOCAL_GIT` | off | Tests only: allow building from local repositories |
| `ARCTEN_AGENT_ALLOW_HTTP_DOWNLOADS` | off | Tests only: allow downloading server jars over plain http |
| `ARCTEN_AGENT_SFTP_PORT` / `ARCTEN_AGENT_SFTP` | `2022` / on | SFTP gateway port; set `ARCTEN_AGENT_SFTP=0` to disable it |
| `ARCTEN_AGENT_BIND_IP` | all interfaces | Bind every published port to one host IP (e.g. a LAN address) so workloads aren't exposed on other interfaces |
| `ARCTEN_AGENT_DATABASE_BIND_IP` | first RFC1918 IPv4 address; otherwise loopback | Bind managed database ports to a private host interface. Set this to the same reachable private address advertised to application nodes; without a private interface, databases stay local to the node |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine API socket |
| `--gateway` (enroll) | from control plane | Override the gateway address this node dials |

## CLI

`ARCTEN_URL` is the panel URL (default `http://localhost:3000`). Remote URLs must use HTTPS; plain HTTP is allowed only on loopback. Run `arcten login` to authenticate with your Arcten password and, when enabled, your TOTP code. The API returns a one-time 90-day bearer token; only its SHA-256 hash is stored server-side. The CLI stores its credential in `~/.arcten/config.json` with owner-only permissions where supported. Set `ARCTEN_TOKEN` to supply a token from an external secret store instead. Use `arcten logout` to revoke the saved token. Read commands include `projects list`, `services list|logs|revisions`, `databases list`, `minecraft list`, `networks list`, and `backups list`; service actions include `deploy`, `start`, `stop`, `restart`, and `rollback <service-id> <revision-number>`. Dedicated databases support `start`, `stop`, and `restart`; shared per-node database servers reject instance-level lifecycle actions because that would interrupt every database using the server. Organisation-scoped commands accept `--org <slug|id>` when your account belongs to multiple organisations. Nodes can be listed by platform administrators with `nodes list`.


Node administration is available with `arcten nodes maintenance <id> <on|off>`, `drain`, and `undrain`. Platform administrators can also set automatic agent-update hold and channel with `nodes hold <id> <on|off>` and `nodes channel <id> <stable|beta>`. Each change reads the latest node resource version and uses optimistic concurrency.
