# Go live: what you need

Short list. Details in [Deploy.md](Deploy.md).

## Hosting
- Postgres database (Neon, Supabase, Railway or RDS)
- API server (Node 23): `pnpm build`, `npx prisma migrate deploy`, `node dist/server.js`
- Frontend (Vercel or any Node host), `API_URL` pointing at the API
- Domains: `chattaloop.com` (app) and `api.chattaloop.com` (API), HTTPS on both

## API settings (.env on the server)
- `DATABASE_URL`, `PUBLIC_API_URL`, `PUBLIC_APP_URL`
- `ENCRYPTION_KEY`, `SESSION_SECRET`: new random values, never the dev ones
- `ANTHROPIC_API_KEY`: sorting messages and quick answers
- `QUICK_ANSWER_MODEL`: Opus 5.5 by default; Haiku to save money
- `TRIAL_ANTHROPIC_API_KEY`: a separate Anthropic key just for trials, with a monthly spend limit set in the Anthropic Console (empty = no trial offer)
- Ask Anthropic for zero data retention on that trial key
- Check `TRIAL_DAYS` (14), `TRIAL_TOKEN_LIMIT`, `TRIAL_JOB_TOKEN_LIMIT` fit your budget
- `ACTION_REF`: the commit SHA of the released fixloop-actions (use `c253a632b08c8fe9f4a13506496a5768862e8046` or later: trial Claude and the row-level security fix)

## Setup extras (optional)
- `STAFF_EMAILS`: your email, to open the setup funnel page (/internal/funnel)
- `RESEND_API_KEY` + `EMAIL_FROM`: reminder emails (max 2 per sign-up). Verify the sending domain in Resend first
- Frontend `NEXT_PUBLIC_BOOKING_URL`: your calendar link for "Book a 15-minute setup call"
- Frontend `NEXT_PUBLIC_SETUP_VIDEOS`: record the 30-second step videos, then add their embed links

## GitHub
- Production GitHub App: callback `https://api.chattaloop.com/api/github/callback`, webhook `https://api.chattaloop.com/api/webhooks/github`
- Put its App ID, slug, private key, client ID, client secret and webhook secret in `.env`
- App permissions: add **Secrets: Read and write** (lets customers save keys from the Setup page; optional, a fallback exists)

## Database helpers
- Supabase: create an OAuth app (supabase.com → your organization → OAuth Apps), scopes Projects read + Database write, redirect `https://api.chattaloop.com/api/supabase/callback`; set `SUPABASE_OAUTH_CLIENT_ID` and `SUPABASE_OAUTH_CLIENT_SECRET`
- Neon (optional): apply to Neon's partner program for OAuth; until then Neon users paste the address once

## Channels
- Telegram: shared bot token from @BotFather (`TELEGRAM_SHARED_BOT_TOKEN`), privacy mode off
- WhatsApp: Meta business verification approved, number added, permanent token, webhook `https://api.chattaloop.com/api/webhooks/whatsapp`
- Slack: create the Chattaloop Slack app and turn on public distribution ([Slack-App.md](Slack-App.md)), then set the 3 `SLACK_*` values

## WooCommerce shops
- Run the new database migrations (`npx prisma migrate deploy`) before starting the API
- `api.chattaloop.com` and `chattaloop.com` must be live with HTTPS: the plugin has both addresses built in
- Let the API server make outgoing HTTPS calls (it calls shops directly)
- On each shop, WordPress background jobs (WP-Cron) must work, or products and pages don't sync
- Order lookups and suggested answers need `ANTHROPIC_API_KEY` on the API server (the same key as quick answers)
- If a shop uses a firewall or security plugin, let it accept calls to `/wp-json/chattaloop/v1/`
- Deploy the `assets/` folder next to `dist/` (the chat box script is read from it)
- Open `https://api.chattaloop.com/chat/v1.js` in a browser: it must show the script
- If a CDN or proxy sits in front of the API, let it pass the `Origin` and `X-Chattaloop-Visitor` headers
- Live test on a real staging shop first, with WordPress 7.2 and WooCommerce 11.4 (the versions the plugin says it's tested with): install the zip, connect, sync, chat, order lookup, disconnect
- Deploy the API before the frontend: the public WooCommerce pages and the plugin download go live with the frontend
- Create the WordPress.org account `chattaloop`, or change `Contributors` in the plugin's `readme.txt` to yours
- Finish the privacy policy and terms (marked draft today): WordPress.org reviewers open both links
- Submit `fixloop-wordpress/dist/chattaloop-for-woocommerce.zip` at wordpress.org/plugins/developers/add (build it with `composer zip`)
- After approval: upload the plugin and the images in `.wordpress-org/` (steps in the plugin's README), then set `listing` in the frontend's `src/lib/plugin.ts`

## Business
- Real prices on the landing page (they're placeholders today)
- Privacy policy and terms reviewed (the `/docs/terms` page)
- Support email on the site
