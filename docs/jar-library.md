# Jar library

Lodestar gets server software in one of three ways:

| Source | When to use it |
| --- | --- |
| **PaperMC** (default for Paper, Purpur, Velocity) | Normal case. The node downloads the build directly from PaperMC and checks its sha256. Needs internet access on the node. |
| **Uploaded jar** | Custom or patched builds, or nodes that can't reach PaperMC. |
| **Jar URL** | A jar hosted elsewhere over https, with its sha256. |

## Uploading

Minecraft Servers → **Jar library** → *Upload server jar* / *Upload proxy jar*, or the **Upload…** button next to any jar picker.

- Up to 200 MiB. The file must be a zip (`.jar`).
- The version (e.g. `1.21.4`, `3.4.0`) picks the Java version. It is guessed from the file name.
- Uploading the same file again returns the existing entry.
- API: `POST /api/v1/organizations/{orgId}/minecraft/jars?name=…&kind=server|proxy&mcVersion=…&filename=…` with `Content-Type: application/octet-stream`.

Jars are stored in the database (`minecraft_jars`), so they're covered by your database backups. Deleting a jar is refused while a server uses it; once deleted, its storage is freed.

## How nodes get the jar

The operation stored in the database only holds the placeholder `lodestar-jar:<id>`. When the gateway sends the operation to a node, it swaps in a link to `/api/v1/agent/jars/<id>` signed for that node and that jar, valid for 15 minutes. The agent fetches it from the control-plane URL it enrolled with (plain http is allowed only for that exact origin) and verifies the sha256 before using it.

The node must be able to reach the control plane's HTTP URL, as it does for enrollment.

## Switching jars

Server → Settings → **Server jar**. The change applies on the next restart. Back up first.
