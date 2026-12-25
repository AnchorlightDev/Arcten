# Security

See ADR 0001 §8–9 for the design. This page lists the controls in place and the gaps that are known.

## In place (Milestone 0)

- **Passwords:** Argon2id (64 MiB, t=3, p=2). Minimum length 12. Timing is equalised for unknown accounts.
- **Sessions:** 256-bit random tokens. Only their SHA-256 is stored. `HttpOnly`, `SameSite=Lax`, `Secure` in production. Sessions can be revoked individually, and sign-out revokes the session server-side.
- **API tokens:** new CLI and panel tokens are 256-bit bearer credentials, expire after 90 days, and are stored server-side as SHA-256 hashes. They are bound to one organisation; their explicit permission scopes intersect with the user's current role and resource grants on each request. Creating a panel token requires password and configured MFA verification. Revocation takes effect on the next request, and a user can have at most 20 active tokens. The CLI writes credentials with owner-only permissions where supported; use `ARCTEN_TOKEN` with an external secret store for managed environments. Migration 0054 revokes tokens created by earlier releases that have no explicit scopes without deleting their records. Those CLI users must sign in again and choose scopes.
- **Connected apps (OAuth for MCP):** MCP clients such as Claude sign in through an OAuth 2.1 authorization code flow with mandatory PKCE (S256). Clients register themselves and are public (no client secrets); redirect addresses must be `https`, loopback `http`, or an app scheme, and are matched exactly. Approval requires the signed-in user's password and second factor. Access tokens are one-hour, organisation-bound API tokens limited to a fixed read-only or manage scope list that excludes deleting, restoring, files, secrets and member management; refresh tokens rotate on every use, are stored hashed, and stop working when the account is disabled, leaves the organisation, resets its password, or disconnects the app. See [Connecting Claude with MCP](mcp.md).
- **Brute force:** Redis per-IP limit plus per-account lockout (423).
- **Password recovery:** reset requests return the same response whether an account exists; reset tokens are one-use, stored hashed and encrypted only while awaiting email delivery, expire after one hour, and are rate-limited. Completing a reset revokes active sessions and API tokens while preserving MFA factors.
- **CSRF:** mutations require the `x-arcten-csrf: 1` header and, when an `Origin` is present, an exact match with `ARCTEN_PUBLIC_URL`.
- **Tenant isolation:** every tenant query is scoped by organisation **and** membership. Non-members get 404. Tests cover cross-tenant probes and UI bypass.
- **Bootstrap:** a one-time token printed to the console, consumed atomically under a table lock. There are no default credentials.
- **Invitations:** one-time, hashed, expiring, revocable. One open invite per email per organisation.
- **Invitation delivery:** invite links are emailed through a durable worker outbox. The token is encrypted only until delivery, retried with backoff, and cleared when an invitation is accepted, revoked, expired, or delivered.
- **Audit:** sign-ins (including failures), sessions, setup, projects, members and roles. Each entry records actor, IP, correlation ID and outcome. Keys that look like secrets are redacted.
- **Headers:** Helmet on the API. In production, the panel sends a per-request nonce Content-Security-Policy (`default-src 'self'`, scripts limited to the nonce, no plugins or framing, and same-origin forms/connections). When optional Sentry reporting is configured, the policy also allows connections to that HTTPS origin only. The panel allows inline style attributes because React-rendered components use them; script execution remains nonce-gated. API responses are `no-store`.
- **Errors:** a consistent JSON shape with a correlation ID. Stack traces are never returned.

## Nodes and agents (Milestone 1)

- **Outbound only.** Agents dial the gateway; nodes expose no management port.
- **Mutual TLS** with Arcten's internal CA. The CA private key is stored AES-256-GCM encrypted under `ARCTEN_MASTER_KEY`, which is not kept in the database.
- **Enrollment:** one-time tokens (hashed, 1 h expiry, revocable). The node generates its key locally and sends only a CSR. The control plane ignores the CSR subject and binds identity to a server-chosen node ID.
- **Certificates:** 30-day lifetime, automatic rotation at 2/3. Every connection checks the serial against the database, so revoked, expired or removed-node certificates are refused, and revocation disconnects a live stream immediately.
- **Foreign certificates** (not signed by our CA) fail the TLS handshake. This is covered by a test.
- **Operations are an allowlist** (`runtime.info`, `container.start|stop|restart`, `agent.rotate-certificate`), validated by the API **and** re-validated by the agent. The agent refuses containers without `arcten.managed=true` even if asked. There is no remote shell.
- **Ordering and idempotency:** operations on the same container run strictly in order, and replayed deliveries return the journalled result instead of running again.
- **Agent results are scoped:** an agent can only complete operations addressed to its own node.
- **Docker socket access is root-equivalent.** The agent user is in the `docker` group, so anyone who controls the agent process controls the host. The systemd unit is hardened (`NoNewPrivileges`, `ProtectSystem=strict` and more), but treat nodes as trusted infrastructure. Rootless Docker support is planned.

## Known gaps (tracked)

| Gap | Planned |
|---|---|
| No CRL/OCSP: revocation is enforced by the gateway's database check only (sufficient while the gateway is the only relying party) | M7 |
| The agent is still implemented in Node.js; Linux installation no longer requires a system-wide Node.js because the installer supplies a checksum-pinned private runtime when needed. A native single-file executable remains future work. | M7 |

CI audits the complete pnpm workspace dependency tree and scans the built Arcten API, worker, web, and provider-runner images for high and critical OS/library vulnerabilities, embedded secrets, and image-configuration issues. The CI scan pins Trivy to its verified immutable upstream release commit. Each Linux node also installs a checksum-verified Trivy release through the agent installer. Before a customer service revision is started, the node scans the pulled or locally built immutable image for high and critical OS and library vulnerabilities, embedded secrets in image files and configuration, and image-configuration misconfigurations. Fixable critical vulnerabilities, high or critical secret findings, and critical image-configuration findings block the new revision; the prior revision remains serving. High vulnerability findings, unfixable critical vulnerabilities, high image-configuration findings, and all reported secret findings are recorded in deployment logs. Secret values and config-derived messages are never copied into the logs; only scanner identifiers and image locations are shown. Image configuration checks are based on OCI image metadata and do not evaluate the original Dockerfile, Compose file, or host deployment policy. The scan fails closed if Trivy is missing, the vulnerability database cannot be updated, or the report is invalid. New nodes get Trivy during installation; re-run the current agent installer on existing nodes to install the scanner before deploying from the updated control plane.

## Reporting

Email security issues to the Arcten maintainers privately. Don't open public issues for them.

## External hosting providers

The `provider-runner` container runs a provider's official CLI for connections such as Shockbyte.

- **Fixed actions only.** The API and worker can ask it to sign in, list or show servers, start, stop or restart one, read a server's console and send a console command. It builds every command line itself, without a shell. Requests can't supply a flag or a program path.
- **Console commands are passed as text.** The text of a console command is the one thing a request supplies. It reaches the CLI as a single argument, is limited to 500 characters, and is refused if it has line breaks or control characters or starts with a dash, so it can't be read as an option. Sending one needs the `providers.manage` permission and is recorded in the audit log.
- **Console output is untrusted.** It comes from the game server, where players can write almost anything. The runner removes colour codes and control characters, and the panel shows it as plain text.
- **Isolated.** It's reachable only through a Unix socket shared with the API and worker. It has no port, no network path to PostgreSQL or Redis, a read-only root filesystem and no Linux capabilities.
- **Separate logins.** Each connection has its own private folder in the `providerdata` volume. The CLI stores its login there **unencrypted**, so protect that volume like a password store. Logins are never returned by the API or logged. Removing a connection signs it out and deletes the folder.
- **Not in backups.** Control-plane backups don't include `providerdata`. Sign in again after restoring to a new host.
- **Downloaded, not bundled.** The CLI is installed from npm on first start, at a pinned version checked against recorded hashes. Its licence doesn't allow redistribution, so it's in neither the repository nor the images. The host needs outbound HTTPS to `registry.npmjs.org` and the provider.

## Web hosting (Milestone 2)

- **Environment variables** are sealed with AES-256-GCM under the master key, bound to `env:<service>:<KEY>` as AAD so a ciphertext can't be moved to another variable. Secret values are write-only in the panel; each reveal needs `secret.reveal` and is audited.
- **No secrets in operations.** Operation params stored in the database carry `$inject` references only. The gateway expands them in memory at dispatch time, so values never land in `operations`, operation logs, the audit log or API logs. Each revision gets its own encrypted env snapshot (AAD `revision-env:<revision>`), so rollback restores exactly what ran.
- **Secrets can't be build-time.** A database CHECK forbids `is_secret AND build_time`, because build args are visible in image history.
- **Containers** run with all capabilities dropped, `no-new-privileges`, CPU/memory limits, log rotation and only on the `arcten-edge` network; they publish no host ports. Only the edge proxy binds 80/443.
- **Git:** `file://` and local paths are refused unless `ARCTEN_ALLOW_LOCAL_GIT=1` (API) and `ARCTEN_AGENT_ALLOW_LOCAL_GIT=1` (agent), which exist for tests only. Private repos use short-lived GitHub App installation tokens (read-only contents), injected at dispatch and passed to git via an `http.extraHeader`, never in the URL.
- **GitHub webhooks** are verified with HMAC-SHA256 (constant-time), deduplicated by delivery ID, and the install callback uses signed, expiring state.
- **Cloudflare HTTP proxy:** opted-in service hostnames receive Cloudflare IPv4/IPv6 source-range allowlists at both the shared ingress and node edge. The node route is confirmed before DNS is proxied, and the shared-ingress source IP is explicitly allowed through the node edge. Ranges come from Cloudflare's public API, are validated before use, and the last known good set is kept for up to 24 hours; after that, both proxies deny proxied-host traffic until a fresh list arrives. This does not protect Minecraft TCP/UDP, unrelated DNS records, or unproxied hostnames. Operators still need host firewalls for other public node ports.
- **Cloudflare Spectrum origin filtering:** standalone Java TCP and Bedrock UDP Minecraft ports can be restricted at the node to Cloudflare's published IPv4 ranges after the operator configures the Spectrum application. The agent persists the protocol-aware policy and installs it through `DOCKER-USER`; stale range data older than 24 hours fails closed for that protected port. Enable and disable actions are permission-scoped and audited. Arcten does not provision or verify Spectrum apps or plan entitlements; network backends are unsupported through this control.

## Minecraft hosting (Milestone 3)

- **Downloads are verified.** The node downloads server jars itself and refuses them unless the upstream's published checksum (sha256/sha1/md5) or the operator's sha256 matches. https only; no credentials in URLs.
- **Containers** run as the agent's uid/gid with all capabilities dropped, `no-new-privileges`, CPU/memory/PID limits, and only the game port plus explicitly allocated extra ports published. Extra ports marked private bind only to node loopback; network backends cannot publish extra ports publicly. RCON is forced off; the console is reached through the runtime's stdin instead.
- **EULA** acceptance is explicit per server and audited with the user and time.
- **Minecraft access is resource-scoped.** Console commands need `service.console`; file reads, edits, uploads and deletes need their matching `files.*` permissions; lifecycle, deploy, backup and restore actions each check their specific permission on that server. These grants can come from a direct user or permission group on the server or an inheriting project/network scope. Platform administrators and organisation admins remain administrative bypasses; an organisation-wide Operator membership alone does not grant access to every server.
- **Application services are resource-scoped.** Service lists are filtered to resources with `service.view`; each detail, metrics, logs, lifecycle, deployment, settings, secret, domain, schedule and deletion route checks its corresponding permission on that service or its project. Revealing an environment secret requires `secret.reveal` and is audited. An organisation-wide Operator membership alone does not grant access to every service.
- **Database access is project-scoped.** Database reads, lifecycle actions, replication changes, backup management/restores, connection-secret reveals and deletion check the corresponding `service.*`, `backups.*` or `service.secrets.manage` permission on the database's project. Cross-node database recovery checks restore permission on both source and target projects. Database lists and off-node backup catalogs omit resources the caller cannot view. Platform administrators and organisation admins remain administrative bypasses.
- **Console commands** are single-line only, and every command is audited.
- **File manager** is confined to the server's folder: no `..`, no absolute paths, symlinks refused, the verified jar folder hidden and protected. File contents pass through the operations table only transiently and are scrubbed once the request completes. Large payloads are kept out of the agent's replay journal.
- **JVM arguments** are restricted to `-X…`/`-D…` flags (no `-jar`/classpath overrides; heap is derived from the memory limit).
- **Minecraft, database, scheduled-workload, and application-volume data backups** can be copied to an administrator-configured S3-compatible target over TLS and verified by SHA-256 before restore. Scheduled-workload backups can run daily or weekly after the job becomes idle. Web and worker volume backups can run daily or weekly only while the service is already stopped; Arcten never interrupts a running service to create a backup. Retention removes older scheduled recovery points, while protected points require explicit release before manual deletion. Same-node scheduled-workload restore is available only while paused, and staging keeps the current data directory until the extracted archive is ready. Cross-node recovery targets an empty persistent volume on another node; service targets remain stopped after recovery. Cross-node scheduled-workload recovery requires the source schedule to be idle or its host externally fenced, and the target remains paused. Cross-node database recovery keeps the target stopped or requires an explicit database-consumer maintenance acknowledgement. The storage provider's at-rest encryption and access controls must be configured by the operator. Control-plane archives use age encryption before off-host upload; keep the age private key and Arcten master key recoverable separately.

## Agent auto-updates

- **Code reaches nodes only if it's signed.** Releases are Ed25519-signed manifests listing each file's sha256, and the control plane and every node verify them independently.
- **Nodes pin keys.** Keys come from enrollment, or from the first connection if a node has none (trust on first use). After that, new keys must arrive inside a release signed by an already-trusted key. A compromised control plane can withhold updates but can't sign new ones. Keep the private key offline.
- **No downgrades.** A node refuses a version equal to or older than the one it runs. Rollback uses the previous files already on the node, never a download.
- **Fails safe.** A version that can't reconnect within 120 s, or can't start 3 times, is replaced by the previous one. Rollouts pause on the first failure.
- **The launcher is never updated automatically**, so a broken release can't remove the means of recovering from it.
- Release packages aren't stored in the operations table; the gateway attaches them at dispatch.

## Minecraft networks (Milestone 4)

- **Backends aren't published on public interfaces.** Same-node backends publish no host ports and sit on a per-network Docker bridge shared with their proxy. Cross-node backends bind their Minecraft port only to the backend node's WireGuard address and require opt-in workload routing. Velocity authenticates players, and backends run with `online-mode=false` and trust only forwarded connections signed with the network's secret. Cross-node diagnostics check overlay reachability from the proxy node, then inspect the backend's Docker binding, private bridge membership, online mode, and forwarding-secret hash through a read-only operation on the backend node. If that node is disconnected, Arcten reports the local checks as unavailable rather than treating them as verified.
- **The forwarding secret** (32 random bytes) is sealed with the master key under AAD `mc-network-secret:<network>`, injected only at dispatch, and compared by sha256 in diagnostics. It does necessarily exist in plain text in the proxy's `forwarding.secret` (mode 0600) and each backend's `paper-global.yml` on the node. Rotate it if those files are ever shared.
- **Config injection:** backend names and addresses are validated before they're written into `velocity.toml`, so a name can't add or override TOML keys. Unit-tested.
