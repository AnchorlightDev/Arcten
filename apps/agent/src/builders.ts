/**
 * Build-engine providers (spec §10.2): turn a source checkout with no Dockerfile
 * into a runnable image by detecting the runtime and generating a Dockerfile.
 *
 *   node    → install deps, run the build script (if any), run the start command.
 *   static  → build, then serve the output directory with `serve` on $PORT.
 *
 * The generator is pure (easy to test); detection reads the checkout.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type Builder = "dockerfile" | "node" | "static";

export interface BuilderInputs {
  buildCommand?: string | null;
  startCommand?: string | null;
  outputDir?: string | null;
  runtimeVersion?: string | null;
}

export type PackageManager = "npm" | "pnpm" | "yarn";

export interface Detected {
  hasPackageJson: boolean;
  packageManager: PackageManager;
  hasBuildScript: boolean;
  hasStartScript: boolean;
}

/** Inspects a build context for the package manager and npm scripts. */
export function detectNode(contextDir: string): Detected {
  const pkgPath = path.join(contextDir, "package.json");
  let scripts: Record<string, string> = {};
  const hasPackageJson = existsSync(pkgPath);
  if (hasPackageJson) {
    try {
      scripts = (JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
    } catch {
      /* malformed package.json — treat as no scripts */
    }
  }
  const packageManager: PackageManager = existsSync(path.join(contextDir, "pnpm-lock.yaml"))
    ? "pnpm"
    : existsSync(path.join(contextDir, "yarn.lock"))
      ? "yarn"
      : "npm";
  return { hasPackageJson, packageManager, hasBuildScript: !!scripts.build, hasStartScript: !!scripts.start };
}

const DEFAULT_NODE = "22";
/** Accepts "22", "20.11", "lts" → a Docker tag major/version; falls back to the default. */
function nodeTag(v: string | null | undefined): string {
  const s = (v ?? "").trim();
  if (/^\d{1,2}(\.\d{1,2}){0,2}$/.test(s)) return s;
  return DEFAULT_NODE;
}

function installCmd(pm: PackageManager): string {
  if (pm === "pnpm") return "corepack enable && (pnpm install --frozen-lockfile || pnpm install)";
  if (pm === "yarn") return "corepack enable && (yarn install --frozen-lockfile || yarn install)";
  return "npm ci || npm install";
}
function runScript(pm: PackageManager, script: string): string {
  if (pm === "pnpm") return `pnpm run ${script}`;
  if (pm === "yarn") return `yarn ${script}`;
  return `npm run ${script}`;
}
function startScript(pm: PackageManager): string {
  return pm === "npm" ? "npm start" : pm === "pnpm" ? "pnpm start" : "yarn start";
}

/** A safe-ish relative directory for a COPY source (no traversal, no absolute). */
function safeDir(d: string | null | undefined, fallback: string): string {
  const s = (d ?? "").trim().replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!s || s === "." ) return fallback;
  if (s.startsWith("/") || s.split("/").includes("..")) throw new Error(`Invalid output directory "${d}".`);
  return s;
}

/**
 * Generates a Dockerfile for the given builder. Throws with a clear message when
 * it can't (e.g. a Node app with no start command and no start script).
 */
export function generateDockerfile(builder: Exclude<Builder, "dockerfile">, inputs: BuilderInputs, detected: Detected): string {
  const tag = nodeTag(inputs.runtimeVersion);

  if (builder === "node") {
    if (!detected.hasPackageJson) throw new Error("No package.json found. A Node.js app needs one, or choose the Dockerfile builder.");
    const install = installCmd(detected.packageManager);
    const build = inputs.buildCommand?.trim() || (detected.hasBuildScript ? runScript(detected.packageManager, "build") : null);
    const start = inputs.startCommand?.trim() || (detected.hasStartScript ? startScript(detected.packageManager) : null);
    if (!start) throw new Error('No start command. Add a "start" script to package.json or set a start command.');
    return [
      `FROM node:${tag}-alpine`,
      "WORKDIR /app",
      "COPY . .",
      `RUN ${install}`,
      ...(build ? [`RUN ${build}`] : []),
      `CMD ["sh", "-c", ${JSON.stringify(start)}]`,
      "",
    ].join("\n");
  }

  // static — serve on $PORT so the deploy's port mapping works.
  const SERVE_CMD = 'CMD ["sh", "-c", "serve -s public -l ${PORT:-80}"]';
  if (!detected.hasPackageJson) {
    // Plain static files: serve the repository (or the chosen subdirectory) directly.
    const dir = safeDir(inputs.outputDir, ".");
    return [
      `FROM node:${tag}-alpine`,
      "WORKDIR /app",
      "RUN npm install -g serve@14",
      `COPY ${dir} ./public`,
      SERVE_CMD,
      "",
    ].join("\n");
  }
  const outDir = safeDir(inputs.outputDir, "dist");
  const install = installCmd(detected.packageManager);
  const build = inputs.buildCommand?.trim() || (detected.hasBuildScript ? runScript(detected.packageManager, "build") : null);
  if (!build) throw new Error('No build command. Add a "build" script to package.json or set a build command (static sites need a build step unless they are plain files).');
  return [
    `FROM node:${tag}-alpine AS build`,
    "WORKDIR /app",
    "COPY . .",
    `RUN ${install}`,
    `RUN ${build}`,
    `FROM node:${tag}-alpine`,
    "WORKDIR /app",
    "RUN npm install -g serve@14",
    `COPY --from=build /app/${outDir} ./public`,
    SERVE_CMD,
    "",
  ].join("\n");
}
