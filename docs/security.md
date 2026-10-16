# Security

See ADR 0001 §8–9 for the design. This page lists the controls in place and the gaps that are known.

## In place (Milestone 0)

- **Passwords:** Argon2id (64 MiB, t=3, p=2). Minimum length 12. Timing is equalised for unknown accounts.
- **Sessions:** 256-bit random tokens. Only their SHA-256 is stored. `HttpOnly`, `SameSite=Lax`, `Secure` in production. Sessions can be revoked individually, and sign-out revokes the session server-side.
- **CLI API tokens:** 256-bit bearer tokens are issued only after password and configured MFA verification, expire after 90 days, and are stored server-side as SHA-256 hashes. They inherit the user's current permissions and revocation takes effect on the next request. A user can have at most 20 active tokens. The CLI writes its local credential with owner-only permissions where supported; use `ARCTEN_TOKEN` with an external secret store for managed environments.
- **Brute force:** Redis per-IP limit plus per-account lockout (423).
- **CSRF:** mutations require the `x-arcten-csrf: 1` header and, when an `Origin` is present, an exact match with `ARCTEN_PUBLIC_URL`.
- **Tenant isolation:** every tenant query is scoped by organisation **and** membership. Non-members get 404. Tests cover cross-tenant probes and UI bypass.
- **Bootstrap:** a one-time token printed to the console, consumed atomically under a table lock. There are no default credentials.
- **Invitations:** one-time, hashed, expiring, revocable. One open invite per email per organisation.
- **Audit:** sign-ins (including failures), sessions, setup, projects, members and roles. Each entry records actor, IP, correlation ID and outcome. Keys that look like secrets are redacted.
- **Headers:** Helmet on the API. In production, the panel sends a per-request nonce Content-Security-Policy (`default-src 'self'`, scripts limited to the nonce, no plugins or framing, and same-origin forms/connections), plus `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy` and `Permissions-Policy`. The panel allows inline style attributes because React-rendered components use them; script execution remains nonce-gated. API responses are `no-store`.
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
| No password reset flow (an admin can re-invite) | M3 |
| Invitation emails aren't sent; an admin copies the link | M5 |
| Fine-grained API token scopes and browser token management UI | M3 |
| No CRL/OCSP: revocation is enforced by the gateway's database check only (sufficient while the gateway is the only relying party) | M7 |
| Agent needs Node.js on the host (single-file executable planned) | M7 |
| Container image scanning, dependency scanning in CI | M5 |
| Archived project slugs can't be reused | M3 |

## Reporting

Email security issues to the Arcten maintainers privately. Don't open public issues for them.

## Web hosting (Milestone 2)

- **Environment variables** are sealed with AES-256-GCM under the master key, bound to `env:<service>:<KEY>` as AAD so a ciphertext can't be moved to another variable. Secret values are write-only in the panel; each reveal needs `secret.reveal` and is audited.
- **No secrets in operations.** Operation params stored in the database carry `$inject` references only. The gateway expands them in memory at dispatch time, so values never land in `operations`, operation logs, the audit log or API logs. Each revision gets its own encrypted env snapshot (AAD `revision-env:<revision>`), so rollback restores exactly what ran.
- **Secrets can't be build-time.** A database CHECK forbids `is_secret AND build_time`, because build args are visible in image history.
- **Containers** run with all capabilities dropped, `no-new-privileges`, CPU/memory limits, log rotation and only on the `arcten-edge` network; they publish no host ports. Only the edge proxy binds 80/443.
- **Git:** `file://` and local paths are refused unless `ARCTEN_ALLOW_LOCAL_GIT=1` (API) and `ARCTEN_AGENT_ALLOW_LOCAL_GIT=1` (agent), which exist for tests only. Private repos use short-lived GitHub App installation tokens (read-only contents), injected at dispatch and passed to git via an `http.extraHeader`, never in the URL.
- **GitHub webhooks** are verified with HMAC-SHA256 (constant-time), deduplicated by delivery ID, and the install callback uses signed, expiring state.

## Minecraft hosting (Milestone 3)

- **Downloads are verified.** The node downloads server jars itself and refuses them unless the upstream's published checksum (sha256/sha1/md5) or the operator's sha256 matches. https only; no credentials in URLs.
- **Containers** run as the agent's uid/gid with all capabilities dropped, `no-new-privileges`, CPU/memory/PID limits, and only the game port published. RCON is forced off; the console is reached through the runtime's stdin instead.
- **EULA** acceptance is explicit per server and audited with the user and time.
- **Minecraft access is resource-scoped.** Console commands need `service.console`; file reads, edits, uploads and deletes need their matching `files.*` permissions; lifecycle, deploy, backup and restore actions each check their specific permission on that server. These grants can come from a direct user or permission group on the server or an inheriting project/network scope. Platform administrators and organisation admins remain administrative bypasses; an organisation-wide Operator membership alone does not grant access to every server.
- **Database access is project-scoped.** Database reads, lifecycle actions, replication changes, backup management/restores, connection-secret reveals and deletion check the corresponding `service.*`, `backups.*` or `service.secrets.manage` permission on the database's project. Cross-node database recovery checks restore permission on both source and target projects. Database lists and off-node backup catalogs omit resources the caller cannot view. Platform administrators and organisation admins remain administrative bypasses.
- **Console commands** are single-line only, and every command is audited.
- **File manager** is confined to the server's folder: no `..`, no absolute paths, symlinks refused, the verified jar folder hidden and protected. File contents pass through the operations table only transiently and are scrubbed once the request completes. Large payloads are kept out of the agent's replay journal.
- **JVM arguments** are restricted to `-X…`/`-D…` flags (no `-jar`/classpath overrides; heap is derived from the memory limit).
- **Minecraft and database backups** can be copied to an administrator-configured S3-compatible target over TLS and verified by SHA-256 before restore. Cross-node recovery keeps the target stopped or requires an explicit database-consumer maintenance acknowledgement. The storage provider's at-rest encryption and access controls must be configured by the operator. Control-plane archives use age encryption before off-host upload; keep the age private key and Arcten master key recoverable separately.

## Agent auto-updates

- **Code reaches nodes only if it's signed.** Releases are Ed25519-signed manifests listing each file's sha256, and the control plane and every node verify them independently.
- **Nodes pin keys.** Keys come from enrollment, or from the first connection if a node has none (trust on first use). After that, new keys must arrive inside a release signed by an already-trusted key. A compromised control plane can withhold updates but can't sign new ones. Keep the private key offline.
- **No downgrades.** A node refuses a version equal to or older than the one it runs. Rollback uses the previous files already on the node, never a download.
- **Fails safe.** A version that can't reconnect within 120 s, or can't start 3 times, is replaced by the previous one. Rollouts pause on the first failure.
- **The launcher is never updated automatically**, so a broken release can't remove the means of recovering from it.
- Release packages aren't stored in the operations table; the gateway attaches them at dispatch.

## Minecraft networks (Milestone 4)

- **Backends aren't published on public interfaces.** Same-node backends publish no host ports and sit on a per-network Docker bridge shared with their proxy. Cross-node backends bind their Minecraft port only to the backend node's WireGuard address and require opt-in workload routing. Velocity authenticates players, and backends run with `online-mode=false` and trust only forwarded connections signed with the network's secret. Cross-node diagnostics verify overlay reachability; the proxy-node check warns that it cannot inspect the remote Docker binding or forwarding files.
- **The forwarding secret** (32 random bytes) is sealed with the master key under AAD `mc-network-secret:<network>`, injected only at dispatch, and compared by sha256 in diagnostics. It does necessarily exist in plain text in the proxy's `forwarding.secret` (mode 0600) and each backend's `paper-global.yml` on the node. Rotate it if those files are ever shared.
- **Config injection:** backend names and addresses are validated before they're written into `velocity.toml`, so a name can't add or override TOML keys. Unit-tested.
