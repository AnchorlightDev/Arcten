# Changelog

> Entries below the `## 1.0.0` heading are the original pre-1.0 milestone history
> and keep their old `0.1.0` development labels.

## Unreleased

### Added
- **Alert rules that work**: rules on the Alerts page used to be saved and then ignored. They
  now raise alerts. You can choose one service, database, server or node, set the limit for
  CPU, memory, log errors or TPS, and pick which channels hear about it. Rules you already
  made start working with this update. Rules about nodes are for platform administrators.
- **Notification preferences that work**: what you choose on your Account page now decides which
  alerts reach you by email, as a push notification and while the panel is open. Email is
  new: it is off until you turn it on, and only covers what you may see. If you saved your
  preferences before with Email ticked, you will start to get those emails. Minecraft
  servers, uptime monitors and hosting providers have their own line. Deployment succeeded
  and the two about incidents are gone, as Arcten never sent those.
- **Alerts for uptime monitors**: when an address is down twice in a row, Arcten raises an
  alert, sends it to your Discord, email and webhook destinations and as a browser
  notification, and tells you when the address is back. It also shows on the Overview page.
- **See what Claude did**: the activity log now says when an action came through a connected
  app, such as Claude, or an API token, and you can search for its name. Actions from before
  this update don't have it.
- **More for Claude to look at**: connected apps can now read the organisation's health, what
  each service uses, uptime monitors, incidents, scheduled jobs and migrations, find out why
  one of your Minecraft servers crashed, and follow an action until it is done. With manage
  access they can also acknowledge or resolve alerts and run a scheduled job.
- **Connect Claude to all your organisations**: when you connect an app, choose All my
  organisations instead of one. It covers the ones you join later too, and never more than
  your own role in each. Apps you already connected keep their one organisation until you
  connect them again.
- **Alerts for one organisation**: each Discord, email or webhook destination can be limited
  to the alerts of one organisation, under Settings, Notifications. Existing destinations
  keep getting every alert until you change them. Alerts about nodes only go to
  destinations for all organisations.
- **Move a database to another organisation**: a database's page can transfer it, and every
  service linked to it moves at the same time. Nothing is copied or restarted. Backups and
  connection details stay the same. Services without a database already had this, and
  trying to transfer one that has a database now points you to the database.
- **Malware checks for the whole server**: once a day Arcten also looks through mods,
  libraries, plugins in subfolders or turned off, zips, scripts and programs, on every
  Minecraft server. What it finds is on the server's Files page and raises an alert. Known
  malware is refused when you upload such a file, also inside a zip. Settings, logs, map
  pictures and what players built aren't looked at, nor are files over 100 MB (48 MB on
  your own servers).
- **Malware checks for plugins**: Arcten looks through every plugin and datapack on Paper,
  Purpur, Spigot, Folia and Velocity servers for signs of known Minecraft malware, such as
  fractureiser, Skyrage and Hostflow. A find is shown on the server's plugins page and raises
  an alert, and you can mark a false alarm as safe. Known malware is refused when you
  upload a jar and when Arcten installs an update. Nothing is sent to anyone. No check
  finds everything, so still only use plugins from sources you trust.
- **Datapack updates**: Arcten finds the datapacks in a Paper, Purpur, Spigot or Folia
  server's world, matches them to Modrinth, and offers new versions beside plugin
  updates, with the same approval, quiet time restarts and undo. Automatic updates are
  off for each datapack until you turn them on. One that Modrinth doesn't recognise can
  be linked to its page. Datapacks that are folders, not zips, aren't included.
- **PGM updates from dl.pgm.fyi**: link PGM, or its companion plugin Community, to
  its download there, and Arcten offers new builds by approval or automatically.
  These are builds of the latest code, as the site has no others. A server with a
  PGM of its own, from a fork for example, keeps it: Arcten only offers a build that
  has everything the server's one has.
- **Date and time in the server console**: every line shows when it was written, in
  your own time zone, and Copy includes it. Point at the time for the full date.
- **Project logos**: upload an image under Edit on a project's page. It takes the
  place of the initials on the overview, the Projects list and the project itself.
  Large images are made smaller for you.
- **Storage setup for nodes**: `deploy/linux/prepare-node-storage.sh` gives a node disks
  that can enforce limits, so Arcten can place apps on it. It also works in WSL.
- **Tunnel option in the node installers**: add `ARCTEN_TUNNEL=1` on Linux, or `-Tunnel` on
  Windows, and a node that can't reach port 8443 connects through the panel's address.
  On Linux it also works when you run the installer again on an existing node.
- **Graphs on the Resources page**: CPU, memory and network use over the last hour,
  day, week or 30 days, with a CPU and memory trend for each service.
- **Drag and drop in Files**: drop one or more files anywhere on a Minecraft server's
  Files page to upload them to the open folder. Upload also takes several files at
  once, and both ask before replacing a file.

### Changed
- Connected apps are told that more actions are risky, so they can ask you first: anything
  that can stop or restart a server, service or database, run commands, replace plugins, or
  ban or promote players. Logs are now marked as text not to take instructions from.
- **Lag reports name the plugin and its method**: the Arcten plugin now watches the
  server's main thread during a freeze, instead of relying on spark's totals per minute.
  It also covers servers whose spark file is too big to read. A freeze of the whole
  machine is told apart from one in the server, also by comparing servers that froze at
  the same moment. Alerts name the method, and reports say which mob or block took the
  most. This is version 1.5.0 of the plugin, which loads at each server's next restart.
  It was first sent out as 1.4.0 too, so servers that had the old 1.4.0 never got it.
- **New Arcten plugin versions arrive sooner**: servers get the new version within minutes of a
  panel update, not up to 6 hours later, so the next restart loads it. When a lag alert has
  no cause because the server runs an old version, it says whether the new one still has to
  be installed or only needs a restart.
- **Readable alert messages**: Discord and email alerts now have a plain title, say how long
  a problem lasted once it is over, and link to the right page in the panel. Lag alerts show
  what used the time and the method. When no cause is found, they say why. Malware alerts
  name the files, what was found in them and what to do. Generic webhooks get the same as
  extra fields: `data.url`, `data.lag` and `data.found`.
- **Fewer false alarms in malware checks**: a plugin that only takes operator rights away is
  no longer flagged for handling them. Every plugin and file is checked again once.
- **A failed daily restart is tried again**: after 15 minutes, then 30 minutes, 1 hour and
  2 hours, with the full warning to players each time. Cancel the countdown or restart the
  server yourself and it stops trying until the next day.
- **15 minute restart warning**: players are now warned for 15 minutes, not 5, unless you pick
  another time. A daily restart or schedule you already saved keeps its own time.
- **Minecraft server list**: everything fits on a narrow window without scrolling
  sideways, and servers take about half the space on a phone. Plugin updates are
  shorter too.

### Fixed
- **Uptime monitors now check their address.** Nothing ever made the checks, and a monitor
  that was never checked counted as up. Existing monitors start by themselves after the
  update. Results are kept for 30 days. Only public addresses can be checked, and redirects
  are followed unless you expect one.
- The Status and Overview pages now use the same words: degraded when some monitors are
  down, an outage when all are. The Status page refreshes by itself.
- Changes to uptime monitors and incidents show up in the organisation's activity log.
- The audit log shows the address an action came from again in the `arcten` command line
  and to connected apps.
- The activity page shows which entries you are looking at, without stray characters.
- A node that connects through the panel's own address no longer drops its connection every
  90 seconds. That cut build logs short and failed commands run from the console.
- If a node does lose its connection during a build or another job, the rest of the log and
  the result now arrive once it's back. Needs the new agent.
- Apps on a Cloudflare Tunnel address are told that visitors use HTTPS. Before, some sent
  people to `http://` pages and left sign-in cookies unprotected. Needs the new agent, and
  reaches each app the next time it's deployed.
- The first web app on a new node no longer fails because Traefik, which passes web traffic
  to apps, isn't there. Arcten now downloads it. When its settings change, the running copy
  is only replaced once the new one is downloaded.
- The Linux node installer now installs `git`, `xfsprogs` and Docker Buildx if they are
  missing. Without them, builds or disk limits failed later on.
- **Import data** on a database's page now works. Before, every import failed. It copies an
  outside PostgreSQL, MySQL, MariaDB or Redis database, puts the old data back if loading
  fails, and deletes the saved source password when it ends. Needs the new agent.
- Backups and restores of Redis databases with keys in them no longer fail.
- Creating the first MySQL or MariaDB database on a slower node no longer fails with "Access
  denied for user 'root'". Arcten now waits until the server has finished setting itself up.
- A new database can be linked to a service straight away. Before, Arcten said it had "no
  verified private endpoint" until someone had opened its connection details.
- Setting up a node on Windows no longer shuts down WSL, which stopped Docker Desktop and
  every container on the PC. It also keeps your other settings in `/etc/wsl.conf`.
- The update guide no longer says that the installer changes a node's gateway address.
- **"Insufficient disk" on a node with plenty of space**: Arcten now looks at the disk that
  holds your programs' data, not always the system disk, and no longer counts the space a
  program has used twice. The system disk still raises an alert when it fills up. Needs the
  new node agent.
- Project and deployment names line up in deployment lists, whatever the status says.
- The Logs page opens again. It failed as soon as any service had a stored log. The
  API for an uptime monitor's past checks had the same fault.
- When a file can't be uploaded or downloaded, the Files page says why.
- Opening a service's live log again no longer stores the same lines twice.
- Stored service logs are deleted once they are older than the organisation keeps
  them, 30 days unless you set it. The setting was saved but never applied.
- The newest point of the Resources graphs no longer dips while services are still
  reporting.
- A service log line that arrives without a time no longer stops the lines around
  it from being stored.
- Alerts are no longer resolved and raised again on every check when the database's
  clock runs slightly behind the worker's.
- The Projects list shows how many services each project has, instead of a dash.

## 1.4.0 (2026-12-28)

### Added
- **One system for all your Minecraft servers**: what Arcten does for Shockbyte
  servers now also works on the servers on your own nodes. Each one has a new
  "Restarts and updates" tab with restarts that warn players first, a daily restart
  at its quietest hour, player activity, new Paper, Purpur and Velocity builds, the
  Arcten plugin and lag reports. The Minecraft list shows each server's next restart,
  and updates for both kinds of server are approved together.
- **Automatic plugin updates on Shockbyte servers**: choose which plugins update by
  themselves, or all of them. New versions load at the next restart. Your own servers
  keep the choices you made before.
- **Plugin updates from GitHub releases**: plugins whose jars are attached to GitHub
  releases are now matched and updated too, by approval or automatically. With a GitHub
  account connected under Settings, Integrations, Arcten finds your own plugins in its
  repositories by itself, private ones included. Any other repository counts when the
  jar names it as its website, or when you link the plugin to it.
- **Undo a plugin update**: the jar an update replaces is now kept on the server, in
  `arcten-old-plugins`, one per plugin. "Undo update" puts it back. After a restart
  Arcten reads the start of the server's log, and shows and alerts you when an updated
  plugin didn't load or the server didn't come back. Only the jar goes back: settings
  or data the newer version changed stay as they are.
- **Players on every server**: see who joined lately, the operators, the allowlist and
  bans, and kick, ban, unban, allowlist or op a player on one or several servers at
  once. It works for Shockbyte servers too, and for Bedrock players who join through
  Floodgate. You can also turn the allowlist on or off. The list shows who is online,
  and only they can be kicked. Where the network's Velocity proxy runs LiteBans, kicks,
  bans and unbans go through the proxy, so they count on every server behind it.
- **Scheduled commands**: send announcements and console commands to one or several
  Minecraft servers at set times, only while players are on if you like. The list
  shows how the last run went on each server, and a run that didn't arrive raises an
  alert.
- **Turn plugins on or off on a schedule**: a schedule can now also turn plugins on or
  off and restart the server with a warning to players, again and again or once at a set
  date and time. For example, turn an event's plugin off and restart when the event
  ends. The plugin keeps its settings and data, and another schedule can turn it on
  again. The "Scheduled commands" page is now called "Schedules".
- **More alerts, for both kinds of server**: a restart or software update that failed,
  a plugin that couldn't be updated, a Shockbyte server that crashed, and Arcten being
  signed out of Shockbyte or unable to reach it for 15 minutes.
- **MCP**: `list_server_upkeep` and `provider_plugin_auto_update`, and the restart,
  update and plugin tools also take your own servers. New: `provider_undo_plugin_update`,
  `list_minecraft_players`, `list_online_players`, `manage_minecraft_player`, `list_scheduled_commands`,
  `save_scheduled_command` and `run_scheduled_command`.

### Changed
- Plugins on your own Paper, Purpur and Velocity servers are now found on Hangar too,
  and updates are approved in the same list as for Shockbyte. Mods are unchanged.
- A plugin whose build left `${project.version}` as its version now shows the version
  from its file name.

### Fixed
- Alerts about Shockbyte servers, such as lag, were sent as notifications but never
  shown in the alert list or counted in the overview.

## 1.3.0 (2026-12-26)

### Added
- **Connect Claude by URL**: the MCP server now also runs on your Arcten server, at
  your panel's address followed by `/mcp`. Nothing needs installing: add the URL
  as a connector in Claude and sign in with your Arcten account, or use an API
  token. See [Connecting Claude with MCP](docs/mcp.md).
- **Sign in to connect an app**: when Claude connects, Arcten asks you which
  organisation it may see and whether it may only read or also manage, and has you
  confirm your password. It can never do more than your own role allows.
- **Connected apps**: Settings > Security lists the apps you have connected. You
  can disconnect one at any time, and it loses access straight away.
- **Shockbyte console**: a server at Shockbyte now has its own page in Arcten.
  Choose its name in the Minecraft list or under Providers to see its recent
  console output and send commands. Output is refreshed every few seconds.
  Sending a command needs permission to manage providers, and each command is
  recorded in the audit log.
- **Player activity for Shockbyte servers**: Arcten now records how many players
  are on each Shockbyte server about every five minutes and keeps it for 35 days.
  The server's page shows the average for each hour of the day and, after three
  days, names the quietest hour.
- **Restarts with a warning for Shockbyte servers**: start a countdown from the
  server's page and Arcten warns players before it restarts the server, with chat
  messages and, on Java Edition, a boss bar. You can give a reason and cancel at
  any time. The countdown runs on Arcten's worker, so it carries on when you
  close the page. Velocity has no console command that reaches players, so a
  Velocity proxy restarts without an in-game warning.
- **Daily restarts for Shockbyte servers**: have a server restart every day at its
  quietest hour, worked out from its player counts, or at a time you choose. A
  stopped server is left stopped.
- **Files for Shockbyte servers**: the Files button on a Shockbyte server's page
  opens its files. Browse folders, open and edit text files with a review of
  your changes before saving, upload and download files up to 256 MB, make
  folders, rename and delete. Anyone who can see the server can browse. Opening,
  downloading and changing files needs permission to manage providers, because
  server files hold passwords, and every change is recorded in the audit log.
  Each action is passed on to Shockbyte, so it takes a moment.
- **Paper, Purpur and Velocity updates for Shockbyte servers**: Arcten now works
  out which build each Shockbyte server runs, by reading the server's own files,
  and checks PaperMC and Purpur for a newer one every six hours. Shockbyte can be
  some days behind, so only builds it offers count as an update; the Software card
  mentions a newer one it doesn't have yet. A server with a
  newer build gets an "Update available" badge in the server lists, and its page
  has a Software card with the builds and an update button. Shockbyte restarts
  the server to apply an update, so players are warned first with the same
  countdown as a restart, and you can cancel it. A stopped server is updated
  straight away. Afterwards Arcten checks that the server came back on the new
  build and tells you if it didn't. Updating needs permission to manage
  providers and is recorded in the audit log.
- **Newer versions**: the Software card also names a newer version when one is
  out. A Velocity proxy can be moved to it from Arcten. A game server's Minecraft
  version is not changed from Arcten, because the world is converted and can't go
  back: take a backup and change it in Shockbyte's panel.
- **Update several servers at once**: the Minecraft page lists every provider
  server with a newer build. Tick the ones you want and update them together. Each server
  gets its own countdown, and the page says for each one whether its update
  started.
- **Install a plugin on several servers**: Minecraft > Install a plugin puts one
  jar on as many Shockbyte servers as you tick. A new version of a plugin
  usually has a different file name, so Arcten reads each server's plugins
  folder, works out which jar is the older version, and removes it once the new
  one is uploaded. You can change what is replaced on each server, and Arcten
  asks you to choose when it can't tell. A restart with a warning can follow, so
  the plugin loads.
- **Plugin updates from Modrinth, Hangar and SpigotMC for Shockbyte servers**:
  a server's page now lists its plugins and the newer versions there are for its
  Minecraft version, and the Minecraft page lists the updates on every server.
  Arcten looks four times a day. A plugin is matched by its file's checksum or by
  the page it names itself. For any other, choose "Link to its page" and paste
  the address once: it counts on all your provider servers. Betas aren't offered.
  Paid plugins and ones hosted elsewhere are listed with a link to download them.
- **Approve plugin updates, and load them at a quiet time**: nothing is installed
  until you tick it and press the button. Arcten checks each download, puts the
  new version up and then removes the old one. A plugin loads when the server
  starts, so choose when it restarts: at its quietest hour, once there are three
  days of player counts, now after a warning, or whenever it next does.
- **Next restart in the server list**: each Shockbyte server in the Minecraft list
  shows when it next restarts and why: a countdown, plugin updates at the quiet
  time, or its daily restart.
- **Follow plugin updates in the list**: the Plugin updates list on the Minecraft
  page says what each server is doing: waiting its turn, installing 2 of 3, or
  installed and when it restarts. It ticks off each plugin, and says why one
  failed. When the new version is already on the server beside the old one,
  installing the update again checks that file and removes the old one.
- **The Arcten plugin and spark on Shockbyte servers**: choose the servers on the
  Minecraft page, and Arcten installs its own plugin on them, plus spark where the
  server doesn't include it (Paper and Purpur have it since Minecraft 1.21).
  Nothing is installed until you ask. After that Arcten keeps both there and its
  own plugin up to date, without restarting a server by itself. With the plugin
  running, restart countdowns tick every second and work on Velocity proxies too,
  and the server's page shows ticks per second. It needs Paper, Purpur (Minecraft
  1.18 or newer) or Velocity, opens no port and sends nothing over the network.
- **What caused the lag**: when a Paper or Purpur server freezes for a second, or
  runs below about 16 ticks a second, the Arcten plugin has spark save its profile
  and notes where players, mobs and hoppers were. Arcten then works out whether a
  plugin, a part of the game, memory or the machine was behind it, and where in the
  world to look, with the players nearby. The server's page lists what was found,
  an alert is raised, and **Check now** makes a report on request. Nothing is
  uploaded to spark's website. Servers get this with version 1.1.0 of the plugin,
  which loads at their next restart.
- **Logos**: servers show the logo of the software they run (Paper, Purpur, Folia,
  Velocity, Waterfall, Fabric, Forge or NeoForge), and plugins show their logo
  from Modrinth, Hangar or SpigotMC.
- **Provider servers live under Minecraft**: a Shockbyte server's page, its files,
  software updates and the plugin install are now part of the Minecraft section,
  beside your other game servers. Providers is only for connecting accounts and
  discovering servers. Old links to a server's page still work.
- **More MCP tools**: Claude can now work with Minecraft servers (status, console,
  commands, metrics, backups, networks), servers at external hosting providers,
  deployments and their logs, and off-node backups.
- **Confirm before a Shockbyte server starts, stops or restarts**: the buttons now
  ask first and say what happens to the players on it.
- **Why a Shockbyte server's status is unknown**: the Minecraft list and the
  server's page now give the reason, for example that Arcten's provider service
  isn't running or the Shockbyte sign-in has ended.
- **Shockbyte in Claude**: ask Claude to read a Shockbyte server's console, run a
  command, restart it with a warning, set its daily restart, update Paper, Purpur,
  Velocity or plugins, or say what caused its lag. Claude can list files but not
  open them. Connections with **Read and manage** can now do this: a new
  permission, "Run provider servers", covers it without giving access to files or
  the provider account. Apps that are already connected have to be disconnected
  and connected again to get it.
- **Change a shared database server's limits**: platform administrators get a
  Change limits button on the page of any database that runs on a shared server.
  It sets the CPU and memory for the whole server and takes effect straight away,
  without a restart. It is refused when the node cannot give that much, or when
  the new memory limit is too close to what the server is using now. The node
  needs the updated agent before the change can be applied.

### Changed
- **MCP tools say what they do**: each tool is marked as read-only or as able to
  change things, so Claude can ask before it stops a server or cancels a deployment.

### Fixed
- **Uploads over 10 MB**: the panel cut any upload at 10 MB on its way to the
  API, so a larger server jar or file failed to upload. Uploads now pass through
  whole. The panel also no longer gives up on a request that is quiet for more
  than 30 seconds, which a large file transfer can be.
- **Resource usage page**: the page showed "Something went wrong" whenever a
  service had reported its memory use in the last five minutes. It now loads and
  adds up memory correctly.
- **Game servers on the Overview**: the Game servers tile only counted servers on
  your own nodes. It now includes Minecraft servers at a hosting provider such
  as Shockbyte, the same ones the Minecraft list shows. One that has crashed
  appears under Needs attention, and one the provider hasn't reported on for
  ten minutes counts as degraded. The summary line says how many are at a
  provider, so "workloads on 1 node" stays true.
- **Files and dialogs on phones**: in a server's files, names and their buttons now
  fit on the screen together. Dialogs no longer run off the right edge on pages
  with a wide table.
- **Two versions of a plugin after a failed update**: when an upload to a Shockbyte
  server failed part way, the new jar could stay beside the old one. Arcten now
  takes it off again, or says that both may be there. On "Install a plugin", the
  Install button waits until Arcten has read each server's plugins, so the old
  version is always found.
- **Late restarts**: a Shockbyte restart that came due while Arcten was off no
  longer happens as soon as Arcten is back. It is skipped, and plugin updates
  waiting for a quiet time wait for the next one. A server that is being stopped
  isn't restarted, and restarting one by hand settles updates that were waiting.
- **Files in another encoding**: opening and saving a file that isn't UTF-8 on a
  Shockbyte server damaged its special characters. The editor now refuses such a
  file and offers the download.
- **Slow uploads to Shockbyte**: an upload that took over five minutes was cut off.
  It now has fifteen.
- **Provider service stopped after an update**: an Alpine update shifted the user
  number Arcten's containers run as, so the provider service could no longer
  write to its own folder and every Shockbyte server showed "unknown". The number
  is now fixed, and updating repairs folders that belong to the old one,
  including the one the worker keeps domain routing in.

## 1.2.0 (2026-12-25)

### Added
- **External hosting providers, starting with Shockbyte**: connect a Shockbyte
  account from the new Providers page and its servers appear in the Minecraft
  list next to your own. You can see whether each one is online, how many players
  are on, and start, stop or restart it. Shockbyte proxies are listed under
  Networks.
- **Link and code sign-in for providers**: approve the sign-in on Shockbyte's own
  page, on any device. Arcten never sees the password, and each connection keeps
  its own private login.
- **Provider runner**: a separate, locked-down service runs Shockbyte's official
  CLI for a fixed list of actions. The CLI is downloaded on first start and isn't
  bundled with Arcten.
- **Migration plans**: plan a move from a provider to one of your nodes and check
  that it's ready. Arcten can't copy the files or backups yet, so a started
  migration stops with an explanation and leaves the original server alone.
- **Platform console**: a Console page where platform admins can read the logs of
  Arcten's own containers. It needs access to Docker, which the API doesn't have
  in the standard Docker install, so the list is empty there for now.
- **Provider commands in the CLI**: list and check providers, and list or discover
  their servers.

### Changed
- **Environment variable changes redeploy the service**: a running service picks
  up new values without a manual redeploy. Build-time changes rebuild the running
  commit, and production asks for confirmation first.
- **Faster upgrades**: only the apps a commit changed are rebuilt, and services
  that didn't change keep running.
- **Automatic Docker clean-up on nodes**: every 6 hours the agent removes build
  cache and leftover untagged images older than 7 days, so they don't fill the
  disk.
- **Security updates**: every dependency with a known high or critical
  vulnerability is updated. This includes a new major version of `zod`, so the
  wording of some validation messages has changed. The images are updated
  too, and GitHub now checks all four of them for known vulnerabilities.

### Fixed
- New and revoked SFTP credentials now reach the node straight away. Before, they
  only took effect when the node next reconnected.
- A network's proxy shows its address again.
- The panel no longer reloads itself the first time you open it in a browser, which
  could wipe what you had started typing on the setup or sign-in page.
- The Activity page's filters have names that screen readers can announce.
- Log and console boxes can be scrolled with the keyboard.
- An agent update never labels an offline node as its canary. The first node updated
  was always an online one, but the page could point at the wrong node.
- The API description and the typed API client cover every current route.
- Files keep Linux line endings when deploying from Windows, so the updater no
  longer refuses an update because of them.
- GitHub checks run again. A pnpm version conflict stopped every run during setup.

## 1.1.0 (2026-12-20)

### Added
- **WebSocket tunnel for agent gateway**: nodes behind firewalls or NAT can now
  connect to the control plane over `wss://` through the existing HTTPS endpoint,
  bypassing the need for direct port 8443 access. Set `"tunnel": true` in the
  node's config to enable it. Auth replicates the mTLS trust model at the
  application layer (cert PEM + RSA-SHA256 signature).
- **Centralized log aggregation and search**: new Logs page with full-text search
  across service console output, filterable by service, severity, and time range.
  Logs are persisted to the database from SSE streams.
- **Uptime monitoring and incident management**: create HTTP/HTTPS monitors with
  configurable intervals and thresholds. Automatic incident creation on failure,
  with a public-facing Status page showing current and historical uptime.
- **Resource usage dashboard**: new Resources page showing CPU, memory, and disk
  utilization across nodes and services, with historical snapshots.
- **Alert rules and notification channels**: configurable alert rules that trigger
  notifications via email, webhook, or Slack when thresholds are crossed.
- **MCP server for Claude integration**: new `@arcten/mcp` package exposes
  services, nodes, deployments, logs, and monitoring data to Claude via the Model
  Context Protocol.
- **CLI commands**: `logs`, `alert-rules`, and `audit` commands added to the CLI.
- **Real-time SSE event bus**: Redis pub/sub-backed event bus for pushing
  platform events to connected browser clients.
- **API rate limiting**: per-token and per-IP rate limiting for all API endpoints.
- **Step-up MFA verification**: destructive operations (deleting services,
  databases, and projects) now require a fresh TOTP confirmation.
- **Account page**: users can view and update their profile, manage notification
  preferences, and review active sessions.
- **Overview page enrichment**: the dashboard now shows recent activity, resource
  summaries, and uptime status at a glance.
- **Branch dropdown in settings**: service settings and platform update tracking
  now show a dropdown of available branches from the connected GitHub repository.
- **Shared core domain model**: new `@arcten/core` package centralizes
  permissions, deployment states, operation kinds, role definitions, event types,
  and service status across API, agent, and web.
- **Database transfer on service creation**: services can be created with a
  database transferred from another project.
- **Deployment pipeline stage tracking**: API responses now include per-stage
  progress for active deployments.
- **Cloudflare Tunnel repair endpoint**: API endpoint and UI button to
  re-register the Cloudflare Tunnel routing rule for a node.

### Changed
- Agent secret scrubbing now redacts credentials from container output before
  forwarding to the control plane.
- Agent detects container init processes and reports them as metadata.
- The Docker build includes a CLI image target for tooling.
- The host updater script writes bash to a temp file for PowerShell 5.1
  compatibility and passes `safe.directory` to git calls.
- Deploy archive now includes `.git` so the platform updater can identify the
  installed commit.

### Fixed
- Resource usage query used a non-existent `status` column instead of
  `observed_state` on the services table.
- Database resource usage query referenced a wrong column name.
- Migration 0095 (service_logs) now enables `pg_trgm` before creating the
  trigram index, and fixes a foreign key reference.
- Overview page handles missing uptime tables gracefully and formats error
  messages consistently.
- Platform updater no longer schedules an update for a commit that is already
  installed.
- Compiled `@arcten/core` to JS so Docker node_modules imports work without
  TypeScript.
- SQL `NULL` fragment uses uppercase for consistency.
- Incidents clear `resolved_at` on re-open; status page display fixes.
- Seven additional bugs from full-repo audit (commit d4c6b6c).

## 1.0.0 — First stable release (2026-11-14)

First stable release of Arcten. This version marks the development milestones
below as shipped and promotes the platform out of early access. It includes
identity and access controls (RBAC, MFA/TOTP, OIDC/Entra SSO), mutual-TLS node
enrollment, Git and digest-pinned OCI web deployments, a Dockerfile-free build
engine for Node.js and static sites, Minecraft Java and Bedrock hosting with
Modrinth plugins/mods and additional ports, Velocity networks, managed
databases (PostgreSQL/MySQL/MariaDB/Redis), managed SFTP, monitoring and
alerts, signed agent updates, workspace branding, and configurable off-node
backups.

## 0.1.0 — OIDC / Entra ID sign-in (spec §7)

### Added
- **OCI image registry support (foundation)**: service builds can push immutable image references and agents can pull them on any node. Configure an operator-managed registry in the API environment; this enables image availability, not failover routing.
- **Scheduled Minecraft backups**: per-server daily or weekly schedules, configurable
  retention for scheduled archives, and automatic cleanup on the source node. Manual
  backups are never pruned by schedule retention. Off-node storage remains planned.
- **GitHub agent releases**: successful `main` CI runs publish versioned, signed
  agent packages as GitHub Releases when agent code or its protocol changes. A
  platform administrator can preview and import a public release from Nodes →
  Agent updates; Arcten verifies the trusted signing key and bundle version,
  then uses the existing publish and rollout policy. Local package upload remains
  available for private releases.

- **First-class Microsoft Entra ID**: a provider preset in the OIDC settings
  (enter a Directory/tenant ID → the issuer is filled in, or use `common` for any
  work/school account), and the verifier now accepts Entra's **multi-tenant
  issuer** (the `{tenantid}` template in the discovery document is matched against
  the token's real tenant GUID). Entra's `preferred_username` is already used when
  no `email` claim is present.
- **Single sign-on via OpenID Connect**, including Microsoft Entra ID:
  authorization-code flow with **PKCE**, id_token verified against the provider's
  **JWKS** (RS256), issuer, audience, expiry and nonce. A matched (verified-email)
  Arcten user is signed in; unknown emails are rejected unless **auto-provision**
  is enabled — preserving invite-only by default.
- API (`oidc.ts` + `routes/oidc.js`): discovery + JWKS with caching, a pure
  `verifyIdToken`, `/auth/oidc` (login-page availability), `/auth/oidc/start`
  (PKCE + sealed flow cookie → provider), `/auth/oidc/callback` (verify → sign in →
  redirect), and platform-admin `GET`/`PUT /settings/oidc` (validated against
  discovery; secrets encrypted at rest). Every SSO sign-in is audited.
- Panel: a **Sign in with …** button on the login page (with error surfacing), and
  a **Single sign-on (OIDC)** card in Settings → Integrations (issuer, client id,
  secret, label, auto-provision, and the redirect URI to paste into the IdP).
- Tests: 6 unit (id_token verification: valid, array aud, wrong nonce/aud/issuer/
  expiry, tampered signature, unverified email, preferred_username fallback; PKCE)
  and 4 integration (disabled status, platform-only config, start-when-unconfigured,
  callback bad-state redirect).

### Fixed
- **Persistent web/worker volumes are now writable by the container.** A bind mount is
  not chowned to the image user the way a Docker named volume is, so a service whose
  image runs as root (no `USER`) or as a numeric uid could not write its own volume and
  crashed at startup with "permission denied". On deploy the agent now gives the volume
  to the container's user (resolved from the image's `Config.User`, root when unset) via
  a new `chown` operation on the root quota helper, which validates the path the same way
  as the quota operations. A named user whose id can't be resolved is left as is and logged.

## 0.1.0 — Monitoring & alerts (Milestone 5)

### Added
- **Monitoring overview** (`GET …/monitoring/overview`): health counts across
  services, Minecraft servers, databases and nodes (totals + unhealthy/offline),
  plus active-alert and critical-alert counts.
- **Alerts** (migration `0017`): the worker evaluates conditions every ~20s and
  upserts one alert per problem (offline node, failed/unhealthy service, crashed
  Minecraft server, failed database), deduped by a key, and **auto-resolves** when
  the condition clears. Node alerts are platform-wide. API: list (active/resolved),
  acknowledge and resolve (audited; `service.operate`, platform-only for node
  alerts).
- Panel: the **Monitoring** page is now live — health tiles and an active-alerts
  list with acknowledge/resolve; the Milestone-5 badge is gone.
- Tests: 4 integration (overview counts, alert raise + dedupe across passes, ack
  then resolve, and auto-resolve on recovery).

### Notes
- Notification channels (email/Discord), Prometheus export and TPS are still to come.

## 0.1.0 — Workspace branding; roomier layout

### Added
- **Per-workspace branding** (migration `0016`): each organisation can set a
  display name, an **accent colour** and a **logo** (an https URL or a small
  uploaded image). The accent recolours the whole panel for the active workspace
  and the logo replaces the initial in the switcher. `PATCH /organizations/:orgId`
  (org-admin, audited); `brandColor`/`logoUrl` are returned by the org endpoint and
  `/auth/me`. Settings → Organisation is now an editable **Workspace & branding**
  card with a colour picker, logo upload/clear and live preview.
- Tests: 2 API (set/clear accent + logo surfaced on `/auth/me`, hex/URL validation,
  and `org.members.manage` enforcement).

### Changed
- Roomier layout: wider content column (`max-w-7xl`) and larger page gutters, so
  pages feel less cramped on big screens. Sidebar footer now shows the pinned 0.1.0.

## 0.1.0 — Port bind address; WireGuard deferred

### Added
- `ARCTEN_AGENT_BIND_IP`: bind every published port on a node to one host
  interface (e.g. a LAN address), so a database or other workload isn't exposed on
  every interface. Default is unchanged (all interfaces).

### Notes
- WireGuard multi-node private networking (§18.5) is **deferred**: it's only needed
  for private traffic *between different nodes*. Single-node and same-node
  dependencies use Docker's bridge; cross-node reach uses the node address, and
  `ARCTEN_AGENT_BIND_IP` plus a firewall covers LAN exposure.

## 0.1.0 — Managed databases (spec §9)

### Added
- A new first-class workload: **managed databases** — PostgreSQL, MySQL, MariaDB
  and Redis, each run in a container on a node with a **persistent named volume**,
  a reserved port, and a generated password **encrypted at rest and injected at
  dispatch** (never stored in the operations table, via a new `dbSecret` inject).
- Migration `0015_databases`: `managed_databases` with engine/version/image,
  credentials, placement, lifecycle and resource reservation.
- Agent `database.ts`: a pure `engineConfig` (per-engine port, data dir, env,
  command) plus a `Databases` controller (`db.provision` / `start` / `stop` /
  `restart` / `remove` / `status`), on its own operation lane.
- API `routes/databases.ts`: engine catalogue, list/get (live state refreshed from
  the node when online), create (places, reserves a port, provisions, starts),
  start/stop/restart, a **reveal-connection** endpoint (audited; builds the
  engine's connection string) and delete (removes the container and its volume).
  Create/operate need `service.deploy`, reveal needs `secret.reveal`, delete needs
  `database.delete`.
- Panel: a **Databases** section — list, a create wizard (engine/version/resources,
  Ungrouped-aware) and a detail page with status, start/stop/restart, a connection
  reveal (copyable connection string) and confirmed delete.
- Tests: 4 agent unit (engine config, container/volume naming) and 6 API
  integration (create with encrypted password + reserved port, connection reveal
  for Postgres and Redis, RBAC for create/reveal, lifecycle + confirmed delete).

### Notes
- Engine-specific backup/restore (pg_dump, mysqldump, Redis save) is a follow-up.

## 0.1.0 — Minecraft plugins & mods via Modrinth (spec §11.6)

### Added
- Install plugins/mods onto a Minecraft server from **Modrinth**, list what's
  installed, upload a jar, and remove them. Files go to the right folder for the
  software — `plugins/` for Paper/Purpur/Velocity, `mods/` for Fabric/Forge/
  NeoForge; Vanilla reports no plugin support.
- API (`modrinth.ts` + `routes/mc-plugins.ts`): search Modrinth filtered to the
  server's loaders and version, list a project's compatible versions, install by
  version (the node downloads the jar and verifies its **sha512**), upload a jar,
  list installed, and remove. Install/upload/remove require `mc.plugins.manage`
  (via the §6 resolver); browsing/listing is open to members. All changes audited.
- Agent (`minecraft.ts`): `mc.plugins.list` / `mc.plugins.install` (checksum-
  verified download into the plugin dir) / `mc.plugins.delete`, confined to the
  server's `plugins/`·`mods/` folder with filename validation; on the fast op lane
  so they don't queue behind backups.
- Panel: a **Plugins** tab on each Minecraft server — search Modrinth with icons
  and install, see installed jars, upload a jar, and remove, with restart notices.
- Tests: 4 agent unit (list/remove/validation), API unit (loader/dir mapping),
  and 4 API integration (vanilla unsupported, install refused on vanilla, dispatch
  to an offline node, and `mc.plugins.manage` enforcement via a server grant).

### Notes
- Modrinth search/version calls hit `api.modrinth.com` (configurable via
  `ARCTEN_MODRINTH_API`); covered by mapping unit tests, with the live calls
  exercised in use. Hangar support can follow behind the same provider shape.

## 0.1.0 — Build engine: Node.js and static sites without a Dockerfile (spec §10.2)

### Added
- Services can now be built from source with an auto-detected **builder** instead
  of a hand-written Dockerfile:
  - **Node.js** — the agent detects the package manager (npm / pnpm / yarn) and
    the build/start scripts, installs dependencies, runs the build, and starts the
    app. Optional overrides: build command, start command, Node version.
  - **Static site** — builds, then serves the output directory with `serve` on
    `$PORT` (React/Vite/Next export, or plain files with no build step). Created
    services are typed `static_site`.
- Migration `0014_builders`: `builder`, `build_command`, `output_dir`,
  `runtime_version` on services.
- Agent `builders.ts`: runtime detection + a pure Dockerfile generator (multi-
  stage for static), wired into `image.build`; the Dockerfile builder is unchanged.
- Panel: the service create wizard now offers **Node.js / Static site / Dockerfile**
  with the relevant fields (Node version, build/start command, output directory).
- Tests: 11 agent unit (generator for npm/pnpm/yarn, overrides, version fallback,
  missing start/build errors, traversal guard, detection) and 2 API (create a
  Node.js service and a static site).

## 0.1.0 — Usability: ungrouped resources, GitHub auto-setup, auto public IP, motion

### Added
- **Ungrouped resources**: services, Minecraft servers and networks can be created
  without first making a project. Each organisation gets a hidden default
  "Ungrouped" project (created on first use via `POST …/projects/ensure-ungrouped`,
  a real project so RBAC/slugs/listing are unchanged); it's excluded from the
  Projects list and the create wizards offer "Ungrouped (no project)". Migration
  `0013_ungrouped`.
- **One-click GitHub App setup** (manifest flow): instead of registering an app
  and pasting an App ID, slug, webhook secret and private key, a platform admin
  clicks "Set up GitHub App automatically" — Arcten hands GitHub a manifest,
  GitHub creates the app and redirects back, and Arcten exchanges the code for
  the credentials and stores them encrypted. Manual entry stays as a fallback.
  (`POST /settings/github/manifest` + `…/exchange`, callback page in the panel.)
- **Automatic node public IP**: the address is detected from where the agent
  connects — the enrollment request's source IP, refreshed from the gRPC peer on
  each connect — so the Add-node field is now optional (set it only to override).
  Loopback/unspecified addresses are ignored; a manually set IP is never
  overwritten.
- **Motion**: page content fades up on navigation, modals pop, cards transition
  their borders, buttons give press feedback, with a staggered-list utility — all
  under `prefers-reduced-motion`.

- **Windows agent setup** (`deploy/windows/install-agent.ps1` + README): a
  PowerShell script that sets up Docker Desktop + WSL2 and installs/enrols the
  (Linux) agent inside WSL — the supported way to run an agent on a Windows host
  for dev/testing. Native Windows hosting remains unsupported.

### Tests
- 6 API/unit: Ungrouped project (idempotent, hidden from the list), GitHub
  manifest (builder, platform-only, bad-state exchange), and public-IP detection
  (routable vs loopback, gRPC peer parsing).

## 0.1.0 — Native Bedrock hosting (spec §12)

### Added
- Migration `0012_bedrock`: Bedrock is a first-class edition sharing the
  minecraft_servers table — adds an `edition` column, makes `java_version`
  optional and allows `software = 'bedrock'`.
- API `bedrock.ts` + routes: a Bedrock catalogue (admin-filled, since Mojang
  publishes no stable download API) and `POST …/minecraft/bedrock` — resolves a
  download from an operator URL + SHA-256 or the catalogue, places the server,
  reserves a **UDP** game port (default pool 19132–19232), and provisions it.
  Bedrock has no Java runtime, so no JVM settings; players are reported as
  "unknown" rather than fabricated (there's no Bedrock status query).
- Agent `bedrock.ts` + provisioning branch: downloads and checksum-verifies the
  Bedrock server zip, extracts it (worlds and edited configs preserved on
  update, zip-slip refused), writes a Bedrock-format server.properties with the
  listener fixed, and runs the native `bedrock_server` in a small Linux image
  over UDP. Shares lifecycle, console, files, backups and additional ports with
  Java. ssh2-style: the agent uses pure-JS extraction (adm-zip).
- Panel: an **Edition** (Java / Bedrock) choice in the create wizard, with a
  Bedrock source picker (catalogue version or custom download) and
  Bedrock-appropriate settings; server pages show the edition and UDP port.
- Tests: 5 API (catalogue, create from custom download on a UDP port, create
  from a catalogued version, unknown-version and missing-download refusals, EULA)
  and 4 agent unit (server.properties serialiser, zip extraction + preservation).

### Notes
- Real Bedrock downloads aren't fetched automatically because Mojang offers no
  stable API; an administrator catalogues versions or supplies a URL + checksum.
- The native binary run is exercised in CI with a fixture; it can't run on this
  Windows dev host (the binary is Linux-only) — the same caveat the Java download
  path carries.

## 0.1.0 — Additional ports (spec §17)

### Added
- Migration `0011_service_ports`: extends `port_allocations` with a label, the
  in-container port and an exposure flag; user ports use `owner_type = 'mc_extra'`.
  The table's `UNIQUE (node, ip, port, protocol)` gives transactional conflict
  prevention across game, service and additional ports.
- API `/organizations/:orgId/minecraft/:serverId/ports`: list, allocate
  (manual port or auto-assigned from a pool, TCP or UDP, public/private, with a
  per-server quota), and release. Allocations collide-check against everything on
  the node (so an additional port can't clash with the game port), and adding or
  removing one flags the server as needing a restart to republish. Enforced
  through the §6 resolver (`ports.allocate`); viewing is open to any member.
- Agent: `mc.provision` now publishes a server's additional ports alongside the
  game port (container recreate applies the new Docker mappings).
- Panel: a **Network** tab on each Minecraft server — add/release ports (for
  Dynmap, BlueMap, Geyser, Simple Voice Chat…), with a restart-required notice and
  an honest note that public reachability also depends on the node's firewall.
- Tests: 5 API (auto-assign, game-port collision refused, same number allowed on
  UDP, duplicate refused, release, RBAC via a server-scoped grant).

## 0.1.0 — Managed SFTP (spec §16)

### Added
- Per-node SFTP gateway in the agent (`apps/agent/src/sftp.ts`, `ssh2`): one SSH
  server per node, shared by every service, with no shell and no command
  execution. Each session is confined to one server's storage root — traversal
  and symlink escapes are refused — and read-only credentials can browse and
  download but not write. Password auth verifies SHA-256 of a system-issued,
  high-entropy password (no Argon2 in the agent); public-key auth matches the
  credential's authorized keys. A persisted Ed25519 host key gives a stable
  fingerprint. The agent falls back to ssh2's pure-JS crypto when native bindings
  aren't present (so the single-file bundle works).
- Agent operations `sftp.sync` (replace the node's credential set) and
  `sftp.status` (live sessions + fingerprint); SFTP port and fingerprint are
  reported in node facts.
- Migration `0010_sftp`: `sftp_credentials` (per server: username, SHA-256
  password and/or authorized keys, read-only, expiry, revocation).
- API `/organizations/:orgId/minecraft/:serverId/sftp*`: access details
  (host, port, host-key fingerprint, live sessions), create a credential
  (password returned once), and revoke. Opening the page re-pushes the credential
  set to the node. Enforced through the §6 access resolver: `sftp.access` to view,
  `sftp.manage` to change — a grant at the server scope is enough.
- Panel: an **SFTP** tab on each Minecraft server (connection details with
  host-key fingerprint, credential list, create/revoke, active sessions).
- Tests: 7 agent (real ssh2 loopback: list/read/write/delete, traversal refused,
  read-only enforced, session tracking, expiry) and 4 API (lifecycle, hash-only
  storage, RBAC via a server-scoped grant).

### Notes
- SFTP applies to Minecraft servers first (they have a concrete storage root);
  web-service SFTP and cross-node reconcile-on-connect are follow-ups.

## 0.1.0 — Multi-factor authentication (spec §7)

### Added
- Migration `0009_mfa`: `mfa_recovery_codes` (the `mfa_credentials` TOTP table
  already existed from 0001).
- TOTP implemented on `node:crypto` (`apps/api/src/mfa.ts`): base32, RFC 6238
  (SHA-1, 6 digits, 30 s, ±1 step drift), one-time recovery codes. No new
  dependency.
- API: `/auth/mfa` (status), `/auth/mfa/setup`, `/auth/mfa/confirm` (returns 10
  one-time recovery codes), `/auth/mfa/recovery-codes` (regenerate), and
  `DELETE /auth/mfa` (disable, password-gated). The TOTP secret is encrypted at
  rest under the master key (AAD `mfa:<userId>`).
- Login now requires a second factor when the account has confirmed TOTP: a
  missing code returns `403 mfa_required`, and a TOTP **or** a recovery code
  completes sign-in (recovery codes are single-use). All MFA changes are audited.
- Panel: Settings → Sessions & security MFA card (enrol with secret + otpauth
  link, confirm, show recovery codes, disable) and a code challenge on the login
  page.
- Tests: 5 (base32/TOTP/recovery-code unit tests, plus enrol → confirm → login
  with a code and with a single-use recovery code, and password-gated disable).

## 0.1.0 — Granular access control (spec §6)

### Added
- Migration `0008_rbac`: `custom_roles`, `permission_groups`, `permission_group_members`
  and `role_grants` (a subject — a user or a group — bound to a role — a built-in
  key or a custom role — at a resource scope).
- Access model (`apps/api/src/access.ts`): the §6.5 permission catalogue, the
  nine built-in roles (§6.2), resource-scope resolution across
  organisation → project → (service | Minecraft server | Minecraft network), and
  an effective-permission resolver with provenance. Grants on a parent scope
  inherit to descendants; a network grant flows to member servers when it opts in.
  Everything resolves per request, so revoking a grant or group membership takes
  effect immediately.
- API `/organizations/:orgId/access/*`: permission catalogue, list/create/update/
  delete custom roles, permission groups and their members, list/create/revoke
  grants, and an Effective Permissions view (`§6.4`). Managing access config needs
  org-admin/platform or an explicit `roles.manage` grant; a user may always inspect
  their own effective access. Every change is audited.
- Panel: **Settings → Access control** — roles (with a grouped permission editor),
  permission groups, grants, and an Effective Permissions inspector.
- Tests: 8 API integration tests (catalogue, custom roles, groups, grant
  inheritance to a child service, self-service, platform-wide owner).

### Fixed
- `ARCTEN_MIGRATIONS_DIR` default used `URL.pathname`, which produced an invalid
  `C:\C:\…` path on Windows; it now uses `fileURLToPath`.

### Changed
- Pinned every workspace package, the API/agent/CLI version constants and the
  OpenAPI contract to `0.1.0`.

---

## 0.6.1 — Jar library (2026-10-15)

### Added
- Migration `0007_jar_library`: per-organisation uploaded jars (server or proxy, version, sha256, size) and `minecraft_servers.jar_id`.
- API: upload (raw bytes, up to 200 MiB, zip check, deduplicated by sha256), list with "used by", delete (refused while in use; storage freed). Servers, network backends and network proxies can be created from an uploaded jar, and an existing server can switch to one (`PATCH … { jarId }`).
- Nodes download uploaded jars from the control plane they enrolled with, using a link signed for that node and jar that expires after 15 minutes. The link is added at dispatch and never stored in operations or logs; the agent still verifies the sha256.
- Panel: Jar library page, upload dialog with progress, "Uploaded JAR" option when creating servers, uploaded jars for the proxy and backends in the network wizard, and a "Server jar" card in server settings.
- Tests: 7 API, 4 Playwright (a server and a whole network running uploaded jars, with plain-http downloads disabled on the agent).

### Notes
- PaperMC downloads remain the default for Paper, Purpur and Velocity. Uploads are for custom or patched builds, or nodes without internet access.

## 0.6.0 — Milestone 4: Velocity and Minecraft networks (2026-10-15)

### Added
- Migration `0006_minecraft_networks`: networks (encrypted forwarding secret, join order), plus server kind (`server`/`proxy`), network membership and backend name. Backends have no port.
- Velocity as server software (PaperMC Fill API, sha256; Java 21).
- Agent: Velocity proxies (`velocity.toml` generated, `forwarding.secret`, `end` to stop), backends with Velocity forwarding merged into `paper-global.yml` and `online-mode=false`, per-network private Docker bridge, live proxy reload (`mc.proxy.reload`), on-node diagnostics (`mc.network.diagnose`), network removal. Backend status pings use the private IP.
- Gateway: dispatch-time injection of the network's forwarding secret.
- API: networks list/get/create (wizard), update (join order, MOTD), add/detach backends, apply, rotate secret, diagnose, delete. Standalone Velocity is refused; a proxy can only be deleted with its network.
- Panel: Minecraft Networks list, 4-step creation wizard, network page (topology, connection checks, join order, backends, settings), network badges on server pages.
- Test server jar: proxy mode (reads velocity.toml, probes backends over the network).
- Tests: 13 API, 15 agent (7 on real Docker), 7 Playwright.

### Fixed
- Concurrent creation of a network's Docker bridge failed for all but one backend.
- The network wizard hard-coded 1 vCPU for the proxy.

## 0.5.0 — Agent auto-updates (2026-10-15)

Pulled forward from Milestone 7.

### Added
- Signed releases (`arcten-release/1`): an Ed25519 signature over a manifest listing each file's sha256. The CLI gets `arcten release keygen` and `arcten release pack`.
- Trusted signing keys in the panel. Nodes pin keys at enrollment or first connection, and new keys are only accepted inside a release signed by a trusted key.
- Agent self-update (`agent.update`): verifies the signature and checksums, refuses downgrades, stages the release, flips `releases/current` atomically, and restarts (exit 75). The new version must reconnect within 120 s or it rolls back on its own.
- `arcten-agent-launcher` (installed once, never auto-updated): runs the current release and restores the previous version after 3 failed starts. The installer and systemd unit now use it.
- Migration `0005_agent_updates`: releases (files stored in the database), rollouts, per-node progress, node update channel and hold.
- Worker rollout driver: least-loaded canary, then batches, success only on reconnect with the new version, automatic pause on failure, offline nodes wait.
- API: update settings and keys, publish/withdraw releases, start rollouts (all nodes or specific ones), pause/resume/cancel, and per-node update info (channel, hold, available version, last rollback).
- Panel: Nodes → Agent updates (rollout progress, publish, releases, policy, keys), version badges on Nodes, and an update card on each node.
- Tests: 10 agent unit tests (format, updater, launcher), 12 API tests, and 4 Playwright tests with real agents under the real launcher.

### Fixed
- The launcher's rollback silently failed: `mv` onto a symlink to a directory moves the file *into* that directory. It now uses `mv -T`.
- A node that had rolled back from a release was still offered it ("Update this node now").

## 0.4.0 — Milestone 3: Minecraft hosting (2026-10-15)

### Added
- Migration `0004_minecraft`: servers, console lines, backups, restores, metrics, Minecraft runtime settings.
- Server software catalogue: Paper (Fill API v3, sha256), Purpur (md5), Vanilla (Mojang manifest, sha1), Custom JAR (https + sha256). Java version chosen per Minecraft version; Java images configurable per major version.
- Agent: verified jar download, EULA + server.properties management (port/RCON locked), Java container as the agent user with all capabilities dropped, Aikar's flags, graceful stop via the console (`stop`, then SIGTERM/SIGKILL only on timeout), kill, live console streaming (new `ConsoleOutput` gRPC message), commands over stdin, readiness from the server's "Done" line, status ping for players/version, CPU/memory sampling.
- File manager confined to the server folder (no traversal, no symlinks, jar folder hidden), optimistic save, upload/download up to 48 MiB; file contents are scrubbed from the operations table after use.
- Backups: live (autosave paused, world flushed, resumed) tar.gz with sha256; restore verifies the checksum, stops the server, swaps files atomically with rollback on failure, restarts it.
- API: 22 Minecraft endpoints, scheduler placement with game-port allocation, audit for EULA acceptance, console commands, file writes and backups.
- Worker: Minecraft reconciler (lifecycle, backups, restores), pruning of console lines and metrics.
- Panel: Minecraft Servers list, create form, server page (overview with charts, console, files with editor, backups, settings), Minecraft runtime settings.
- Tests: 19 API tests, 9 real-Docker agent tests, 7 Playwright tests (independent `minecraft-protocol` client).

### Fixed
- One of Aikar's JVM flags was misspelled, so Java refused to start; caught by the browser test.
- Console could show a line twice when two polls overlapped.

## 0.3.0 — Milestone 2: Web hosting (2026-10-15)

### Added
- Migration `0003_services`: services, revisions (with encrypted env snapshots), deployments (one active per service), operation logs, environment variables, domains, GitHub installations and webhook deliveries, edge settings.
- Services API: create/list/get/update/delete, deploy latest or a specific commit, redeploy, exact rollback, cancel, start/stop/restart, deployment feed, live build/deploy logs, runtime logs, environment variables (secret, build-time, reveal with audit), domains with DNS check, edge settings.
- Agent: `image.build` (git fetch of the exact ref + BuildKit), `service.deploy` (health-gated swap behind the edge, verified through a revision-unique probe host, 2 s drain, crash detection via restart count), `service.routes/logs/start/stop/restart/remove`, `edge.ensure` (Traefik with file provider and Let's Encrypt).
- Secret injection at dispatch (`$inject`) so values never reach the database in operations or logs.
- Worker deployment orchestrator (queued → building → deploying → live/failed), resumes after restarts; newer queued deploys supersede older ones.
- GitHub App integration: install flow with signed state, installation tokens, HMAC-verified webhooks with delivery dedupe, push-to-deploy.
- Panel: Services list, new-service form, service page (overview, deployments, live deployment logs, runtime logs, environment, domains, settings), org-wide Deployments feed, Settings → Integrations (GitHub App, edge proxy).
- Tests: 23 new API tests (93 total), 5 real-Docker agent workload tests, 5 Playwright tests for the full deploy/update/fail/rollback flow.

### Fixed
- A re-enrolled agent with a new state directory reused an edge container mounted on the old directory, so routes never applied. The edge fingerprint now includes the state directory.
- Log timestamps on dark log panels failed WCAG contrast.

## 0.2.0 — Milestone 1: Node management (2026-10-15)

### Added
- Migration `0002_nodes`: nodes, enrollment tokens, node certificates, node metrics, operations, resource reservations, port allocations, encrypted platform secrets.
- Internal CA (node-forge) with the CA key encrypted at rest under `ARCTEN_MASTER_KEY` (AES-256-GCM).
- Agent gateway: gRPC bidirectional stream over mutual TLS (`packages/contracts/agent.proto`), with serial-based revocation checks, superseding duplicate connections, Redis-signalled dispatch plus a sweep.
- Arcten Agent: enrollment (local key + CSR), heartbeats with CPU/memory/disk/network, Docker container inventory, allowlisted operations with a replay journal and per-container ordering, automatic certificate rotation, reconnect with backoff, exit code 3 when revoked.
- Node API: enrollment tokens, list/detail, labels/roles/maintenance/drain/reserves/overcommit (optimistic concurrency), metrics window, operations with idempotency keys, revoke, remove, scheduler dry-run.
- Resource-aware scheduler (allocatable = capacity − system reserve − reservations; explicit overcommit; role preference; labels; port collisions; explanations).
- Worker jobs: mark silent nodes offline, time out operations, prune node metrics after 24 h.
- Panel: Nodes list with capacity, add-node wizard with live "waiting for node", node detail (capacity, CPU/memory/network charts, containers with actions, operations, system facts, certificates, maintenance/drain/rotate/revoke/remove), placement check, overview node count.
- Linux installer (`deploy/linux/install-agent.sh`) with checksum verification, dedicated user and a hardened systemd unit.
- Tests: scheduler (12), real agent ↔ gateway integration (13), agent executor (7), Playwright node flow on real Docker (5).

### Fixed
- Org audit view no longer shows platform-level events of members; only their sign-in/session events.


## 0.1.0 — Milestone 0 (2026-10-15)

### Added
- TypeScript monorepo (pnpm): API (Fastify + Zod), worker, web panel (Next.js), CLI, agent placeholder.
- PostgreSQL schema `0001_identity`: users, sessions, MFA credential storage, bootstrap tokens, organisations, memberships, invitations, projects, project memberships, API tokens, audit events, platform settings.
- First-run bootstrap with a one-time console token.
- Argon2id sign-in, sessions, lockout, Redis rate limiting, session management.
- Organisations, RBAC, projects (CRUD, search, filter, pagination, optimistic concurrency, confirmed archive).
- Link-based invitations, role changes, last-admin protection.
- Audit log with member sign-in events and secret redaction.
- OpenAPI 3.1 contract generated from route schemas, with a generated TypeScript client.
- Panel: overview, projects, project detail, activity, settings (organisation, members, sessions), honest milestone pages, dark/light, mobile drawer.
- Maintenance worker with Redis leases.
- 45 API tests, 8 Playwright tests (desktop + mobile, axe WCAG AA).
- Dockerfile, Compose files and GitHub Actions CI.

### Changed
- Implementation language is TypeScript throughout, rather than Go as originally specified (see ADR 0001).
