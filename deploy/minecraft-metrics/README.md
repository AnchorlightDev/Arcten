# ArctenMetrics

A tiny Paper/Purpur plugin the Arcten agent installs into Java servers. Every five seconds it writes
`.arcten/metrics.json` (TPS for 1/5/15 minutes, and MSPT mean/min/median/p95/max over the last 100
ticks) using Paper's own API. The agent reads that file instead of typing `spark tps` and `mspt`
into the console, so the console stays clean.

Rebuild after changing the Java source (needs only a JDK 17+; the Paper API isn't downloaded, the
`stubs/` folder has the exact signatures it calls):

```sh
bash deploy/minecraft-metrics/build.sh
```

That rebuilds the jar and regenerates `apps/agent/src/metrics-plugin.ts`, which embeds it.
