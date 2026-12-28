/**
 * arcten-agent — runs on each hosting node.
 *
 *   arcten-agent enroll --url https://panel --token lse_…   one-time registration
 *   arcten-agent run                                        connect and serve (systemd)
 *   arcten-agent status                                     show identity and certificate
 *   arcten-agent version
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_VERSION, ReenrollRequired, runAgent } from "./agent.js";
import { dockerRuntime } from "./docker.js";
import { certValidity, newKeyAndCsr, State } from "./state.js";
import { facts } from "./system.js";
import { dockerRootDir, workloadDisk } from "./disk-usage.js";
import { WireGuard } from "./wireguard.js";
import { captureException } from "@arcten/observability/sentry";

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const stateDir = flag("state-dir") ?? process.env.ARCTEN_AGENT_STATE ?? "/var/lib/arcten-agent";
const diskPath = flag("disk-path") ?? process.env.ARCTEN_AGENT_DISK_PATH; // unset: found from where workloads are stored
const here = path.dirname(fileURLToPath(import.meta.url));
const protoPath =
  flag("proto") ?? process.env.ARCTEN_AGENT_PROTO ??
  [path.join(here, "agent.proto"), path.join(here, "../../../packages/contracts/agent.proto")].find((p) => existsSync(p))!;

async function enroll() {
  const url = (flag("url") ?? process.env.ARCTEN_URL ?? "").replace(/\/$/, "");
  const token = flag("token") ?? process.env.ARCTEN_ENROLL_TOKEN;
  if (!url || !token) throw new Error("Usage: arcten-agent enroll --url <panel URL> --token <enrollment token>");
  const state = new State(stateDir);
  if (state.enrolled() && !args.includes("--force")) {
    throw new Error(`This node is already enrolled as ${state.identity()!.nodeName}. Use --force to replace its identity.`);
  }
  state.ensureDir();
  const wireguard = new WireGuard(state);

  let dockerVersion = "", runtimeError = "", dockerRoot: string | undefined;
  try {
    dockerVersion = await dockerRuntime().version();
    dockerRoot = await dockerRootDir(dockerRuntime());
  } catch (e) {
    runtimeError = (e as Error).message;
  }
  const { keyPem, csrPem } = newKeyAndCsr("arcten-node");
  const res = await fetch(`${url}/api/v1/agent/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-arcten-csrf": "1" },
    body: JSON.stringify({ token, csrPem, facts: { ...facts(workloadDisk(diskPath, stateDir, dockerRoot), dockerVersion, runtimeError), ...await wireguard.facts() } }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) throw new Error(body.error?.message ?? `Enrollment failed (HTTP ${res.status})`);

  state.write("key.pem", keyPem);
  state.write("cert.pem", body.certificatePem);
  state.write("ca.pem", body.caCertificatePem, 0o644);
  if (Array.isArray(body.releasePublicKeys) && body.releasePublicKeys.length) state.write("release-keys.json", JSON.stringify(body.releasePublicKeys, null, 2));
  const useTunnel = args.includes("--tunnel");
  const nodeJson: Record<string, unknown> = { nodeId: body.nodeId, nodeName: body.nodeName, controlPlaneUrl: url, gatewayAddress: flag("gateway") ?? body.gatewayAddress };
  if (useTunnel) nodeJson.tunnel = true;
  state.write("node.json", JSON.stringify(nodeJson, null, 2));
  console.log(`Enrolled as ${body.nodeName} (${body.nodeId}).${useTunnel ? " Tunnel mode: connecting via WebSocket through the control plane." : ` Gateway: ${body.gatewayAddress}`}`);
  if (runtimeError) console.warn(`Warning: Docker is not reachable (${runtimeError}). The node will report as runtime-unavailable.`);
}

function status() {
  const state = new State(stateDir);
  const id = state.identity();
  const creds = state.credentials();
  if (!id || !creds) {
    console.log("Not enrolled.");
    process.exitCode = 1;
    return;
  }
  const v = certValidity(creds.cert);
  console.log(`Node        ${id.nodeName} (${id.nodeId})`);
  console.log(`Gateway     ${id.tunnel ? `${id.controlPlaneUrl} (WebSocket tunnel)` : id.gatewayAddress}`);
  console.log(`Panel       ${id.controlPlaneUrl}`);
  console.log(`Certificate serial ${v.serial}, valid until ${v.notAfter.toISOString()}`);
}

async function main() {
  switch (cmd) {
    case "version":
    case "--version":
      console.log(`arcten-agent ${AGENT_VERSION}`);
      return;
    case "enroll":
      return enroll();
    case "status":
      return status();
    case "run": {
      const ac = new AbortController();
      process.on("SIGTERM", () => ac.abort());
      process.on("SIGINT", () => ac.abort());
      try {
        await runAgent({ state: new State(stateDir), protoPath, diskPath, signal: ac.signal });
      } catch (err) {
        if (err instanceof ReenrollRequired) {
          console.error(err.message);
          process.exit(3); // systemd unit uses RestartPreventExitStatus=3
        }
        throw err;
      }
      return;
    }
    default:
      console.log("Usage: arcten-agent <enroll|run|status|version> [--state-dir DIR]");
      process.exitCode = cmd ? 1 : 0;
  }
}

let fatalReported = false;
async function fatal(err: unknown) {
  if (fatalReported) return;
  fatalReported = true;
  console.error(err instanceof Error ? err.message : err);
  await captureException(process.env.ARCTEN_SENTRY_DSN, "agent", err);
  process.exit(1);
}

process.on("uncaughtException", (err) => { void fatal(err); });
process.on("unhandledRejection", (reason) => { void fatal(reason); });
main().catch((err) => { void fatal(err); });
