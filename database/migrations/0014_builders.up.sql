-- Lodestar migration 0014: build engine providers (spec §10.2).
--
-- Besides a hand-written Dockerfile, a service can be built from source with an
-- auto-detected builder: 'node' (a Node.js app) or 'static' (a static site). The
-- agent detects the package manager and build/start scripts and generates the
-- Dockerfile. Optional overrides: build command, start command (node), output
-- directory (static) and runtime version.

ALTER TABLE services
    ADD COLUMN builder         text NOT NULL DEFAULT 'dockerfile' CHECK (builder IN ('dockerfile', 'node', 'static')),
    ADD COLUMN build_command   text,
    ADD COLUMN output_dir      text,
    ADD COLUMN runtime_version text;
