# Disaster recovery runbook

This runbook covers recovery when a node, the control-plane host, or workload data is lost. It describes Arcten's current recovery paths and the limits operators must plan around.

## Set recovery targets

Arcten does not promise a fixed recovery point objective (RPO) or recovery time objective (RTO). The effective RPO depends on the last successful backup or replication checkpoint:

- Daily scheduled Minecraft, database, service-volume, and scheduled-workload backups target at most about 24 hours of change; weekly schedules target about 7 days. A delayed or failed run increases the actual RPO. Service-volume snapshots wait for the service to stop, and Minecraft/backup operations can be deferred while a node is unavailable.
- Shared PostgreSQL physical replication can provide a shorter RPO when the standby is streaming. Check reported replay lag and the last successful status; asynchronous replication can lose transactions that had not reached the standby.
- Control-plane database and master-key archives run daily when the included systemd timer is installed and configured. Keep encrypted copies off the control-plane host.

RTO is installation- and data-dependent. Host replacement, Docker image pulls, restoring large volumes, DNS changes, external firewall changes, and verification all add time. Arcten does not fail back automatically after service recovery or move a stateful workload's live data without an explicit recovery operation.

## Before an incident

1. Configure and monitor S3-compatible backup storage for workload backups. Confirm schedules show recent successful runs and protect important off-node recovery points from Arcten retention.
2. Install the daily encrypted control-plane backup timer and send its output to a separate host or account. Store the matching `age` private key outside the backup destination and control-plane host.
3. Keep node capacity, public addresses, WireGuard connectivity, DNS access, and firewall procedures documented for recovery targets.
4. Record the external fencing method for each stateful node. Loss of agent connectivity does not prove that the old host or database stopped.
5. Run restore drills on a schedule appropriate to the service's RPO/RTO. Measure elapsed recovery time, verify application data and checksums, and record any manual DNS or firewall steps.

Arcten's **protected recovery point** flag prevents the platform's retention worker and normal delete endpoint from removing that backup. It does not enable S3 Object Lock and cannot prevent a bucket administrator, compromised storage credentials, or the storage provider from deleting the object. Use provider-side object lock/versioning and separate credentials when immutable storage is required.

## Recover the control plane

On a replacement host, recover the encrypted Compose environment with the instructions in [production installation](installation.md), then run:

```sh
bash deploy/docker/restore-control-plane.sh --extract-env /path/to/backup.tar.gz.age /path/to/deploy/docker/.env
```

Review the recovered environment, start the Compose stack, then restore the archive:

```sh
bash deploy/docker/restore-control-plane.sh /path/to/backup.tar.gz.age
```

The restore script checks archive members and the matching master key, imports into a staging database, and swaps only after the import succeeds and API health passes. If the restore fails, the live database remains in place. The control-plane archive does not contain Minecraft, database-node, or application-volume data; recover those from their workload backups separately.

## Recover a workload

### Stateless web application

Use the opt-in service failover workflow only when the source is disconnected or persistently unhealthy, the source and target have the required firewall attestations, DNS points through the shared ingress, and an immutable registry image is available on the target. The health-gated path stops a connected unhealthy source before starting its replacement. It does not recover the control plane or shared ingress.

For a stateful web application or background worker, choose a verified off-node volume backup under **Service → Settings → Persistent data backups → Recover service**. Arcten reserves capacity and matching ports, restores the backup to an empty persistent volume on a connected quota-capable node, then starts the last healthy immutable revision. A connected source must report stopped; if it is disconnected, the operator must attest that it has been externally fenced. Arcten never starts the old source after a failed stateful recovery, and it leaves the original source volume untouched. Verify the recovered workload before arranging removal of the old source data. This is a manual cutover; stateful workloads are not eligible for automatic cold failover or continuous replication.

For stateless services without persistent data, deploy the last known-good immutable revision to a healthy node, verify the health check, then move traffic through the configured ingress.

### Minecraft server

Create or select a compatible standalone Java or Bedrock target on the recovery node, keep it stopped, then restore a verified off-node backup from the server's **Backups** page. Arcten verifies the archive checksum and requires source fencing when the source node is unreachable. Keep the target stopped until player traffic has been redirected and the source is confirmed unable to accept writes. Proxies and network members require their own topology-aware recovery; the server-backup restore flow does not recreate a complete Velocity network.

### Managed database

For a shared PostgreSQL standby, inspect replication state and lag before promotion. Automatic promotion is limited to the guarded case where both nodes are connected and the old primary has been confirmed stopped. If the primary node is unreachable, fence its host outside Arcten before manually promoting the standby. Async replication may lose transactions not yet received by the standby.

For backup recovery, choose a compatible target and stop every application using it. Cross-node recovery requires confirmation that the source was stopped or its node externally fenced. Update application bindings or copied connection strings after recovery. MySQL, MariaDB, and Redis do not have physical replication failover; use their verified logical backups.

### Persistent service or scheduled-workload data

Restore to an empty persistent volume on another node. Service-volume backups require the source service to be stopped; scheduled-workload data backups are made from the persistent-data directory. Check the target's XFS quota support and free space before recovery. The source volume remains untouched by cross-node recovery.

## After recovery

1. Verify workload health, data freshness, logs, and required background schedules.
2. Confirm DNS, ingress, node firewall, and WireGuard routes point to the intended target.
3. Keep the old source fenced until you have confirmed that it cannot resume as a second writer.
4. Check alerts and operation history, document the achieved RPO/RTO, and create a fresh recovery point on the recovered placement.
5. Re-enable normal backup schedules and confirm the next backup succeeds.

See [configuration reference](configuration.md) for supported backup schedules, restore acknowledgements, storage requirements, and networking limitations.
