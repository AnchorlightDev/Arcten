# Milestone 3 report: Minecraft hosting

**Acceptance criterion:** *A Minecraft client can connect to a Arcten-hosted Paper server and the administrator can manage it entirely through Arcten.*

**Result: met for everything Arcten controls. One step was not possible in this environment.** Paper's and Mojang's download servers are blocked from the build sandbox by network policy. So the automated end-to-end test installs the **Arcten test server jar** as a Custom JAR.

The test jar is a ~150-line Java program (`tests/e2e/fixtures/mc-test-server`). It:
- runs on a real Java 21 runtime,
- implements the real Minecraft status protocol,
- enforces the EULA,
- reads server.properties,
- writes a world, and
- prints Paper's console lines and answers its stop and save commands.

An independent Minecraft protocol client (`minecraft-protocol`) pinged it successfully through the port Arcten allocated.

**Not yet verified here:**
- Downloading a real Paper build (the Fill API code is tested against a mock).
- A player actually joining and playing. The test jar refuses logins.

Run the checklist at the end on a node with internet access before calling M3 done in production.

## Completed

- **Software:**
  - Paper, Purpur, Vanilla, or a Custom JAR.
  - Each upstream's published checksum is enforced by the node.
  - Java 8/11/17/21/25 is chosen automatically from the Minecraft version, and the image for each is configurable.
- **Creating a server:**
  - Placed by the scheduler (preferring `minecraft` nodes), with CPU/memory reservations.
  - The game port comes from a configurable range.
  - EULA acceptance is required and audited.
  - Common server.properties are set from the form.
- **Runtime:**
  - Java container running as the agent user with all capabilities dropped.
  - Heap is derived from the memory limit; Aikar's flags are optional.
  - Restart-on-crash, but a deliberate stop stays stopped.
- **Lifecycle:**
  - Start, graceful stop (saves the world), restart, kill (with confirmation).
  - "Apply settings" recreates the container from the current settings.
  - The panel flags settings that haven't been applied yet.
  - States shown: Setting up / Starting / Running / Stopping / Stopped / Crashed / Failed / Node offline, all taken from what the node actually observes.
- **Live console:**
  - Output streams from the node and the last 5,000 lines are kept.
  - Commands, command history and log-level colours.
  - Every command is audited.
- **File manager:**
  - Browse, create folders, upload and download (up to 48 MiB), edit text files, rename and delete.
  - Confined to the server folder.
  - Edit-conflict protection: a save is refused if the file changed since you opened it.
- **World storage and backups:**
  - Live backups pause autosave and flush the world first, and record a sha256.
  - Restore verifies the checksum, swaps files atomically, puts the old files back if anything fails, and restarts the server.
  - Delete a backup.
- **Metrics:** players online (from the status ping), CPU and memory every heartbeat, kept for 24 h, with 1 h / 6 h / 24 h charts.

## Tests executed

| Suite | Result | Environment |
|---|---|---|
| API (112, of which 19 are new) | ✅ pass | Real PostgreSQL + Redis. Mock Paper/Purpur/Mojang APIs. Covers placement, ports, EULA, locked properties, JVM argument filtering, lifecycle reconciliation, console, the file-content scrub, and backup/restore state |
| Agent (27, of which 9 are new real-Docker Minecraft tests) | ✅ pass | Real Docker 29.8, Java 21 image built from the host's OpenJDK (Docker Hub is blocked here; CI uses `eclipse-temurin:21-jre`) |
| Playwright (25, of which 7 are new) | ✅ 25/25 | Fresh DB, real agent, real Docker. Create through the form → console shows "Done" → independent client ping → console command → settings applied on restart → files → live backup, delete level.dat, restore → stop/start → audit |

## Bugs found and fixed

1. **Misspelled JVM flag:** `G1HeapWastePercentage` should be `G1HeapWastePercent`. Java refused to start every server using Aikar's flags (the default). Found by the browser test; the panel correctly showed "Crashed" with Java's error. The agent's Docker test now uses Aikar's flags too.
2. **Console showed lines twice** when two polls overlapped (React runs effects twice in development). The console now merges lines by sequence number.

## Known issues / limitations

- **Real Paper/Purpur/Vanilla downloads are untested** against the live APIs (they're only tested against mocks matching the documented formats). If PaperMC's Fill API format differs, servers would fail at the provisioning step with a clear error, and the Custom JAR option is the workaround.
- At the time of this report, TPS wasn't collected. Paper and Purpur tick metrics were added later, preferring Spark's `/spark tps` command and falling back to `/tps` on older builds; mean MSPT comes from `/mspt`, with Spark p95 MSPT added as an additional metric. Vanilla, Bedrock, and custom jars remain unsupported.
- **Backups stay on the node.** Off-node targets and schedules come in M5.
- **A crash-looping server keeps being restarted** by Docker with back-off. The panel shows "Crashed" with the exit code, but nothing stops the loop automatically yet.
- **Changing the jar of a Custom JAR server** isn't supported yet; create a new server instead.
- **Still carried over:** CLI API tokens, password reset, a panel CSP, and reusing archived project slugs.

## Manual check on a real node (before production)

1. Create a Paper server (latest version, 2 GiB).
2. Join it from a real Minecraft client at the address shown in the panel.
3. Confirm the overview shows 1 player.
4. Run `/say hi` from the console and check it appears in game.
5. Back up, break a block, restore, rejoin, and confirm the block is back.
6. Stop from the panel and confirm `world/` has saved (session.lock released).

## Next

**Agent auto-updates**, pulled forward from Milestone 7 at Ben's request. Then Milestone 4 (Velocity and networks).
