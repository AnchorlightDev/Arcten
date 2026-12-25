/** Periodic image cleanup, against a stand-in Docker socket. */
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dockerRuntime } from "../src/docker.js";

const DAY = 24 * 60 * 60;
const now = Math.floor(Date.now() / 1000);
const image = (id: string, ageDays: number, tags: string[] | null, digests: string[] | null) =>
  ({ Id: `sha256:${id}`, RepoTags: tags, RepoDigests: digests, Created: now - ageDays * DAY, Size: 100 });

let dir: string;
let socket: string;
let server: http.Server;
let requests: string[];
let images: ReturnType<typeof image>[];
let inUse: string[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "arcten-docker-"));
  socket = path.join(dir, "docker.sock");
  requests = [];
  inUse = [];
  server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url!.replace("/v1.41", ""));
    requests.push(`${req.method} ${url}`);
    const conflict = req.method === "DELETE" && inUse.some((id) => url.endsWith(id));
    res.statusCode = conflict ? 409 : 200;
    res.end(JSON.stringify(conflict ? { message: "image is being used by stopped container" } : req.method === "GET" ? images : []));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

describe("image cleanup", () => {
  it("keeps images that scheduled jobs and rollbacks need, however old they are", async () => {
    images = [
      image("job", 90, ["arcten/nightly-job:0123abcd"], null),
      image("pulled", 90, ["<none>:<none>"], [`registry.example.com/app@sha256:${"a".repeat(64)}`]),
      image("pulled-no-tags", 90, [], [`registry.example.com/app@sha256:${"b".repeat(64)}`]),
      image("leftover", 90, ["<none>:<none>"], ["<none>@<none>"]),
      image("leftover-null", 8, null, null),
      image("recent", 6, [], []),
    ];
    expect(await dockerRuntime(socket).pruneLeftoverImages!(7 * DAY * 1000)).toBe(200);
    expect(requests).toEqual(["GET /images/json", "DELETE /images/sha256:leftover", "DELETE /images/sha256:leftover-null"]);
  });

  it("skips an image a container still uses and carries on with the rest", async () => {
    images = [image("used", 90, [], []), image("leftover", 90, [], [])];
    inUse = ["sha256:used"];
    expect(await dockerRuntime(socket).pruneLeftoverImages!(7 * DAY * 1000)).toBe(100);
    expect(requests).toHaveLength(3);
  });
});
