# Web build providers

Arcten can deploy an immutable, prebuilt OCI image, or build a service from a Git checkout with an existing Dockerfile or a generated Dockerfile for Node.js, Python, PHP, Go, Java, or static content. Long-running background workers use the same build and revision flow as web applications, but skip HTTP health checks and public edge routing. Prebuilt images must use a fully qualified registry reference pinned by `@sha256:<digest>`; mutable tags are rejected. Public registries work without credentials. Private prebuilt images can use encrypted, per-service credentials configured under the service's **Settings**, or the platform registry credentials in `ARCTEN_IMAGE_REGISTRY_USERNAME` and `ARCTEN_IMAGE_REGISTRY_PASSWORD` when the image host exactly matches `ARCTEN_IMAGE_REGISTRY`. Per-service credentials are decrypted only when dispatching that service's deployment or rollback and are sent to the node over mutual TLS; only the host and username are shown in the panel. Images built from Git use the platform registry configuration for their pushes and pulls.

The service wizard can auto-detect these providers from repository manifests:

| Provider | Detection | Defaults and requirements |
|---|---|---|
| Node.js | `package.json` | Installs with npm, pnpm, or Yarn; runs the `build` script when present and requires a `start` script or explicit start command. |
| Python | `requirements.txt` or `pyproject.toml` | Installs declared dependencies. Requires an explicit start command such as `python app.py` or `gunicorn app:app`. |
| PHP | `composer.json` | Runs production Composer install in PHP Apache. Defaults to Apache on port 80; select the PHP version and use a custom Dockerfile for extensions or server configuration not included in the base image. |
| Go | `go.mod` | Builds the root module into `/app/app`. The default start command is `/app/app`; a custom build command must produce `./app` or `/out/app`. |
| Java | `pom.xml`, `build.gradle`, or `build.gradle.kts` | Uses Maven or Gradle and runs the resulting JAR on a JRE image. A custom start command can select a particular artifact or pass JVM options. |
| Static | `index.html`, `public/index.html`, or a Node project with a build script and no start script | Serves the selected output directory (default `dist`) through a small static server. |

Auto-detection prefers a recognized runtime manifest. A Node project with a build script and no start script is treated as static. A plain static project needs an `index.html` at its root or under `public/`; otherwise choose Static explicitly. Set a start command for projects whose entry point cannot be inferred. Runtime versions are image tags, not compatibility guarantees; choose versions supported by your project and verify builds in your deployment environment.

Generated builds use Docker BuildKit on the selected workload node and share that node's Docker daemon and resources. The build runs inside a Docker build container, but Arcten does not yet provide a separate ephemeral, policy-isolated build pool. Treat repository build scripts and Dockerfiles as untrusted code, restrict which users can deploy, and use dedicated build nodes for untrusted projects. Custom Dockerfiles remain the escape hatch for system packages, PHP extensions, alternate build layouts, and runtime configurations that the presets do not cover.

These providers make the build paths available in the API and UI; language-specific production compatibility still depends on the project and must be verified with real deployments. No claim of successful real-world builds should be inferred from TypeScript compilation alone.
