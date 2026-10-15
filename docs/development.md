# Development setup

## Requirements

- Node.js 22 LTS and pnpm 10 (`npm i -g pnpm@10`)
- PostgreSQL 16 and Redis 7. The easiest route is `docker compose -f deploy/docker/compose.dev.yml up -d`.

### Windows 11

Use **WSL2 (Ubuntu)** and clone the repo inside the WSL filesystem (`~/src`, not `/mnt/c`). Docker Desktop with the WSL2 backend supplies Postgres and Redis. Run every command below from the WSL shell. Native Windows hosting for workloads isn't supported. Windows is for development and running the panel only.

## Running

```bash
pnpm install
docker compose -f deploy/docker/compose.dev.yml up -d
export LODESTAR_DATABASE_URL=postgres://lodestar:lodestar_dev@localhost:5432/lodestar
pnpm dev
```

| Process | URL |
|---|---|
| Web panel | http://localhost:3000 |
| API | http://localhost:8080/api/v1/health |
| OpenAPI | `packages/contracts/openapi.json` |

The browser only talks to `:3000`. Next.js proxies `/api/*` to the API, so cookies stay same-origin.

### First run

The API applies migrations, then prints a banner with a token starting `lsb_`. Paste it into `/setup`. Each API restart before setup issues a new token and invalidates the old one.

To start again from nothing: `tests/e2e/reset-dev.sh` drops the dev database and restarts the API.

## Changing the API

1. Edit the route and its Zod schemas in `apps/api/src/routes/`.
2. Run `pnpm openapi`. This regenerates `packages/contracts/openapi.json` and `packages/api-client/src/schema.d.ts`.
3. The web panel picks up the new types. TypeScript errors show what to update.

Don't hand-write API types in the web app.

## Migrations

Add `database/migrations/NNNN_name.up.sql` (and a `.down.sql` for reference). The API applies pending migrations at start-up under an advisory lock. `pnpm migrate` runs them on their own. Down migrations are **not** run automatically and may not be reversible.

## Tests

```bash
# API: needs a Postgres database it may wipe (default lodestar_test)
createdb -O lodestar lodestar_test
pnpm --filter @lodestar/api test

# Browser: needs a fresh stack running (pnpm dev) on an empty database
tests/e2e/reset-dev.sh
pnpm test:e2e
```
