import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContainerSummary, ExecOptions, Runtime } from "../src/docker.js";
import { Workloads } from "../src/workloads.js";

const SID = "11111111-2222-4333-8444-555555555555";

function runtime(container: Partial<ContainerSummary> | null, exec?: (cmd: string[], o: ExecOptions) => Promise<{ exitCode: number | null; timedOut: boolean }>) {
  const calls: string[][] = [];
  const rt = {
    listByLabel: async () => container ? [{ id: "c1", name: "ls-svc", image: "img", state: "running", status: "Up", managed: true, createdUnix: 1, serviceId: SID, revision: "3", kind: "web_application", ...container }] : [],
    exec: exec ? async (_id: string, cmd: string[], o: ExecOptions) => { calls.push(cmd); return exec(cmd, o); } : undefined,
  } as unknown as Runtime;
  return { rt, calls };
}

const workloads = (rt: Runtime) => new Workloads(rt, mkdtempSync(path.join(tmpdir(), "arcten-exec-")));

describe("service console exec", () => {
  it("runs the command through /bin/sh and streams complete lines per stream", async () => {
    const { rt, calls } = runtime({}, async (_cmd, o) => {
      o.onOutput("stdout", "v22.1");
      o.onOutput("stdout", ".0\nsecond line\npartial");
      o.onOutput("stderr", "warn\r\n");
      return { exitCode: 0, timedOut: false };
    });
    const out: [string, string | undefined][] = [];
    const r = await workloads(rt).exec(SID, "node -v", 60, (text, stream) => out.push([text, stream]));
    expect(calls[0]).toEqual(["/bin/sh", "-c", "node -v"]);
    expect(out).toEqual([["v22.1.0", "stdout"], ["second line", "stdout"], ["warn", "stderr"], ["partial", "stdout"]]);
    expect(r).toEqual({ container: "ls-svc", exitCode: 0 });
  });

  it("reports a non-zero exit code without failing", async () => {
    const { rt } = runtime({}, async () => ({ exitCode: 3, timedOut: false }));
    expect((await workloads(rt).exec(SID, "false", 60, () => {})).exitCode).toBe(3);
  });

  it("fails when the command times out", async () => {
    const { rt } = runtime({}, async () => ({ exitCode: null, timedOut: true }));
    await expect(workloads(rt).exec(SID, "sleep 999", 5, () => {})).rejects.toThrow(/stopped after 5 seconds/);
  });

  it("refuses when the service isn't running or isn't deployed", async () => {
    await expect(workloads(runtime({ state: "exited" }, async () => ({ exitCode: 0, timedOut: false })).rt).exec(SID, "ls", 60, () => {})).rejects.toThrow(/isn't running/);
    await expect(workloads(runtime(null, async () => ({ exitCode: 0, timedOut: false })).rt).exec(SID, "ls", 60, () => {})).rejects.toThrow(/no container/);
  });

  it("validates the command and timeout", async () => {
    const { rt } = runtime({}, async () => ({ exitCode: 0, timedOut: false }));
    await expect(workloads(rt).exec(SID, "  ", 60, () => {})).rejects.toThrow(/Invalid command/);
    await expect(workloads(rt).exec(SID, "ls", 4000, () => {})).rejects.toThrow(/timeout/);
  });
});
