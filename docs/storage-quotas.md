# Storage reservations and hard quotas

Arcten reserves configured disk capacity during placement. A reservation protects node headroom; a hard quota limits writes to a workload's files. The two controls are related but distinct.

## Minecraft

The server's configured **Disk reservation** also sets the hard byte limit for its persistent `data/` directory. Arcten additionally caps that directory at 10,000,000 inodes. The container writable layer has its own Docker storage limit. Backup archives are stored beside `data/`, outside the world-data quota.

Minecraft placement requires the node agent to report persistent-volume quota support. The agent enforces the data cap with an XFS project quota before downloading or extracting server files. The agent state filesystem must be XFS mounted with `pquota` or `prjquota`, and `xfs_quota` must be installed. The node installer installs the root-owned helper that applies these quotas through a Unix socket restricted to the agent account. Existing nodes must run the current installer once to update that helper; agent auto-updates do not replace this privileged host component.

New servers receive the quota during creation. Existing servers need **Apply** once after upgrading so the quota is attached to their existing data directory. Changing the disk reservation takes effect on the next **Apply**. Reducing a limit below existing usage can prevent further writes; Arcten never deletes world files to make a quota fit.

The node samples quota usage once per minute. The Minecraft overview reports bytes and inode counts against their hard limits, retains a 24-hour history, and raises a warning at 80% or a critical alert at 95% of either limit. These reports require the updated node helper and are omitted when the helper is unavailable or a sample is older than 15 minutes. Monitoring scrapes include fresh usage, configured limits, and the sample timestamp.

## Other workloads

Persistent scheduled-workload directories support configurable byte and inode quotas on the same XFS project-quota filesystem. New persistent schedules default to 10 GiB and 100,000 inodes. Their run and backup behavior is described in [configuration](configuration.md).

Managed database data uses Docker named volumes. Arcten reserves their configured capacity and alerts on low node disk, but it does not yet enforce per-database-server byte or inode quotas on those volumes. The Docker writable layer is separately limited.
