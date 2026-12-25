import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_RUNNER_SOCKET } from "@arcten/core/provider-runner";
import { installCli } from "./install.js";
import { createRunnerServer } from "./server.js";
import { Shockbyte } from "./shockbyte.js";

const DATA_DIR = process.env.ARCTEN_PROVIDER_DATA_DIR ?? "/data";
const SOCKET = process.env.ARCTEN_PROVIDER_RUNNER_SOCKET ?? PROVIDER_RUNNER_SOCKET;
const MANIFEST_DIR = fileURLToPath(new URL("../cli", import.meta.url));

const log = (entry: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

// Logins, the socket and everything else this process creates are for its own user only.
process.umask(0o077);

let cliEntry: string | null = null;
const shockbyte = new Shockbyte({ loginsDir: path.join(DATA_DIR, "logins"), cliEntry: () => cliEntry });
await shockbyte.init();

const server = createRunnerServer(shockbyte, () => cliEntry !== null, log);
await rm(SOCKET, { force: true });
server.listen(SOCKET, () => log({ msg: "provider runner ready" }));

const stop = () => {
  shockbyte.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

for (let wait = 15_000; !cliEntry; wait = Math.min(wait * 2, 10 * 60_000)) {
  try {
    const dir = path.join(DATA_DIR, "cli");
    await mkdir(dir, { recursive: true });
    cliEntry = await installCli(MANIFEST_DIR, dir);
    log({ msg: "Shockbyte CLI ready" });
  } catch (err) {
    log({ msg: "could not install the Shockbyte CLI, will retry", retryInMs: wait, error: String((err as Error).message).slice(0, 500) });
    await new Promise((r) => setTimeout(r, wait));
  }
}
