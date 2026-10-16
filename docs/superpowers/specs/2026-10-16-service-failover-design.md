# Stateless service cold failover

**Status:** implemented; operational validation is still required
**Scope:** opt-in cold failover for stateless web applications and static sites

## Behavior

When an eligible service's node has remained disconnected for its configured confirmation window, the worker can place the last healthy revision on another node. This is cold recovery: detection, image pull, startup, health checks, and route reconciliation all add outage time. Lodestar does not automatically fail back when the original node returns.

The control plane uses one Traefik ingress for the panel and service domains. It reads service placement from PostgreSQL and writes its dynamic route file atomically. A service keeps its existing route while the recovery deployment starts; successful deployment updates the authoritative service node, after which ingress reconciliation points traffic at the new node.

## Eligibility and safety gates

- The service is a `web_application` or `static_site`, is desired running, and has a previously deployed immutable OCI image digest.
- Every public domain is verified and resolves to exactly the configured shared ingress IPv4 address, with no AAAA records.
- The source and recovery nodes are attested as allowing web traffic only from the configured ingress source IPv4. The attestation is an operator assertion; Lodestar cannot inspect or enforce a provider firewall.
- The recovery node is connected, not in maintenance or draining, has the web/general role, has a public IP, and has sufficient reserved CPU and memory.
- The source is still disconnected after the delay, and there is no active deployment or service operation. The worker rechecks these conditions and the source firewall attestation in a transaction while locking the node, before reserving capacity.

Services with local-only images, internal-only routing, non-web workloads, or unverified/direct DNS are excluded. Database, Minecraft, proxy, and background-worker state is not moved by this mechanism.

## Durable recovery and audit records

`service_failovers` records each recovery stage and operator-readable error. A partial unique index prevents concurrent attempts for one service. Capacity is reserved in the same transaction as the failover record and deployment. A successful health-checked deployment moves the service reservation to the new node; failure removes the temporary reservation and leaves the route on the prior placement. Policy changes, blocked attempts, starts, successes, failures, and operator retries are written to `audit_events`.

The Service Settings page exposes eligibility reasons, the delay, recent attempts, and an operator retry action after a failure has been addressed. Failover is disabled by default.

## Remaining limits

- The control-plane host, PostgreSQL database, and shared ingress are still a single failure domain. Workload failover cannot restore these components.
- Firewall attestation is not remote verification. Operators must apply and maintain the firewall rule; Lodestar binds the attestation to the configured ingress source IP and invalidates it when that IP changes.
- Route changes happen on the worker's reconciliation interval, and this release has no automatic failback or active-active routing.
- Deployment health checks and recovery behavior still need validation against real multi-node infrastructure and provider firewalls before production use.
