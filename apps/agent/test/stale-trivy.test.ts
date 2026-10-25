import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { killStaleTrivy } from "../src/workloads.js";

describe("killStaleTrivy", () => {
  it("kills only trivy processes using this cache dir", async () => {
    const proc = mkdtempSync(path.join(tmpdir(), "proc-"));
    const victim = spawn("sleep", ["30"]);
    const bystander = spawn("sleep", ["30"]);
    const entry = (pid: number, args: string[]) => { mkdirSync(path.join(proc, String(pid))); writeFileSync(path.join(proc, String(pid), "cmdline"), args.join("\0") + "\0"); };
    entry(victim.pid!, ["/usr/local/bin/trivy", "image", "--cache-dir", "/var/lib/arcten-agent/trivy-cache", "x"]);
    entry(bystander.pid!, ["trivy", "image", "--cache-dir", "/other", "x"]);
    expect(killStaleTrivy("/var/lib/arcten-agent/trivy-cache", proc)).toBe(1);
    await new Promise((r) => victim.once("exit", r));
    expect(victim.signalCode).toBe("SIGKILL");
    expect(bystander.exitCode).toBeNull();
    bystander.kill();
  });
});
