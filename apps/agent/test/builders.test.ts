import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectNode, generateDockerfile, type Detected } from "../src/builders.js";

const node = (over: Partial<Detected> = {}): Detected => ({ hasPackageJson: true, packageManager: "npm", hasBuildScript: false, hasStartScript: true, needsNativeToolchain: false, ...over } as Detected);

describe("generateDockerfile — node", () => {
  it("installs, builds (when a script exists) and starts via the package manager", () => {
    const df = generateDockerfile("node", {}, node({ packageManager: "pnpm", hasBuildScript: true }));
    expect(df).toContain("FROM node:22-alpine");
    expect(df).toContain("corepack enable && (pnpm install --frozen-lockfile || pnpm install)");
    expect(df).toContain("RUN pnpm run build");
    expect(df).toContain('CMD ["sh", "-c", "pnpm start"]');
  });

  it("honours explicit build/start commands and runtime version", () => {
    const df = generateDockerfile("node", { buildCommand: "make", startCommand: "node dist/server.js", runtimeVersion: "20" }, node({ hasBuildScript: true }));
    expect(df).toContain("FROM node:20-alpine");
    expect(df).toContain("RUN make");
    expect(df).toContain('CMD ["sh", "-c", "node dist/server.js"]');
    expect(df).not.toContain("npm run build");
  });

  it("falls back to the default Node version for a bad version", () => {
    expect(generateDockerfile("node", { runtimeVersion: "lts/hydrogen" }, node())).toContain("FROM node:22-alpine");
  });

  it("refuses a Node app with no start command and no start script", () => {
    expect(() => generateDockerfile("node", {}, node({ hasStartScript: false }))).toThrow(/start command/i);
  });

  it("refuses when there is no package.json", () => {
    expect(() => generateDockerfile("node", {}, node({ hasPackageJson: false }))).toThrow(/package\.json/i);
  });
});

describe("generateDockerfile — static", () => {
  it("builds then serves the output directory on $PORT", () => {
    const df = generateDockerfile("static", { outputDir: "build" }, node({ hasBuildScript: true }));
    expect(df).toContain("FROM node:22-alpine AS build");
    expect(df).toContain("RUN npm run build");
    expect(df).toContain("COPY --from=build /app/build ./public");
    expect(df).toContain('serve -s public -l ${PORT:-80}');
  });

  it("serves plain files directly when there is no package.json", () => {
    const df = generateDockerfile("static", {}, node({ hasPackageJson: false }));
    expect(df).not.toContain("AS build");
    expect(df).toContain("COPY . ./public");
    expect(df).toContain("serve -s public");
  });

  it("refuses a built static site with no build step", () => {
    expect(() => generateDockerfile("static", {}, node({ hasBuildScript: false }))).toThrow(/build/i);
  });

  it("rejects a traversing output directory", () => {
    expect(() => generateDockerfile("static", { outputDir: "../etc" }, node({ hasBuildScript: true }))).toThrow(/output directory/i);
  });
});

describe("detectNode", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "arcten-det-")); dirs.push(d); return d; };

  it("reads the package manager and scripts", () => {
    const d = tmp();
    writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts: { build: "tsc", start: "node ." } }));
    writeFileSync(path.join(d, "pnpm-lock.yaml"), "lockfileVersion: 9");
    const det = detectNode(d);
    expect(det).toMatchObject({ hasPackageJson: true, packageManager: "pnpm", hasBuildScript: true, hasStartScript: true });
  });

  it("defaults to npm with no lockfile and reports a missing package.json", () => {
    const d = tmp();
    expect(detectNode(d)).toMatchObject({ hasPackageJson: false, packageManager: "npm", hasBuildScript: false, hasStartScript: false });
  });
});
