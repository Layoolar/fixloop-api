# fixloop-api

Control plane for Fixloop (working name): Telegram ingest, triage, GitHub App, tasks, runner endpoints, audit log.

Design: [docs/Plan.md](docs/Plan.md) · Progress: [docs/Checklist.md](docs/Checklist.md)

## Requirements

- Node 20.19+ (tested on 23.4)
- pnpm 10
- Postgres 14+

## Run locally

```bash
pnpm install
cp .env.example .env          # fill in values (see comments in the file)
docker compose up -d          # optional local Postgres on port 55432
pnpm db:migrate               # create tables
pnpm dev                      # http://localhost:4000/health
```

## Test

Tests need a disposable Postgres database in `TEST_DATABASE_URL`. External services (Telegram, GitHub, Anthropic) are faked.

```bash
pnpm db:test:migrate          # apply migrations to the test DB (non-destructive)
pnpm test
pnpm typecheck
pnpm lint
```
