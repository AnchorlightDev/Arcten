/**
 * Build-engine providers (spec §10.2): turn a source checkout with no Dockerfile
 * into a runnable image by detecting the runtime and generating a Dockerfile.
 *
 *   node/ruby/... → install runtime dependencies, build when configured, start the process.
 *   static         → build, then serve the output directory with `serve` on $PORT.
 *
 * The generator is pure (easy to test); detection reads the checkout.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

export type Builder = "auto" | "dockerfile" | "node" | "static" | "python" | "php" | "go" | "java" | "ruby" | "dotnet" | "rust";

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
  runtime: "node" | "python" | "php" | "go" | "java" | "ruby" | "dotnet" | "rust" | "unknown";
  rustBinary: string | null;
  dotnetProject: string | null;
  dotnetWeb: boolean;
  dotnetAssemblyName: string | null;
  javaBuildTool: "maven" | "gradle" | null;
  hasMavenWrapper: boolean;
  hasGradleWrapper: boolean;
  hasStaticEntry: boolean;
  /** A binding.gyp somewhere in the tree: native addons need python3, make and a C++ compiler to build. */
  needsNativeToolchain: boolean;
  /**
   * Prisma's query engine links against OpenSSL, which node:*-alpine doesn't ship. It must be present
   * before install/generate so Prisma picks the matching (musl + OpenSSL 3) engine.
   */
  needsOpenssl?: boolean;
  /** Runtime dependencies that only make sense in a long-running server (ORMs, HTTP frameworks, DB drivers). */
  hasServerDeps: boolean;
  /**
   * Files to COPY before installing dependencies, so the install layer is reused from the build
   * cache until a manifest changes. null when that isn't safe (workspaces, root lifecycle scripts,
   * Yarn Berry), and the whole tree is copied first as before.
   */
  manifestFiles?: string[] | null;
  /** package.json "main", when it's a plain relative file: the start fallback for a server with no "start" script. */
  mainEntry?: string | null;
  /** The "start" script's command line, and the devDependency names (to tell whether the app runs with dev tools). */
  startScript?: string | null;
  devDependencies?: string[];
}

/** devDependencies whose command name differs from the package name. */
const DEV_BINARIES: Record<string, string[]> = { typescript: ["tsc"], "@nestjs/cli": ["nest"], "ts-node": ["ts-node", "ts-node-esm"], "@remix-run/dev": ["remix"] };

/**
 * True when the app needs a devDependency to run (e.g. `tsx server.ts`, `nodemon`, `next dev`), so
 * dev dependencies must stay in the image. Otherwise they're pruned after the build: they're never
 * loaded at runtime, and test/build tooling (vite, vitest, esbuild, ...) is where most image-scan
 * findings come from.
 */
export function startNeedsDevDependencies(start: string, startScriptText: string | null | undefined, devDependencies: string[] | undefined): boolean {
  const text = `${start} ${startScriptText ?? ""}`;
  return (devDependencies ?? []).some((dep) => [dep.split("/").pop()!, ...(DEV_BINARIES[dep] ?? [])]
    .some((bin) => new RegExp(`(^|[\\s/;&|"'(])${bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[\\s;&|"')])`).test(text)));
}

function pruneCmd(pm: PackageManager): string {
  if (pm === "pnpm") return "pnpm prune --prod";
  if (pm === "yarn") return "yarn install --production --frozen-lockfile --ignore-scripts";
  return "npm prune --omit=dev";
}

/** Runtime (non-dev) dependencies that mean the app is a server, not a static bundle. */
const SERVER_DEPS = [
  "@prisma/client", "prisma", "express", "fastify", "koa", "hono", "@hono/node-server", "@nestjs/core", "@remix-run/serve",
  "socket.io", "ws", "pg", "mysql2", "mongoose", "mongodb", "better-sqlite3", "sqlite3", "drizzle-orm", "knex", "sequelize",
  "typeorm", "ioredis", "redis", "discord.js", "next", "nuxt", "@sveltejs/adapter-node", "@astrojs/node",
];

/**
 * What `auto` builds with. A Node repo with a build script but no start script is usually a static
 * bundle (Vite/CRA) — unless it has server-only dependencies, in which case it's a Node app missing
 * its start command and the node builder reports that clearly instead of failing on a missing dist/.
 */
export function resolveAutoBuilder(detected: Detected): Exclude<Builder, "auto" | "dockerfile"> | null {
  if (detected.runtime === "unknown") return detected.hasStaticEntry ? "static" : null;
  if (detected.runtime === "node" && !detected.hasStartScript && detected.hasBuildScript && !detected.hasServerDeps) return "static";
  return detected.runtime;
}

/** Inspects a build context for the package manager and npm scripts. */
export function detectNode(contextDir: string): Detected {
  const pkgPath = path.join(contextDir, "package.json");
  let scripts: Record<string, string> = {};
  let devDependencies: string[] = [];
  let deps: Record<string, string> = {};
  let mainEntry: string | null = null;
  let hasWorkspaces = false;
  const hasPackageJson = existsSync(pkgPath);
  if (hasPackageJson) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; main?: unknown; workspaces?: unknown };
      hasWorkspaces = pkg.workspaces != null;
      devDependencies = Object.keys(pkg.devDependencies ?? {});
      scripts = pkg.scripts ?? {};
      deps = pkg.dependencies ?? {};
      if (typeof pkg.main === "string" && /^(?:\.\/)?[A-Za-z0-9_][A-Za-z0-9_./-]*\.[cm]?js$/.test(pkg.main) && !pkg.main.includes("..")
        && existsSync(path.join(contextDir, pkg.main))) mainEntry = pkg.main.replace(/^\.\//, "");
    } catch {
      /* malformed package.json — treat as no scripts */
    }
  }
  const packageManager: PackageManager = existsSync(path.join(contextDir, "pnpm-lock.yaml"))
    ? "pnpm"
    : existsSync(path.join(contextDir, "yarn.lock"))
      ? "yarn"
      : "npm";
  const projectFiles: string[] = [];
  let needsNativeToolchain = false;
  const walkProjects = (dir: string, relative = "", depth = 0) => {
    if (depth > 5 || projectFiles.length > 100) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!new Set([".git", "node_modules", "bin", "obj", "dist", "build", ".next"]).has(entry.name)) walkProjects(path.join(dir, entry.name), path.posix.join(relative, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name === "binding.gyp") {
        needsNativeToolchain = true;
      } else if (entry.isFile() && /\.(?:cs|fs|vb)proj$/i.test(entry.name)) {
        projectFiles.push(path.posix.join(relative, entry.name));
      }
    }
  };
  walkProjects(contextDir);
  const dotnetProject = projectFiles.length === 1 ? projectFiles[0]! : null;
  const dotnetProjectText = dotnetProject ? readFileSync(path.join(contextDir, dotnetProject), "utf8") : "";
  const dotnetWeb = /Microsoft\.NET\.Sdk\.Web/i.test(dotnetProjectText);
  const dotnetAssemblyName = /<AssemblyName>\s*([^<]+)\s*<\/AssemblyName>/i.exec(dotnetProjectText)?.[1]?.trim()
    ?? (dotnetProject ? path.basename(dotnetProject, path.extname(dotnetProject)) : null);
  const cargoPath = path.join(contextDir, "Cargo.toml");
  let rustBinary: string | null = null;
  if (existsSync(cargoPath)) {
    try {
      const cargo = readFileSync(cargoPath, "utf8");
      const packageSection = /^\[package\]\s*([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(cargo)?.[1] ?? "";
      const packageName = /^name\s*=\s*["']([A-Za-z0-9_-]+)["']/m.exec(packageSection)?.[1];
      const binSection = /^\[\[bin\]\]\s*([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(cargo)?.[1] ?? "";
      const binName = /^name\s*=\s*["']([A-Za-z0-9_-]+)["']/m.exec(binSection)?.[1];
      rustBinary = binName ?? (existsSync(path.join(contextDir, "src", "main.rs")) ? packageName ?? null : null);
    } catch {
      /* malformed Cargo.toml — keep it unknown so explicit Dockerfile builds remain available */
    }
  }
  const runtime = existsSync(path.join(contextDir, "Gemfile")) ? "ruby"
    : projectFiles.length > 0 ? "dotnet"
      : hasPackageJson ? "node"
      : existsSync(path.join(contextDir, "requirements.txt")) || existsSync(path.join(contextDir, "pyproject.toml")) ? "python"
        : existsSync(path.join(contextDir, "composer.json")) ? "php"
          : existsSync(path.join(contextDir, "go.mod")) ? "go"
            : existsSync(path.join(contextDir, "pom.xml")) || existsSync(path.join(contextDir, "build.gradle")) || existsSync(path.join(contextDir, "build.gradle.kts")) ? "java"
              : rustBinary ? "rust" : "unknown";
  const lifecycle = ["preinstall", "install", "postinstall", "prepare"].some((k) => typeof scripts[k] === "string");
  const yarnBerry = existsSync(path.join(contextDir, ".yarnrc.yml")) || existsSync(path.join(contextDir, ".yarn"));
  const manifestFiles = !hasPackageJson || hasWorkspaces || lifecycle || yarnBerry || existsSync(path.join(contextDir, "pnpm-workspace.yaml"))
    ? null
    : ["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", ".npmrc"]
      .filter((f) => existsSync(path.join(contextDir, f)))
      // Prisma's client generates from the schema during install.
      .concat(existsSync(path.join(contextDir, "prisma")) && statSync(path.join(contextDir, "prisma")).isDirectory() ? ["prisma"] : []);
  const javaBuildTool = existsSync(path.join(contextDir, "pom.xml")) ? "maven"
    : existsSync(path.join(contextDir, "gradlew")) || existsSync(path.join(contextDir, "build.gradle")) || existsSync(path.join(contextDir, "build.gradle.kts")) ? "gradle" : null;
  return {
    hasPackageJson, packageManager, hasBuildScript: !!scripts.build, hasStartScript: !!scripts.start, runtime, javaBuildTool,
    dotnetProject, dotnetWeb, dotnetAssemblyName, rustBinary,
    hasMavenWrapper: existsSync(path.join(contextDir, "mvnw")), hasGradleWrapper: existsSync(path.join(contextDir, "gradlew")),
    hasStaticEntry: existsSync(path.join(contextDir, "index.html")) || existsSync(path.join(contextDir, "public", "index.html")),
    needsNativeToolchain,
    hasServerDeps: SERVER_DEPS.some((d) => Object.prototype.hasOwnProperty.call(deps, d)),
    mainEntry,
    manifestFiles,
    needsOpenssl: ["prisma", "@prisma/client"].some((d) => Object.prototype.hasOwnProperty.call(deps, d) || devDependencies.includes(d)),
    startScript: typeof scripts.start === "string" ? scripts.start : null,
    devDependencies,
  };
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
/** COPY manifests (and Prisma's schema), install, then copy the rest. */
function manifestFirst(files: string[], install: string): string[] {
  const manifests = files.filter((f) => f !== "prisma");
  return [
    ...(manifests.length ? [`COPY ${JSON.stringify([...manifests, "./"])}`] : []),
    ...(files.includes("prisma") ? ['COPY ["prisma", "./prisma/"]'] : []),
    `RUN ${install}`,
    "COPY . .",
  ];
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
export function generateDockerfile(builder: Exclude<Builder, "auto" | "dockerfile">, inputs: BuilderInputs, detected: Detected): string {
  const version = (fallback: string, max = 2) => {
    const s = (inputs.runtimeVersion ?? "").trim();
    return new RegExp(`^\\d{1,2}(?:\\.\\d{1,2}){0,${max - 1}}$`).test(s) ? s : fallback;
  };
  const tag = nodeTag(inputs.runtimeVersion);

  if (builder === "node") {
    if (detected.runtime !== "node") throw new Error("No package.json found. Choose the builder that matches this repository or add a Dockerfile.");
    if (!detected.hasPackageJson) throw new Error("No package.json found. A Node.js app needs one, or choose the Dockerfile builder.");
    const install = installCmd(detected.packageManager);
    const build = inputs.buildCommand?.trim() || (detected.hasBuildScript ? runScript(detected.packageManager, "build") : null);
    // No "start" script: a server's package.json "main" is the next best guess (node app.js).
    const start = inputs.startCommand?.trim() || (detected.hasStartScript ? startScript(detected.packageManager) : detected.mainEntry ? `node ${detected.mainEntry}` : null);
    if (!start) throw new Error('No start command. Add a "start" script to package.json, set "main" to your server file, or set a start command.');
    const prune = (detected.devDependencies?.length ?? 0) > 0 && !startNeedsDevDependencies(start, detected.hasStartScript && !inputs.startCommand?.trim() ? detected.startScript : null, detected.devDependencies);
    return [
      `FROM node:${tag}-alpine`,
      ...(detected.needsNativeToolchain ? ["RUN apk add --no-cache python3 make g++ linux-headers"] : []),
      ...(detected.needsOpenssl ? ["RUN apk add --no-cache openssl"] : []),
      "WORKDIR /app",
      // Manifests first: unchanged dependencies reuse the cached install layer on the next build.
      ...(detected.manifestFiles?.length ? manifestFirst(detected.manifestFiles, install) : ["COPY . .", `RUN ${install}`]),
      ...(build ? [`RUN ${build}`] : []),
      // Dev dependencies were needed to build, not to run: drop them so the image (and its scan) only
      // carries what the app loads. A failed prune keeps them rather than failing the build.
      ...(prune ? [`RUN ${pruneCmd(detected.packageManager)} || echo "Couldn't prune dev dependencies; keeping them."`] : []),
      `CMD ["sh", "-c", ${JSON.stringify(start)}]`,
      "",
    ].join("\n");
  }

  if (builder === "python") {
    if (detected.runtime !== "python") throw new Error("No requirements.txt or pyproject.toml found. Choose the builder that matches this repository or add a Dockerfile.");
    const start = inputs.startCommand?.trim();
    if (!start) throw new Error("Set a Python start command, for example `python app.py` or `gunicorn app:app`.");
    const py = version("3.12", 2);
    return [
      `FROM python:${py}-slim`,
      "ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1",
      "WORKDIR /app",
      "COPY . .",
      "RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; elif [ -f pyproject.toml ]; then pip install --no-cache-dir .; fi",
      ...(inputs.buildCommand?.trim() ? [`RUN ${inputs.buildCommand.trim()}`] : []),
      `CMD [\"sh\", \"-c\", ${JSON.stringify(start)}]`,
      "",
    ].join("\n");
  }

  if (builder === "php") {
    if (detected.runtime !== "php") throw new Error("No composer.json found. Choose the builder that matches this repository or add a Dockerfile.");
    const start = inputs.startCommand?.trim() || "apache2-foreground";
    const php = version("8.3", 2);
    return [
      "FROM composer:2 AS composer",
      `FROM php:${php}-apache`,
      "COPY --from=composer /usr/bin/composer /usr/bin/composer",
      "WORKDIR /var/www/html",
      "COPY . .",
      "RUN if [ -f composer.json ]; then composer install --no-dev --prefer-dist --no-interaction --no-progress; fi",
      ...(inputs.buildCommand?.trim() ? [`RUN ${inputs.buildCommand.trim()}`] : []),
      `CMD [\"sh\", \"-c\", ${JSON.stringify(start)}]`,
      "",
    ].join("\n");
  }

  if (builder === "go") {
    if (detected.runtime !== "go") throw new Error("No go.mod found. Choose the builder that matches this repository or add a Dockerfile.");
    const go = version("1.24", 2);
    const build = inputs.buildCommand?.trim() || "go build -trimpath -ldflags='-s -w' -o /out/app .";
    const start = inputs.startCommand?.trim() || "/app/app";
    return [
      `FROM golang:${go}-alpine AS build`,
      "WORKDIR /src",
      "COPY . .",
      `RUN mkdir -p /out && ${build} && if [ ! -x /out/app ] && [ -x app ]; then cp app /out/app; fi && test -x /out/app`,
      "FROM alpine:3.21",
      "RUN apk add --no-cache ca-certificates",
      "WORKDIR /app",
      "COPY --from=build /out/app /app/app",
      `CMD [\"sh\", \"-c\", ${JSON.stringify(start)}]`,
      "",
    ].join("\n");
  }

  if (builder === "java") {
    if (detected.runtime !== "java" || !detected.javaBuildTool) throw new Error("No Maven or Gradle project found. Choose the builder that matches this repository or add a Dockerfile.");
    const java = version("21", 1);
    const maven = detected.javaBuildTool === "maven";
    const build = inputs.buildCommand?.trim() || (maven
      ? (detected.hasMavenWrapper ? "chmod +x ./mvnw && ./mvnw -B -DskipTests package" : "mvn -B -DskipTests package")
      : (detected.hasGradleWrapper ? "chmod +x ./gradlew && ./gradlew --no-daemon build -x test" : "gradle --no-daemon build -x test"));
    const artifact = maven ? "target" : "build/libs";
    const image = maven ? `maven:3.9-eclipse-temurin-${java}` : `gradle:8.10-jdk${java}`;
    const runtime = inputs.startCommand?.trim() || "java -jar /app/app.jar";
    return [
      `FROM ${image} AS build`,
      "WORKDIR /src",
      "COPY . .",
      `RUN ${build} && mkdir -p /out && artifact=$(find ${artifact} -maxdepth 1 -type f -name '*.jar' ! -name '*-sources.jar' ! -name '*-javadoc.jar' -print -quit) && test -n \"$artifact\" && cp \"$artifact\" /out/app.jar`,
      `FROM eclipse-temurin:${java}-jre`,
      "WORKDIR /app",
      "COPY --from=build /out/app.jar /app/app.jar",
      `CMD [\"sh\", \"-c\", ${JSON.stringify(runtime)}]`,
      "",
    ].join("\n");
  }

  if (builder === "ruby") {
    if (detected.runtime !== "ruby") throw new Error("No Gemfile found. Choose the builder that matches this repository or add a Dockerfile.");
    const ruby = version("3.4", 2);
    const start = inputs.startCommand?.trim();
    if (!start) throw new Error("Set a Ruby start command, for example `bundle exec rackup -o 0.0.0.0` or `bundle exec puma -b tcp://0.0.0.0:$PORT`.");
    return [
      `FROM ruby:${ruby}-slim`,
      "ENV BUNDLE_WITHOUT=development:test",
      "WORKDIR /app",
      "COPY . .",
      "RUN bundle install",
      ...(inputs.buildCommand?.trim() ? [`RUN ${inputs.buildCommand.trim()}`] : []),
      `CMD [\"sh\", \"-c\", ${JSON.stringify(start)}]`,
      "",
    ].join("\n");
  }

  if (builder === "dotnet") {
    if (detected.runtime !== "dotnet") throw new Error("No .NET project file found. Choose the builder that matches this repository or add a Dockerfile.");
    if (!detected.dotnetProject) throw new Error("This repository has multiple .NET project files. Use a Dockerfile to select and publish the intended project.");
    const assembly = detected.dotnetAssemblyName;
    if (!assembly || !/^[A-Za-z0-9._-]+$/.test(assembly)) throw new Error("The .NET assembly name is not a simple file name. Set a custom start command or use a Dockerfile.");
    const dotnet = version("10.0", 2);
    const start = inputs.startCommand?.trim() || `dotnet /app/${assembly}.dll`;
    const projectPath = detected.dotnetProject.replace(/\\/g, "/");
    const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    const publish = inputs.buildCommand?.trim() || `dotnet publish ${shellQuote(projectPath)} -c Release -o /out`;
    return [
      `FROM mcr.microsoft.com/dotnet/sdk:${dotnet} AS build`,
      "WORKDIR /src",
      "COPY . .",
      `RUN ${publish}`,
      `FROM mcr.microsoft.com/dotnet/${detected.dotnetWeb ? "aspnet" : "runtime"}:${dotnet}`,
      "WORKDIR /app",
      "COPY --from=build /out/ ./",
      ...(detected.dotnetWeb ? ["ENV ASPNETCORE_HTTP_PORTS=8080"] : []),
      `CMD [\"sh\", \"-c\", ${JSON.stringify(start)}]`,
      "",
    ].join("\n");
  }

  if (builder === "rust") {
    if (detected.runtime !== "rust" || !detected.rustBinary) throw new Error("No single Rust binary target found in Cargo.toml. Add a package or [[bin]] name, or use a Dockerfile for workspace or multi-binary projects.");
    if (!/^[A-Za-z0-9_-]+$/.test(detected.rustBinary)) throw new Error("The Rust binary target name contains unsupported characters. Set a custom start command or use a Dockerfile.");
    const rust = version("1.85", 2);
    const build = inputs.buildCommand?.trim() || `cargo build --release --bin ${detected.rustBinary} && install -D target/release/${detected.rustBinary} /out/app`;
    const start = inputs.startCommand?.trim() || "/app/app";
    return [
      `FROM rust:${rust}-slim-bookworm AS build`,
      "WORKDIR /src",
      "COPY . .",
      `RUN mkdir -p /out && ${build} && test -x /out/app`,
      "FROM debian:bookworm-slim",
      "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libgcc-s1 && rm -rf /var/lib/apt/lists/*",
      "WORKDIR /app",
      "COPY --from=build /out/app /app/app",
      "RUN useradd --system --uid 10001 --create-home app",
      "USER 10001:10001",
      `CMD [\"sh\", \"-c\", ${JSON.stringify(start)}]`,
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
    ...(detected.needsNativeToolchain ? ["RUN apk add --no-cache python3 make g++ linux-headers"] : []),
    ...(detected.needsOpenssl ? ["RUN apk add --no-cache openssl"] : []),
    "WORKDIR /app",
    "COPY . .",
    `RUN ${install}`,
    // Fail at the build step with a useful message rather than at COPY with "/app/dist: not found".
    `RUN ${build} && (test -d ${outDir} || (echo "Build finished but the output folder '${outDir}' doesn't exist. Set the output directory to where your build writes files, or use the Node.js builder if this is a server app." >&2; exit 1))`,
    `FROM node:${tag}-alpine`,
    "WORKDIR /app",
    "RUN npm install -g serve@14",
    `COPY --from=build /app/${outDir} ./public`,
    SERVE_CMD,
    "",
  ].join("\n");
}
