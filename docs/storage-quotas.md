# Storage reservations and hard quotas

Arcten reserves configured disk capacity during placement. A reservation protects node headroom; a hard quota limits writes to a workload's files. The two controls are related but distinct.

## Minecraft

The server's configured **Disk reservation** also sets the hard byte limit for its persistent `data/` directory. Arcten additionally caps that directory at 10,000,000 inodes. The container writable layer has its own Docker storage limit. Backup archives are stored beside `data/`, outside the world-data quota.

Minecraft placement requires the node agent to report persistent-volume quota support. The agent enforces the data cap with an XFS project quota before downloading or extracting server files. The agent state filesystem must be XFS mounted with `pquota` or `prjquota`, and `xfs_quota` must be installed. The node installer installs the root-owned helper that applies these quotas through a Unix socket restricted to the agent account. Existing nodes must run the current installer once to update that helper; agent auto-updates do not replace this privileged host component.

New servers receive the quota during creation. Existing servers need **Apply** once after upgrading so the quota is attached to their existing data directory. Changing the disk reservation takes effect on the next **Apply**. Reducing a limit below existing usage can prevent further writes; Arcten never deletes world files to make a quota fit.

The node samples quota usage once per minute. The Minecraft overview reports bytes and inode counts against their hard limits, retains a 24-hour history, and raises a warning at 80% or a critical alert at 95% of either limit. These reports require the updated node helper and are omitted when the helper is unavailable or a sample is older than 15 minutes. Monitoring scrapes include fresh usage, configured limits, and the sample timestamp.

## Other workloads

Persistent scheduled-workload directories support configurable byte and inode quotas on the same XFS project-quota filesystem. New persistent schedules default to 10 GiB and 100,000 inodes. Their run and backup behavior is described in [configuration](configuration.md).

Web applications and background workers can also mount an optional persistent directory inside the container. New mounts reserve their configured byte limit in node placement (10 GiB and 100,000 inodes by default) and enforce both limits with an XFS project quota on the agent state filesystem. The directory is stored on the service's current node and survives revisions. While the service is stopped, operators can create manual or scheduled daily/weekly checksum-verified S3-compatible backups and recover them onto another node's stopped service with an empty persistent volume. Scheduled backup jobs wait for the service to be stopped; they do not interrupt a running workload. Retention removes older scheduled copies, and protected recovery points are exempt. Recovery refuses to overwrite existing files and leaves the source volume untouched. Integration with cold failover is not available; Arcten blocks cold failover, volume detachment, and service deletion while this data is attached.

Managed databases use Docker named volumes. Shared database servers receive a hard XFS project quota equal to the server reservation plus the disk reservations of its logical databases; PostgreSQL standbys receive the reserved replication capacity. Legacy dedicated database instances receive a quota based on their database reservation. Each physical volume is capped at 10,000,000 inodes. A new shared database server is not started unless the helper can verify and apply the quota. Placement and replica-target selection require Docker's data root to be XFS mounted with `pquota` or `prjquota` and `xfs_quota` installed. The installer detects Docker's data root and adds it to the privileged helper's restricted write paths.

The worker reconciles existing shared-server and legacy dedicated volumes after deployment and retries failed quota applications hourly. It does not shrink a database-server quota automatically when logical databases are removed. Before applying a cap, the helper checks existing byte and inode use; if the requested cap is already below usage, it refuses the change rather than risk interrupting database writes. No database data is moved or deleted. Existing nodes must run the current installer once so the root helper gains the Docker-volume path and reports the new capability.
