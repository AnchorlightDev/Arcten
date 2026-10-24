import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectNode, generateDockerfile, resolveAutoBuilder, startNeedsDevDependencies, type Detected } from "../src/builders.js";

const node = (over: Partial<Detected> = {}): Detected => ({ runtime: "node", hasPackageJson: true, packageManager: "npm", hasBuildScript: false, hasStartScript: true, needsNativeToolchain: false, ...over } as Detected);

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

  it("falls back to package.json main when there is no start script", () => {
    const df = generateDockerfile("node", {}, node({ hasStartScript: false, mainEntry: "app.js" }));
    expect(df).toContain('CMD ["sh", "-c", "node app.js"]');
  });

  it("prunes dev dependencies after the build unless the app runs with one", () => {
    const pruned = generateDockerfile("node", {}, node({ hasBuildScript: true, startScript: "node app.js", devDependencies: ["vitest", "prisma"] }));
    expect(pruned).toContain("RUN npm prune --omit=dev");
    expect(pruned.indexOf("npm prune")).toBeGreaterThan(pruned.indexOf("RUN npm run build"));
    const kept = generateDockerfile("node", {}, node({ startScript: "tsx src/server.ts", devDependencies: ["tsx", "typescript"] }));
    expect(kept).not.toContain("prune");
    expect(generateDockerfile("node", {}, node({ packageManager: "pnpm", startScript: "node dist/main.js", devDependencies: ["vite"] }))).toContain("pnpm prune --prod");
  });

  it("installs OpenSSL before install for Prisma apps", () => {
    const df = generateDockerfile("node", {}, node({ needsOpenssl: true }));
    expect(df).toContain("RUN apk add --no-cache openssl");
    expect(df.indexOf("apk add --no-cache openssl")).toBeLessThan(df.indexOf("npm ci"));
    expect(generateDockerfile("node", {}, node())).not.toContain("openssl");
  });

  it("spots dev tools in start commands", () => {
    expect(startNeedsDevDependencies("npm start", "nodemon app.js", ["nodemon"])).toBe(true);
    expect(startNeedsDevDependencies("npx tsc && node dist/a.js", null, ["typescript"])).toBe(true);
    expect(startNeedsDevDependencies("npm start", "node app.js", ["vitest", "vite"])).toBe(false);
    expect(startNeedsDevDependencies("node server.js", null, ["@vitejs/plugin-react"])).toBe(false);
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

  it("checks the output directory exists right after the build", () => {
    const df = generateDockerfile("static", {}, node({ hasBuildScript: true }));
    expect(df).toContain("test -d dist");
    expect(df).toMatch(/output folder 'dist' doesn't exist/);
  });

  it("rejects a traversing output directory", () => {
    expect(() => generateDockerfile("static", { outputDir: "../etc" }, node({ hasBuildScript: true }))).toThrow(/output directory/i);
  });
});

describe("resolveAutoBuilder", () => {
  const n = (over: Partial<Detected>) => node({ runtime: "node", hasStaticEntry: false, hasServerDeps: false, ...over });
  it("treats build-only Node repos as static sites", () => {
    expect(resolveAutoBuilder(n({ hasBuildScript: true, hasStartScript: false }))).toBe("static");
  });
  it("keeps build-only repos with server dependencies on the Node builder", () => {
    expect(resolveAutoBuilder(n({ hasBuildScript: true, hasStartScript: false, hasServerDeps: true }))).toBe("node");
  });
  it("uses Node when there is a start script", () => {
    expect(resolveAutoBuilder(n({ hasBuildScript: true, hasStartScript: true }))).toBe("node");
  });
  it("falls back to static for plain HTML and null otherwise", () => {
    expect(resolveAutoBuilder(n({ runtime: "unknown", hasPackageJson: false, hasStaticEntry: true }))).toBe("static");
    expect(resolveAutoBuilder(n({ runtime: "unknown", hasPackageJson: false }))).toBeNull();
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

  it("flags runtime server dependencies but not dev-only ones", () => {
    const d = tmp();
    writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts: { build: "node scripts/build.mjs" }, dependencies: { "@prisma/client": "5" } }));
    expect(detectNode(d).hasServerDeps).toBe(true);
    const e = tmp();
    writeFileSync(path.join(e, "package.json"), JSON.stringify({ scripts: { build: "vite build" }, dependencies: { react: "18" }, devDependencies: { express: "4" } }));
    expect(detectNode(e).hasServerDeps).toBe(false);
  });

  it("reads a plain main entry and ignores unsafe ones", () => {
    const d = tmp();
    writeFileSync(path.join(d, "package.json"), JSON.stringify({ main: "app.js", dependencies: { fastify: "5" } }));
    writeFileSync(path.join(d, "app.js"), "");
    expect(detectNode(d).mainEntry).toBe("app.js");
    const e = tmp();
    writeFileSync(path.join(e, "package.json"), JSON.stringify({ main: "../etc/x.js" }));
    expect(detectNode(e).mainEntry).toBeNull();
  });

  it("defaults to npm with no lockfile and reports a missing package.json", () => {
    const d = tmp();
    expect(detectNode(d)).toMatchObject({ hasPackageJson: false, packageManager: "npm", hasBuildScript: false, hasStartScript: false });
  });
});
