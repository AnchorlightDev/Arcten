# The Arcten plugin

One jar for Paper, Purpur (Minecraft 1.18 or newer) and Velocity. Arcten installs it on servers at a
hosting provider such as Shockbyte, once someone with `providers.manage` turns it on, and then keeps it
up to date. Folia, Spigot and BungeeCord aren't supported.

It does two things:

- **Restart countdowns.** Arcten types `arcten restart <seconds left> <seconds in all> [reason]` into the
  console. The plugin shows a boss bar that counts every second, and chat messages at set moments. On
  Velocity it reaches players on every server behind the proxy. `arcten now` and `arcten cancel` end it.
  The plugin never restarts anything itself.
- **Status.** Every 30 seconds it writes `plugins/Arcten/status.json`: its version, the player count, TPS
  and time per tick, and whether spark is there. Arcten reads the file every five minutes.

It opens no port, sends nothing over the network and holds no secret. Its command only works from the
console, also for operators.

Servers run by an Arcten node use the smaller `ArctenMetrics` plugin instead (see `../minecraft-metrics`).

## Changing it

1. Raise `<version>` in `pom.xml`. Arcten replaces a jar whose version differs, and only then.
2. Run `bash deploy/minecraft-plugin/build.sh` (needs Maven and JDK 17 or newer). It runs the tests, builds
   the jar and writes it to `packages/core/src/companion-jar.ts`, which is committed.
