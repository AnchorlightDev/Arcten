# Milestone 4 report: Velocity and Minecraft networks

**Acceptance criterion:** *Lodestar can create a proxy and backend network and a real Minecraft client can connect through Velocity.*

**Result: met for everything Lodestar controls. A real player joining through Velocity was not tested here.** PaperMC's download service (for both Velocity and Paper) is blocked from the build sandbox, so the automated tests use the Lodestar test server jar in both roles:
- **As a proxy:** it reads the `velocity.toml` Lodestar generated, binds where it says, takes Velocity's `end` and `velocity reload` commands, and on start or reload connects to every backend listed in `[servers]` by name over the private network.
- **As a backend:** it is the M3 stand-in Paper server.

An independent Minecraft client (`minecraft-protocol`) reached the proxy on its public port. Forwarding a logged-in player through real Velocity to real Paper still needs the manual check below.

## Completed

- **Networks:** one Velocity proxy plus 1–12 backends, placed together on one node. The scheduler checks that the node fits the whole network.
- **Creation wizard:** network → proxy → backends → join order → review. It falls back to a custom Velocity jar when PaperMC is unreachable.
- **Forwarding secret:**
  - Generated (32 random bytes) and stored encrypted, bound to the network.
  - Attached at dispatch only: never in the operations table, audit log or API responses.
  - Rotate with one click, which re-applies every member.
- **Proxy config:** Lodestar generates `velocity.toml` in modern forwarding mode, with `forwarding.secret` (mode 0600), the `[servers]` list using container DNS names, the join order and the MOTD.
- **Backend config:**
  - `server.properties` gets `online-mode=false`.
  - `config/paper-global.yml` gets `proxies.velocity.{enabled, online-mode, secret}`, merged so the operator's other settings and comments are kept.
  - Leaving a network turns forwarding off and online-mode back on.
- **Private networking:**
  - Members share a per-network Docker bridge (`ls-net-<id>`).
  - Backends have **no published port**; only the proxy publishes the game port.
  - Backend player counts are read over the private network.
- **Backend management:**
  - Add a new server, or an existing standalone Paper/Purpur server on the same node, which loses its public port and restarts on the network.
  - Detach, which gives it a port and online-mode back.
  - Delete a backend, which removes it from the proxy.
- **Live reload:** reordering the join order, changing the MOTD and adding or removing backends rewrite `velocity.toml` and send `velocity reload`. The proxy isn't restarted.
- **Proxy console:** the M3 console, using Velocity's `end` for a graceful stop. Proxy backups copy config only (no world).
- **Topology view:** the public address, the proxy and the backends, with live state, player counts, join-order positions and connector lines (solid = running).
- **Connection checks**, run on the node. For the proxy: running, on the private network, modern forwarding on, secret matches, and the public port answers. For each backend: container exists, on the network, no public port, answers on the network, online-mode off, forwarding enabled with a matching secret, and routed by the proxy. Lodestar also checks for unapplied changes and an empty join order. Secrets are compared by sha256 only, and failing checks come with a plain-language fix.
- **Deleting a network** removes every member (files and backups included) and the private Docker network.

## Tests executed

| Suite | Result | Notes |
|---|---|---|
| API (137, of which 13 are new) | ✅ | Placement, validation, provisioning order, no secret in operations or audit (expanded only by the gateway), reload contents, add/detach/delete, rotation, diagnostics, deletion |
| Agent (52, of which 8 + 7 are new) | ✅ | Config generation (TOML-injection-safe names, YAML merge keeping comments), and a real-Docker network: private backends, proxy reaching backends by DNS, diagnostics healthy and broken, reload without restart, `end` stop, concurrent network creation |
| Playwright (36, of which 7 are new) | ✅ 36/36 | Wizard → independent client ping through the proxy → backends have no host ports → proxy probes backends → checks pass → reorder with live reload (no restart) → break a backend, checks catch it, Apply fixes it → add an existing server and detach it → delete everything, including the Docker network |

## Bugs found and fixed

1. **Race creating the private network:** backends provisioned in parallel both tried to create it, and one failed with "already exists". Network creation is now idempotent, with a test.
2. **Wizard hard-coded 1 vCPU for the proxy,** which made small nodes reject networks that would fit. It now defaults to 0.5 and is editable.
3. **A passing check showed a "fix",** and a new network said its secret was "rotated". Both corrected.
4. **Sandbox Java image** was missing `java.security` (Ubuntu symlinks it into `/etc`), which broke DNS lookups from Java. Only the test image was affected; `eclipse-temurin` images are fine.

## Known limits

- **One node per network:** cross-node networks need the WireGuard networking in M6. The API and panel say so when you try.
- **`velocity.toml` is fully managed:** hand edits are replaced on apply or reload. Velocity plugins and their configs are unaffected.
- **Backends must support Velocity modern forwarding** (Paper, Purpur, or a custom Paper-compatible jar). Vanilla is refused.
- **No forced hosts in the panel yet** (the generator supports them).
- **No sequenced rolling restarts:** "Apply to all" restarts backends, then the proxy, without waiting for each to come back.

## Manual check on a real node

1. Create a network with real Velocity (latest) and two real Paper backends (`lobby`, `survival`).
2. Join with a real Minecraft client at the address shown, and land on `lobby`.
3. Run `/server survival` and arrive there. Check that the player's UUID and skin are correct (proving modern forwarding works).
4. Try to connect straight to a backend's container IP from outside the node; it must not be reachable.
5. Run "Check connections" (all should pass), then "Rotate" the secret and confirm players can join again afterwards.
