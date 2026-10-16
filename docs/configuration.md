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

`LODESTAR_DATABASE_URL` (required) and `LODESTAR_REDIS_URL`. If Redis is down the worker skips runs rather than risk duplicates.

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
