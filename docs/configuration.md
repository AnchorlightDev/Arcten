# Configuration reference

## API (`apps/api`)

| Variable | Default | Notes |
|---|---|---|
| `LODESTAR_ENV` | `development` | `development` or `production`. Production enforces secure cookies and rejects dev DB credentials. |
| `LODESTAR_DATABASE_URL` | — (required) | PostgreSQL connection URL |
| `LODESTAR_REDIS_URL` | `redis://localhost:6379/0` | Rate limiting and leases. If unavailable, the API runs degraded. |
| `LODESTAR_PUBLIC_URL` | `http://localhost:3000` | Exact panel origin. Used for the Origin check and invite links. |
| `LODESTAR_API_HOST` / `LODESTAR_API_PORT` | `0.0.0.0` / `8080` | |
| `LODESTAR_COOKIE_SECURE` | `true` in production | |
| `LODESTAR_MIGRATIONS_DIR` | repo `database/migrations` | `/app/migrations` in the image |
| `LODESTAR_SESSION_TTL_MS` | 12 h | |
| `LODESTAR_BOOTSTRAP_TTL_MS` | 24 h | |
| `LODESTAR_INVITE_TTL_MS` | 7 days | |
| `LODESTAR_LOGIN_RATE_LIMIT` | `10` | Attempts per IP per minute (login and setup) |
| `LODESTAR_LOCKOUT_ATTEMPTS` / `LODESTAR_LOCKOUT_MS` | `8` / 15 min | Per-account lockout |
| `LODESTAR_LOG_LEVEL` | `info` | Pino level. Cookies and auth headers are redacted. |
| `LODESTAR_MASTER_KEY` | — (required in production) | 32 bytes, base64 (`openssl rand -base64 32`). Encrypts platform secrets such as the internal CA key. **Back it up.** Losing it means re-enrolling every node. Development generates one in `LODESTAR_DATA_DIR`. |
| `LODESTAR_DATA_DIR` | repo `.lodestar/` | Development only: where the generated dev master key lives |
| `LODESTAR_AGENT_GATEWAY_PORT` | `8443` | gRPC + mutual TLS listener for agents |
| `LODESTAR_AGENT_GATEWAY_ADDRESS` | `localhost:8443` | `host:port` **nodes** dial. Also added to the gateway certificate's names. |
| `LODESTAR_AGENT_GATEWAY_NAMES` | — | Extra DNS names/IPs for the gateway certificate, comma-separated |
| `LODESTAR_NODE_CERT_TTL_MS` | 30 days | Node certificate lifetime; agents rotate at 2/3 |
| `LODESTAR_ENROLL_TTL_MS` | 1 hour | Enrollment token lifetime |
| `LODESTAR_HEARTBEAT_INTERVAL_S` | `10` | Agent heartbeat period; nodes silent for 45 s are marked offline |
| `LODESTAR_IMAGE_REGISTRY` | — | Optional OCI registry host (for example `registry.example.com:5000`), without scheme or path. Enables pushes of newly built service images and pulls by immutable digest on any node. |
| `LODESTAR_IMAGE_REGISTRY_NAMESPACE` | `lodestar` | Optional lowercase repository path prefix in the registry. |
| `LODESTAR_IMAGE_REGISTRY_USERNAME` / `LODESTAR_IMAGE_REGISTRY_PASSWORD` | — | Optional registry credentials. Set both or neither. Credentials are read by the API and injected only into build/deploy operations over agent mutual TLS; they are not written to PostgreSQL. |
| `LODESTAR_PROTO_PATH`, `LODESTAR_AGENT_DIST_DIR`, `LODESTAR_AGENT_INSTALLER` | repo paths | Set by the Docker image |

| `LODESTAR_ALLOW_LOCAL_GIT` | off | Tests only: allow `file://` repositories |
| `LODESTAR_ALLOW_HTTP_DOWNLOADS` | off | Tests only: allow `http://` custom server jars |
| `LODESTAR_PAPER_API` / `LODESTAR_PURPUR_API` / `LODESTAR_MOJANG_MANIFEST` | official endpoints | Upstreams for Paper, Purpur and Vanilla (mirrors, tests) |
| `LODESTAR_GITHUB_API` | `https://api.github.com` | GitHub API base (GitHub Enterprise or tests) |

Edge proxy settings (image, HTTP/HTTPS ports, Let's Encrypt email, staging) live in the database and are edited under **Settings → Integrations** (`PUT /api/v1/settings/edge`). Minecraft Java images (per Java version) and the game port range are set there too (`PUT /api/v1/settings/minecraft`). The GitHub App (ID, slug, private key, webhook secret) is set there too; the key and secret are stored encrypted.

When a registry is configured, Lodestar pushes each successful service build to a unique tag, resolves the registry's immutable `repository@sha256:…` reference, and uses that reference for later deployments. Public registries can omit credentials. Only builds made after registry configuration are available for cross-node pulls; rebuild services to publish existing revisions. Registry support makes images available to other nodes; service routing is still node-local, so this does not enable automatic failover yet.

## Worker (`apps/worker`)

`LODESTAR_DATABASE_URL` and `LODESTAR_MASTER_KEY` (required), plus `LODESTAR_REDIS_URL`. The worker uses the master key to decrypt configured notification destinations and signing secrets. If Redis is down the worker skips leased jobs rather than risk duplicate delivery.

Email notification channels use SMTP over TLS from the worker. Set `LODESTAR_SMTP_HOST`, `LODESTAR_SMTP_PORT` (default `465`), `LODESTAR_SMTP_USER`, `LODESTAR_SMTP_PASSWORD`, and `LODESTAR_SMTP_FROM` in the worker environment. Keep these credentials out of API and web environments. Email channels can be configured without SMTP, but delivery will retry and eventually be marked failed until the worker is configured.

Platform administrators can manage outbound alert destinations in **Settings → Notifications** or through `/api/v1/settings/notifications/webhooks`. Webhook destinations must use a public DNS name over HTTPS on port 443; Lodestar pins delivery to a validated public address and rejects private or reserved destinations. Email addresses and webhook URLs are encrypted at rest; generic webhook signing secrets are shown once when created. Generic webhook requests include `X-Lodestar-Event-ID` and `X-Lodestar-Signature: sha256=<hex>`; verify the HMAC-SHA256 signature against the exact request body. Discord channels receive an embed formatted for Discord. Email channels send a plain-text JSON event summary. Alert firing, recovery, and test deliveries are durable, retried with backoff, and marked failed after ten attempts. Recent delivery status and errors appear beside each channel, and the UI can queue a test event.

Platform administrators can configure an S3-compatible backup target in **Settings → Backup storage** (`GET/PUT/DELETE /api/v1/settings/backup-storage`). Credentials are encrypted with `LODESTAR_MASTER_KEY`; agents receive only short-lived signed object URLs. Minecraft archives and compressed logical database dumps are copied to the bucket. Database detail pages allow daily or weekly schedules with a retention count, manual backup, same-node restore, and recovery into a compatible database on another node. Cross-node recovery keeps the source unchanged; applications must be switched to the new database connection after restore. Restores verify the SHA-256 checksum before applying data. Redis backups serialize keys under the instance's ACL key prefix and preserve key TTLs; pub/sub channels and server configuration are not included. Deleting a backup removes its off-node object. The target location cannot be changed or removed while off-node backups or backup jobs still reference it; rotate keys without changing the endpoint, bucket, region, or prefix. Protect the master key alongside your database backup.

New managed databases use one shared server per engine on each node, with a separate logical database and credential per Lodestar database. The first database of an engine on a node chooses the server CPU and memory reservation; later databases reuse that server. A node can host one shared version per engine. Existing databases stay on their original dedicated containers and volumes. Redis logical databases use an ACL user restricted to a generated key prefix; clients must prefix every key and pub/sub channel with the `keyPrefix` shown in connection details. Shared database servers do not yet have automatic cross-node replication or restore failover.

For the Docker control plane, run `bash deploy/docker/backup-control-plane.sh [destination-directory]`. The script packages a PostgreSQL custom-format dump with the current master key and encrypts it with age. Manual runs can use a passphrase. For daily unattended off-host copies, install age and rclone on the host, configure `LODESTAR_AGE_RECIPIENT` and `LODESTAR_BACKUP_REMOTE` through `deploy/docker/backup.env.example`, and install the supplied systemd service and timer as described in [installation](installation.md). Keep the age private key outside the host. Restore with `bash deploy/docker/restore-control-plane.sh /path/to/backup.tar.gz.age`; the script verifies the archive and matching master key before asking for the explicit `RESTORE` confirmation, then replaces the control-plane database. If the restore fails after services stop, API and worker stay stopped so they cannot run against a partially restored database. This does not back up Minecraft node data; configure the S3 target above for that.

## Web (`apps/web`)

| Variable | Default | Notes |
|---|---|---|
| `LODESTAR_API_ORIGIN` | `http://localhost:8080` | Where `/api/*` is proxied. **Baked in at build time** for standalone builds. |

## Agent (`lodestar-agent`)

| Flag / variable | Default | Notes |
|---|---|---|
| `--state-dir` / `LODESTAR_AGENT_STATE` | `/var/lib/lodestar-agent` | Identity, key (0600), certificates, operation journal |
| `--disk-path` / `LODESTAR_AGENT_DISK_PATH` | `/` | Filesystem reported as the node's disk |
| `LODESTAR_AGENT_ALLOW_LOCAL_GIT` | off | Tests only: allow building from local repositories |
| `LODESTAR_AGENT_ALLOW_HTTP_DOWNLOADS` | off | Tests only: allow downloading server jars over plain http |
| `LODESTAR_AGENT_SFTP_PORT` / `LODESTAR_AGENT_SFTP` | `2022` / on | SFTP gateway port; set `LODESTAR_AGENT_SFTP=0` to disable it |
| `LODESTAR_AGENT_BIND_IP` | all interfaces | Bind every published port to one host IP (e.g. a LAN address) so workloads aren't exposed on other interfaces |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine API socket |
| `--gateway` (enroll) | from control plane | Override the gateway address this node dials |

## CLI

`LODESTAR_URL` is the panel URL (default `http://localhost:3000`).
