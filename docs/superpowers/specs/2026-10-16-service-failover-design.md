# Service failover design

**Status:** design in progress  
**Scope:** cold failover for stateless web services across Lodestar nodes

## Goal

When a node hosting an eligible web service is unavailable, Lodestar can start the last known service revision on another healthy node and restore traffic with a clear record of the recovery attempt.

The first release is cold failover. It accepts an outage while Lodestar confirms node loss, starts the replacement, and changes routing. It does not promise zero downtime.

## Current architecture and constraints

- A service has one authoritative `services.node_id` and one resource reservation.
- Nodes send heartbeats. A missing heartbeat marks a node disconnected after 45 seconds, but does not prove that the node or its workloads have stopped.
- Each node runs its own Traefik edge proxy and writes routes to a node-local file.
- Without a shared registry, a built image is stored only in the Docker runtime on the node that built it. Optional OCI registry support now stores a `repository@sha256:…` image reference so another node can pull it.
- A service deployment targets `services.node_id`. Current revision deploys reuse that node-local image.
- Service container storage is ephemeral today. Database, Minecraft, proxy, and background-worker workloads have separate state or duplicate-execution risks and are out of scope for the first release.

These constraints mean that changing `services.node_id` alone would not restore a service: the replacement node may not have its image, and requests may still route to the original node.

## First release scope

Eligible workloads:

- `web_application`
- `static_site`

Failover is opt-in per service and disabled by default. It is only offered when the service has a previously successful revision and a supported source that can be rebuilt on the destination node.

Excluded from the first release:

- Managed databases, Minecraft servers, proxies, and background workers.
- Active-active replicas and zero-downtime guarantees.
- Recovery from loss of the Lodestar control plane or its database.
- Automatically failing back when the original node returns.
- Services whose deployment depends on node-local files or manually loaded images.

## Required implementation stages

### 1. Shared image availability — foundation implemented

Provide an image artifact that any eligible node can pull by immutable digest. Prefer an operator-configured OCI registry. Build jobs push the image after a successful build; deploy jobs pull it before starting a container. Registry credentials must be encrypted and injected only for the required operation. Do not copy image bytes through the control plane.

Acceptance:

- A revision built on node A can be pulled and run on node B using its immutable digest.
- Failed pushes leave the current service revision running and mark the deployment failed.
- Logs and API responses do not disclose registry credentials.

The first foundation reads `LODESTAR_IMAGE_REGISTRY`, optional `LODESTAR_IMAGE_REGISTRY_NAMESPACE`, and optional paired username/password variables in the API environment. Builds push unique tags and record the resulting immutable repository digest. Deploys pull that digest using a temporary Docker credential directory. The API injects credentials only during agent dispatch. Existing local-only revisions remain deployable on their original node.

### 2. Shared ingress and routing

Move public hostname routing to a shared ingress layer, or implement an equivalent centrally managed routing target that can point to healthy node endpoints. Per-node Traefik instances may remain for local routing, but they cannot be the authority for a hostname during cross-node failover.

Acceptance:

- A hostname has one authoritative route that can be atomically switched between node endpoints.
- The old route is retained until the replacement passes its health check.
- HTTPS certificates and redirects keep working across a target change.

### 3. Failover state machine and fencing

Add durable failover policy and attempt records. Treat `disconnected` as an uncertain state, not proof of node death. Require a configurable confirmation window and expose the uncertainty to operators. Before any automatic start, prevent the old node from receiving workload commands and ensure the public ingress no longer routes to it. Use idempotent operations and a per-service lease so multiple workers cannot start competing attempts.

If Lodestar cannot establish a safe fencing condition, stop the automatic attempt and request operator action. Do not automatically fail back when a node reconnects.

Acceptance:

- Repeated worker ticks cannot create duplicate failover attempts.
- A stale or reconnected source node cannot overwrite current service state or route ownership.
- An unavailable destination leaves the service in an explicit recovery-failed state and preserves an operator-readable reason.
- Every policy change and failover attempt is audited.

### 4. Placement and recovery deployment

Use the existing resource-aware scheduler with service CPU and memory reservations, required labels, and the source node excluded. Reserve capacity transactionally before queueing a recovery deployment. Pull the exact image digest, restore the current runtime environment, and verify health before switching ingress.

Acceptance:

- No eligible capacity means no state mutation and a visible explanation.
- The new node gets the service reservation only after the old reservation is safely released or marked unavailable.
- A failed image pull or health check leaves the public route unchanged.
- The successful attempt updates the service's authoritative node and records the failover deployment separately from user deployments.

## User experience

Service settings should show an opt-in failover control only for eligible stateless services, a short description of expected recovery time and cost, and the selected placement constraints. The service page should show the source node, destination node, detection time, current recovery stage, and any operator action needed.

## Risks to resolve before implementation

1. Which OCI registry modes Lodestar should support first: operator-provided registry only, or a bundled registry as well.
2. Where shared ingress runs and how node endpoints are reachable from it.
3. What fencing mechanism is available for self-hosted nodes that may be partitioned from the control plane but still serve traffic.
4. How to define eligible build sources and required secrets for rebuilding on a different node.
5. Whether the first implementation should stop after registry and ingress foundations or include the complete opt-in cold-failover state machine.

