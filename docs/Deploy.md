# Deploy

What you must do to run Fixloop on a host. Three parts: Postgres, the API, the frontend.

## 1. Postgres

- Postgres 15 or newer, with TLS. One database for Fixloop (the control plane).
- Back it up daily. It holds encrypted credentials, tickets and task history.

## 2. API (`fixloop-api`)

Run exactly **one instance**. The job queue and rate limits live in memory.

Build and start:

```sh
pnpm install --frozen-lockfile   # also runs prisma generate
pnpm build
pnpm db:deploy                    # prisma migrate deploy: applies new migrations, never resets
NODE_ENV=production pnpm start    # node dist/server.js
```

- Run `pnpm db:deploy` before every start that ships a new migration.
- Health check: `GET /health` returns `{"ok":true,"service":"fixloop-api"}`.
- Stops cleanly on SIGTERM (finishes queued work, then exits).
- The host must give it a public HTTPS URL. Telegram, GitHub and runners all call it.
- It trusts one proxy hop for the client IP (`trust proxy = 1`). Put exactly one load balancer in front.

Environment (all required unless a default is shown; see `.env.example`):

| Name | Value |
|---|---|
| `NODE_ENV` | `production` (turns on secure cookies) |
| `PORT` | default `4000` |
| `LOG_LEVEL` | default `info` |
| `PUBLIC_API_URL` | public HTTPS URL of the API, no trailing slash |
| `PUBLIC_APP_URL` | public HTTPS URL of the frontend, no trailing slash |
| `DATABASE_URL` | Postgres URL |
| `ENCRYPTION_KEY` | 32 random bytes, base64. Never change it after launch: stored credentials become unreadable |
| `SESSION_SECRET` | 32 random bytes, base64 |
| `ANTHROPIC_API_KEY` | Fixloop's own key, used only for triage |
| `TRIAGE_MODEL` | default `claude-haiku-5-5` |
| `TELEGRAM_SHARED_BOT_TOKEN` | optional: Fixloop's shared bot (BotFather: `/setprivacy` → Disable). Webhook is set at startup |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG` | from the GitHub App page |
| `GITHUB_APP_PRIVATE_KEY` | PEM, with `\n` for newlines or base64 of the whole file |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | from the GitHub App page |
| `GITHUB_WEBHOOK_SECRET` | 16+ characters, same value as on the GitHub App |
| `OIDC_AUDIENCE` | exactly equal to `PUBLIC_API_URL` |
| `ACTION_REF` | the Action pinned to a commit, e.g. `org/fixloop-action@<sha>` |
| `RATE_LIMIT_ENABLED` | default `true`. Keep it on |

Generate a key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`

GitHub App settings that must point at this host:

- Webhook URL: `${PUBLIC_API_URL}/api/webhooks/github`
- Callback URL: `${PUBLIC_API_URL}/api/github/callback`, with "Request user authorization (OAuth) during installation" on (GitHub then sends users back here after install; the Setup URL is not used)
- Permissions: Metadata read, Actions read and write, Pull requests read. No Contents permission
- Events: Installation, Installation repositories, Workflow run, Pull request

## 3. Frontend (`fixloop-frontend`)

```sh
pnpm install --frozen-lockfile
API_URL=https://<api host> pnpm build
pnpm start                        # next start, default port 3000
```

- `API_URL` must be set **at build time**. Next.js bakes the `/api/*` rewrite into the build.
- Serve it on HTTPS at `PUBLIC_APP_URL`.

## 4. After the first deploy

- [ ] `GET ${PUBLIC_API_URL}/health` is OK.
- [ ] Sign up, connect a Telegram bot, and check that the bot answers a test message in the inbox.
- [ ] Install the GitHub App on a test repo and check that it appears under Integrations.
- [ ] Run the connection test from the Setup page until it passes.
- [ ] Publish the Action and set `ACTION_REF` to its commit SHA.
