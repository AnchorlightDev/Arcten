# The Arcten plugin

One jar for Paper, Purpur (Minecraft 1.18 or newer) and Velocity. Arcten installs it on servers at a
hosting provider such as Shockbyte, once someone with `providers.manage` turns it on, and then keeps it
up to date. Folia, Spigot and BungeeCord aren't supported.

It does three things:

- **Restart countdowns.** Arcten types `arcten restart <seconds left> <seconds in all> [reason]` into the
  console. The plugin shows a boss bar that counts every second, and chat messages at set moments. On
  Velocity it reaches players on every server behind the proxy. `arcten now` and `arcten cancel` end it.
  The plugin never restarts anything itself.
- **Lag reports (Paper and Purpur).** When a tick takes a second or longer, or ticks average 62.5 ms
  (16 a second) over 200 ticks, it writes `plugins/Arcten/lag/<id>.json`: where players are, and the
  chunks with the most entities and block entities, and what the main thread was doing. For that a thread of
  its own looks at the main thread every 25 ms, but only once a tick has taken 150 ms. Then it runs `spark profiler stop --save-to-file`,
  which saves spark's background profile of the last hour, and moves that file next to it. Nothing is
  uploaded to spark's website. One report every 20 minutes at most, none in the first 3 minutes, and the
  last 5 are kept. `arcten report` makes one now. A profile someone started by hand is left alone.
- **Status.** Every 30 seconds it writes `plugins/Arcten/status.json`: its version, the player count, TPS
  and time per tick, whether spark is there, and which lag reports are ready. Arcten reads the file every five minutes.

It opens no port, sends nothing over the network and holds no secret. Its command only works from the
console, also for operators.

Servers run by an Arcten node use the smaller `ArctenMetrics` plugin instead (see `../minecraft-metrics`).

## Changing it

1. Raise `<version>` in `pom.xml`. The plugin has its own version, apart from the panel's. Arcten replaces a jar
   whose version differs, and only then, so a changed plugin with the old version never reaches the servers.
   `apps/api/test/versions.test.ts` fails when that happens.
2. Run `bash deploy/minecraft-plugin/build.sh` (needs Maven and JDK 17 or newer). It runs the tests, builds
   the jar and writes it to `packages/core/src/companion-jar.ts`, which is committed.
