# Fixloop: Build Checklist

> Initial version, 2026-12-22. Design details live in [Plan.md](Plan.md); section numbers (§) point there.
> Tick a box only when the item works and has tests. A mock or scaffold does not count.
> Add a short note after an item if it changed from the plan.

**Order:** Phases 0–7 give **Milestone A** (ticket → triage → investigate → draft → approve → send). Phase 8 gives **Milestone B** (fix → PR). Everything after that is onboarding, hardening and beta readiness.

---

## Phase 0: Foundations

- [x] Plan and checklist written (`docs/`)
- [x] `fixloop-api` scaffold: Express 5 + TypeScript + Prisma + Postgres, Vitest + Supertest, ESLint, `.env.example`, `.gitignore`, README with run steps. *Note: Prisma 6.19, not 7, because Prisma 7 refuses Node 23. pnpm instead of npm, because npm 10.9 crashes resolving Vitest 4's peer dependencies.*
- [x] `fixloop-actions` scaffold: TypeScript Action, `action.yml`, bundled `dist/`, Vitest, README. *Note: composite action, because the Agent SDK's native binary can't be bundled (Plan §8.4).*
- [x] `fixloop-frontend` scaffold: Next.js 16 (App Router) + Tailwind 4 + TypeScript, `/api/*` rewrite to the API
- [x] Product name kept in one constant per repo
- [x] Local dev Postgres instructions (docker-compose file + plain `DATABASE_URL` option)
- [x] `pnpm test`, `pnpm lint` and `pnpm typecheck` pass in all three repos (frontend `test` = typecheck + lint for now)

**Done when:** all three repos install, build and run an empty test suite.

---

## Phase 1: API core

- [x] Config loader validates all env vars with zod; the API refuses to start when one is missing or malformed (§16)
- [x] Logger (pino) with redaction, plus a shared `redact()` helper for free text
- [x] AES-256-GCM `encrypt` / `decrypt` helpers, and SHA-256 helpers for tokens and secrets (plus signed short-lived `state`)
- [x] Prisma schema for every model in §11; first migration
- [x] Sign up (creates a workspace and owner), log in, log out, `GET /api/me`; hashed session tokens in httpOnly cookies
- [x] Workspace guard middleware: every route gets `workspaceId` from the session, never from the client
- [x] `AuditEvent` writer helper. *Also added `GET/PATCH /api/workspace` and `GET /api/workspace/activity` (needed for Settings and Overview).*
- [x] Error format `{error: {code, message}}`, with no stack traces in responses
- [x] Tests: auth flows, a cross-tenant read attempt is blocked, the config validator. *Note: tests use `TEST_DATABASE_URL`. Run `pnpm db:test:migrate` first; it applies migrations without deleting data.*

**Done when:** two workspaces exist and neither can read the other's data through any route.

---

## Phase 2: Telegram ingest (§10)

- [x] `POST /api/integrations/telegram`: validate the token with `getMe`, store it encrypted, `setWebhook` with a random `secret_token` (rolled back if the webhook can't be registered)
- [x] `DELETE /api/integrations/telegram/:id`: `deleteWebhook`, mark it removed, wipe the stored token
- [x] `POST /api/webhooks/telegram/:integrationId`: timing-safe secret header check
- [x] Dedupe by `(integrationId, update_id)`, in the same transaction as the store, so a failed store can be retried
- [x] Normalize into `Conversation` + `Message` (keep only the fields in §10)
- [x] Attach to the chat's open issue, or create a new `Issue` (a `replied` issue goes back to `open` when the end user writes again)
- [x] Telegram client wrapper (`getMe`, `setWebhook`, `deleteWebhook`, `sendMessage`), with a fake for tests; errors never include the token-bearing URL
- [x] Tests: bad secret → 401, duplicate update → stored once, new chat → new issue, follow-up message → same issue, disconnect, cross-tenant

**Done when:** a message sent to the test bot shows up as an issue in the DB.

---

## Phase 3: Triage (§5.2 step 3)

- [x] Triage service: one structured-output call to `TRIAGE_MODEL` (`messages.parse` + `zodOutputFormat`, effort `low`), given the last 20 messages and the repo descriptions. *Not yet run against the live API (no key in this environment). Verify with a real key during the Milestone A run.*
- [x] Zod schema: category, severity, summary, needs_investigation, needs_code_change, suggested_repo_id, confidence, reasoning_summary, suggested_next_step (+ affected_area, reproducibility)
- [x] Invalid output or refusal → `needs_review`; API error → `failed`; never guess
- [x] Runs async after ingest (in-process queue), and re-runs on new messages while the issue is `open`; concurrent runs coalesce into one re-run
- [x] Prompt labels message text as untrusted data; a repo id the model invents is dropped
- [x] Tests: valid output is stored, invalid output → needs_review, prompt-injection text does not change the schema or the routing rules

**Done when:** a new Telegram message produces a triaged issue with a structured result.

---

## Phase 4: GitHub App and repos (§9)

- [x] GitHub client: app JWT (RS256, PKCS#1 keys accepted), installation tokens cached in memory only, fake for tests, real client tested against a local server
- [x] `GET /api/github/install-url` with a signed, short-lived `state`
- [x] `GET /api/github/callback`: OAuth code exchange, then `GET /user/installations` confirms ownership, then link to the workspace; discard the user token. Refuses to move an installation linked to another workspace
- [x] Sync installation repos (`GET /installation/repositories`) into `Repository` (repos no longer granted are disabled); manual `POST /api/github/installations/:id/sync`
- [x] `PATCH /api/github/repositories/:id`: description, `isInvestigationHome` (only one per workspace), enabled
- [x] `POST /api/github/repositories/:id/check`: is `fixloop.yml` present? (Actions API)
- [x] `POST /api/webhooks/github`: HMAC check over the raw body, dedupe by delivery ID
- [x] Handle `installation` (deleted / suspend / unsuspend) and `installation_repositories`. `created` is ignored on purpose: linking happens only through the verified callback
- [x] `DELETE /api/github/installations/:id`: delete the installation through the API, disable repos, cancel active tasks
- [x] Tests: bad signature → 401, duplicate delivery ignored, a forged installation ID in the callback is rejected, uninstall disables repos. *Not yet tested against a real GitHub App (needs founder setup).*

**Done when:** a test GitHub account installs the app on one repo and Fixloop lists it correctly.

---

## Phase 5: Tasks, dispatch and runner auth (§6, §12)

- [x] Task service: create with an idempotency key, state machine with guarded transitions, audit events. *Investigations only run in the investigation-home repo; one active investigation per issue.*
- [x] Dispatch through `POST /repos/{o}/{r}/actions/workflows/fixloop.yml/dispatches` with `task_id`, `attempt`, `mode`. *The run id from the 200 response is stored on the attempt, so the run is bound before the runner even starts. A 404 marks the task `workflow_missing` and the repo's workflow as missing.*
- [x] `POST /api/agent/exchange`: verify the GitHub OIDC JWT (JWKS, issuer, audience, expiry) and every claim check in §6; bind `run_id`; issue a hashed 45-minute job token. *A re-exchange from the same run replaces the token.*
- [x] `GET /api/agent/tasks/:id`: task payload (conversation marked as untrusted data, instructions, system policy, output schema, limits). *Contract in `src/tasks/contract.ts`, policies in `src/tasks/prompts.ts`.*
- [x] `POST /api/agent/tasks/:id/events`: bounded and redacted (300 events per attempt, 2 KB each)
- [x] `POST /api/agent/tasks/:id/result`: zod-validated, idempotent per attempt; a result from an old attempt gets 409. *Body: `{attempt, outcome: succeeded|failed|needs_review, result?, failure?}`.*
- [x] Sweeper: expire unclaimed tasks (10 minutes) and overdue tasks (every minute, in-process)
- [x] `workflow_run` webhook → task `failed` with category `run_failed_before_report` when no result arrived
- [x] Cancel and retry (retry = new attempt and new dispatch). *Also `POST /api/github/repositories/:id/test` (connection test task).*
- [x] Auto-investigate after triage when `needs_investigation` is true and the setting is on
- [x] Tests: OIDC with the wrong repo, owner, event or workflow → 403; expired, reused or cross-tenant job token → 401/403; duplicate result → no-op; old attempt → 409; expiry sweeper. *OIDC tests use a local RS256 key in place of GitHub's JWKS. Not yet run against a real workflow (needs the founder's GitHub App).*

**Done when:** Fixloop dispatches a real workflow and a fake runner (test script) can exchange, fetch, post events and finish the task.

---

## Phase 6: Action, investigate mode (§8.4, §8.5)

- [x] `action.yml` with the inputs from §8.2; secrets masked
- [x] Workflow template `templates/fixloop.yml` (two jobs, SHA-pinned, `persist-credentials: false`). *`actions/checkout` pinned to v7.0.1's commit; the Action's own ref is a placeholder until the public repo exists.*
- [x] `.fixloop.yml` loader with zod and defaults (unknown keys rejected; schema names must be plain identifiers)
- [x] OIDC exchange, fetch task, post events and result (with bounded retries on network, 429 and 5xx only)
- [x] Verify the Agent SDK's current options against the installed version (tool allow-list, permission mode, hooks or `canUseTool`, in-process MCP tools, turn limits) and record the findings in the action README. *Smoke-tested by starting the real runtime with these options and an invalid key.*
- [x] Path guard: deny outside the checkout, `.git/**`, `.env*` and key files. *Also: secret-looking files are moved out of the checkout during the run, so Grep can't surface their contents.*
- [x] `describe_schema` tool
- [x] `sql_query` tool: single-SELECT parser, allowed tables, `BEGIN READ ONLY` + `statement_timeout`, row limit, column redaction. *Plus Postgres's single-statement protocol, and the allowed schemas as `search_path`.*
- [x] Investigation prompt built from the task payload; output validated against the schema; invalid output → `needs_review` result. *SQL/code evidence that doesn't match what actually ran is downgraded to a hypothesis.*
- [x] `connection_test` task type: OIDC works, Anthropic key works, `SELECT 1` works
- [x] Child processes get a scrubbed env; bundled `dist/` checked in
- [x] Tests: the SQL guard rejects INSERT, UPDATE, DELETE, DDL, multiple statements and functions with side effects; path guard; redaction; result size limits. *DB layer also tested against a real Postgres. Not yet run end to end in GitHub Actions with a real key (founder setup).*

**Done when:** an investigate task on the demo repo returns a real diagnosis and a draft reply.

---

## Phase 7: Draft reply, approve and send + minimal UI

- [x] Investigation result → `DraftReply` (status `draft`); issue → `awaiting_approval`
- [x] `PATCH /api/drafts/:id`, `POST /api/drafts/:id/approve` (sends through Telegram as a reply to the original message), `POST /api/drafts/:id/discard`. *Also `GET/PATCH /api/issues`, `GET /api/issues/:id`, and `POST /api/issues/:id/drafts` for a human-written reply.*
- [x] Send failures → `send_failed` with a safe error; retry allowed
- [x] Every approval and send is audited
- [x] Frontend pages: log in / sign up, minimal setup (Telegram token, GitHub install, repo description and investigation home, workflow file to copy, test connection), inbox, issue detail (conversation, triage, timeline, facts vs hypotheses, draft editor with Approve & send). *The workflow file is served by the API, filled in with `PUBLIC_API_URL` and `ACTION_REF`. Smoke-tested through the `/api` proxy (signup, session, pages); not yet checked in a browser.*
- [x] Tests: only workspace members can approve, double-approve sends once, a discarded draft cannot be sent. *Plus concurrent approvals, failed-then-retried send, disconnected bot.*

**Done when (Milestone A):** a Telegram message to the test bot → triage → investigate job in the demo repo → draft in Fixloop → approve → the reply arrives in Telegram.

---

## Phase 8: Fix → PR (§5.3, §8.6)

- [x] `POST /api/issues/:id/fix` (repo picker, notes); follow-up tasks link to the parent via `parentTaskId`. *The newest completed investigation's diagnosis, facts and hypotheses go into the fix instructions. A second click while a fix runs in that repo returns the running task.*
- [x] Action fix mode: `install`, then the agent with edit tools and `run_tests`; no shell, web or DB. *`run_tests` runs only the configured `test` command, at most 8 times. Install and tests get a clean environment (no Anthropic key, GitHub token or DB URL).*
- [x] Fix mode fails if `database-url` is passed
- [x] Post-run checks: empty diff → `no_change`; protected path → `scope_violation`; secret scan. *Hidden secret files are put back before the diff, so they never count as changes.*
- [x] Branch `fixloop/<taskShortId>-<slug>`, with a suffix if it already exists; never the default branch
- [x] Push with the token for that command only; open the PR (draft when tests fail or don't run) with the required body text. *A 403 from the PR call explains the "Allow GitHub Actions to create pull requests" setting.*
- [x] Result with `files_changed`, tests and pr → Fixloop; issue → `pr_opened`
- [x] `pull_request` webhook keeps `prStatus` current (open, closed, merged). *Merged is final: a late "closed" event doesn't undo it.*
- [x] UI: Create fix button, PR link and status, test outcome
- [x] Tests: no-diff, protected path, secret in diff, failed tests → draft PR, branch collision, test timeout. *Not yet run against a real repo: Milestone B's demo run needs the GitHub App and a demo repo (founder steps, §20).*

**Done when (Milestone B):** Create fix on the demo bug → a PR in the demo repo with passing tests, shown in Fixloop.

---

## Phase 9: Full UI and onboarding (§5.1, §14)

- [x] Setup page with all steps, live status, saved progress, copy-paste fixes for each failure. *Progress comes from `GET /api/workspace/setup`, computed from what is really connected, so it can't drift. Every job failure category has a fix text (`src/setup/failure-help.ts`), shown on Setup, Jobs and the issue page. Includes the read-only Postgres user SQL.*
- [x] Overview page (`GET /api/workspace/overview`)
- [x] Jobs page (cancel, retry, failure summary). *Filters by type and state, progress events per job, link to the GitHub run.*
- [x] Integrations page (Telegram, GitHub, repos, disconnect)
- [x] Settings (workspace name, members, auto-investigate toggle). *Members: owners create one-time invite links (7 days, only the hash stored), revoke them, and remove members (their sessions end at once).*
- [x] Empty states and error states on every page

*Checked locally: every new endpoint and page answered OK with the API and UI running (dummy settings, throwaway DB), and an invite link joined a second account as a member. Not checked in a browser by a person.*

**Done when:** a new user can go from sign-up to a passing connection test using only the UI.

---

## Phase 10: Hardening

- [x] Cross-tenant test suite across every route and runner endpoint
- [x] Secret redaction tests (logs, events, results, PR body). *Fixed two gaps found by the tests: top-level secret fields in logs, and test output in fix results.*
- [x] Prompt-injection review: support text, repo files and DB values cannot change tools, permissions or approval. *Also capped turns and timeout in the Action itself.*
- [x] Rate limits on auth, webhooks and runner endpoints
- [x] Size limits enforced on every input
- [x] Dependency review; third-party actions pinned to SHAs
- [x] Retention: delete a workspace's data on request (Settings → Delete workspace)

**Done when:** all security tests pass and the review notes are written into the PR. *Notes are in `docs/Security-Review.md` (no PR yet: nothing is pushed).*

---

## Phase 11: Customer docs (in `fixloop-frontend` or a docs site)

*Public pages at `/docs` in `fixloop-frontend` (content in `src/content/docs.tsx`); linked from the app header and the login page.*

- [x] Getting started
- [x] GitHub App: what it can access and why (no Contents permission)
- [x] GitHub Actions setup: workflow file, secrets, repo setting, `.fixloop.yml`, pinning and upgrading
- [x] Read-only Postgres user: SQL to create one
- [x] Security and data: the trust table from §2, written for customers
- [x] FAQ
- [x] Troubleshooting (each failure in §5.1 and §12)
- [x] Terms and acceptable use, marked **Draft: requires legal review**

**Done when:** every claim in the docs matches the shipped behaviour.

---

## Phase 12: Beta readiness

- [ ] Full end-to-end run on a fresh GitHub account and a fresh Telegram bot (founder action; steps in `Beta-Runbook.md` §1)
- [x] Failure drills: missing workflow, missing secret, bad key, DB unreachable, runner timeout, tests fail, PR permission denied, callback lost, duplicate job (each covered by an automated test; manual repeat on real accounts in `Beta-Runbook.md` §2)
- [x] Disconnect and uninstall verified (tasks cancelled, repos disabled, webhook removed) (tests in github, telegram, replies and security suites; `Beta-Runbook.md` §3)
- [x] Demo repo and demo script ready (`fixloop-demo`, `DEMO.md`)
- [x] Deploy guide written (`Deploy.md`)
- [ ] Hosting live (API, frontend, Postgres) with HTTPS (founder action; follow `Deploy.md`)
- [x] Incident and support process written down (`Beta-Runbook.md` §4–5)
- [ ] First design partners invited (founder action)

---

## Founder actions (not code)

- [ ] GitHub org + public Action repo
- [ ] Development GitHub App registered (permissions, webhook, callback, OAuth during install, private key, client secret)
- [ ] Test Telegram bot
- [ ] Anthropic key for Fixloop triage + a separate "test customer" key
- [ ] Demo repo with a planted bug + demo Postgres with fake data and a read-only user
- [ ] Public HTTPS tunnel for local dev (cloudflared or ngrok)
- [ ] Later: product name, domain, hosting, legal review

---

# Making it sellable (from [Product-Brainstorm.md](Product-Brainstorm.md))

> Added 2026-12-26, in the brainstorm's suggested order (§8 there). Section numbers (§) in this part point to the brainstorm.

## The suggested order (Product-Brainstorm §8), one phase per step

Built in this order on the `feat/roadmap` branch; each step is committed and pushed when done.

1. Groups + client mapping + trust from the group: Phase 13
2. Setup CLI / Claude Code skill + shared bot + org secrets: Phase 14
3. Vouch + re-draft + people directory: Phase 15
4. Team group with Approve buttons + instant acknowledgement: Phase 16
5. Systems + hub mode + multiple databases: Phase 17
6. Close the loop + duplicates + dashboard (and the rest of §6): Phase 18
7. Model billing + roles + audit export (§7), before the first paid contract: Phase 19
8. Slack Connect, helpdesk notes, logs, Linear/Jira/GitHub Issues, private databases: Phase 20

## Phase 13 (step 1): Groups, clients and trust from the group (§4A–D, §5A)

- [x] Group chats: add the bot to a client's group and link the group to a client (Clients page, or a one-time `/link` code)
- [x] Real issues found without a model (IDs, amounts, "failed / stuck / not working"); greetings and chatter ignored
- [x] Messages grouped into issues: reply chains, and the same sender within 2 hours
- [x] The customer's own staff talking in a client group never open or reopen issues
- [x] Replies in groups: draft only, a person approves, the bot replies to the original message
- [x] Trust from the group: members of a client's group count as that client's staff; the agent only sees that client's data (scope hint)
- [x] Live test passed: order 1042 shared, 1044 refused as another client's, the greeting ignored
- [ ] "Maybe" lane: low-confidence messages wait for a person to accept or ignore
- [ ] Group by order or transaction ID; a person can split or merge issues; Telegram forum topics as separate streams
- [ ] Setup page checks the bot can read group messages (admin or privacy off)
- [ ] Optional "send as me": copy the draft to paste from your own account

## Phase 14 (step 2): Setup CLI, Claude Code skill, shared bot, org secrets (§2A–D)

- [x] `npx fixloop init`: browser sign-in, repo choice, workflow file as a pull request, secrets with `gh secret set` (value on stdin, never seen by Fixloop), `claude setup-token`, read-only database user (SQL shown first), the pull-request repo setting, connection test
- [x] One command per step (`telegram`, `group-link`, `github`, `repos`, `workflow`, `claude`, `database`, `status --json`) so scripts and Claude Code can run them
- [x] Claude Code skill (plugin in `fixloop-cli`): reads the code to describe repos and find the investigation home; never handles secrets. *Validated with `claude plugin validate`; not yet run by a customer.*
- [x] Shared Fixloop bot: one click, no BotFather; a customer link for private chats; one-time group codes; a group can't be taken over by another workspace; own bot still possible. *Live test passed: group linked to Acme with `/link`, private chat started from the customer link, both became issues.*
- [x] Organization secret: the Claude secret saved once for an org's repos (CLI offers it for org-owned repos)
- [x] Repo descriptions suggested (GitHub description in the CLI; from the code in the skill), investigation home guessed (repo name in the CLI; schema files in the skill)
- [ ] Publish `fixloop` to npm (founder action: npm account)
- [ ] Workflow file from the website without the CLI (opt-in, one-time permission for Fixloop to open the PR)
- [ ] Customers pin `@v1` of the Action instead of a commit (`ACTION_REF` hidden), with "update available"
- [ ] "Fix it for me" buttons on the Setup page where the fix is an API call
- [ ] Live ticks on Setup as GitHub reports the secrets and the repo setting
- [ ] Sandbox workspace with the demo repo, to try before setup

## Phase 15 (step 3): Who is reporting: directory, vouch and re-draft (§5B–G)

- [x] People directory: everyone who writes in is remembered; a support agent sets role, client, customer record and "verified"
- [x] Sharing rules per trust level (unverified, client staff, verified customer, internal); the issue page shows which level applied
- [x] "Who is this?" suggestions from the evidence, a confirm button, and an automatic re-draft without a new run. *The investigation writes the reply for its top suggestion up front; it's swapped in only if a support agent confirms that exact customer, otherwise thrown away. Needs the Action with the `identity` field (fixloop-actions `feat/vouch`).*
- [x] Lookup rule: the workspace says how its database records chat users (e.g. `customers.telegram_username`); the agent uses it to suggest who wrote in
- [x] Client invite link: the client's owner shares it with their team; whoever opens it within 7 days is that client's staff; links can be turned off
- [ ] CSV import of people (the lookup rule covers most cases)
- [ ] Self-verification: one-time code to the email or phone on file, or a signed link from the customer's app
- [ ] Approval rules: a second approver for sensitive drafts (refund, chargeback, KYC, account data)
- [ ] Internal reporters skip the customer reply and go straight to diagnosis and fix

## Phase 16 (step 4): Team group with Approve buttons and instant acknowledgement (§4D–E)

- [x] A group can be linked as your own team's group (`/link` code with "team")
- [x] Teammates link their own Telegram to their Fixloop login with a one-time code (t.me start link or `/me <code>`); unlink in Settings
- [x] Team group gets alerts: new issue, draft ready, PR opened
- [x] Approve / Edit / Discard buttons on drafts in the team group; only linked teammates who are still members can press them
- [x] Edit by replying to the bot's prompt; the card updates in place
- [x] Cards stay in step with the website (sent, discarded, edited, re-drafted after "who is this?")
- [x] Bots connected before buttons existed get their webhook refreshed at startup
- [x] Instant "we got this" acknowledgement in customer chats: on by default, custom text, off per workspace or per client
- [x] Website: link Telegram (Settings), acknowledgement settings, per-client switch (Clients)
- [ ] Live test in the Fixloop Test Group

## Phase 17 (step 5): Systems, hub mode and many databases (§3A–F)

- [x] "System": a group of repos, imported from a `.code-workspace` file, a GitHub topic or tick boxes (Systems page and `fixloop system`)
- [x] Each system has its repos, databases, service map and one investigation home (the hub repo); an issue can be set to a system
- [x] Hub mode, default: the customer's own small GitHub App, made by the setup CLI (manifest flow); its key is a secret in their repo; the job gets a short-lived token with `actions/create-github-app-token`
- [x] Hub mode, fallback: a fine-grained read-only token (PAT) saved as a secret (`fixloop hub-token`)
- [x] Setup CLI and Claude Code skill set up hub mode (`hub-app`, `hub-token`, `workflow --system`; skill step 8)
- [x] Service map built from env var names, client base URLs, queue names, shared packages and compose files (`fixloop system-map`, on the laptop; only names are sent)
- [x] Service map shown as a graph, given to the agent as context, and editable by the customer
- [x] Several databases (one read-only secret each, e.g. `FIXLOOP_DB_ACCOUNTS`) with a map of which holds what; the agent picks the right one; every query is logged with its database
- [x] Redaction rules per database (`.fixloop.yml` `databases.<name>`: schemas, tables, redacted columns)
- [x] Cross-repo fixes as one change set: linked PRs, each with its merge and deploy order; one status ("2 of 3 merged")
- [x] Shared contract changes (API shape) flagged for extra review (OpenAPI, protobuf, GraphQL, JSON Schema, `contracts/`)
- [x] Fallback without hub mode: chained investigations, repo to repo (at most 3 hops)
- [ ] Live test with two repos and two databases

## Phase 18 (step 6): Close the loop, duplicates, dashboard and better answers (§6)

- [x] Track merges and deploys (GitHub deployments or a release tag): Settings picks merge, deployment (with environment) or release
- [x] Close the loop: when the fix is merged and deployed, every reporter is told (a person approves the message); sending it resolves the issue
- [x] Duplicates: new reports join the open issue ("3 clients affected"); severity rises with reporters; a person can join or split by hand
- [x] Dashboard: first-reply time, resolution time, drafts sent unchanged, PRs merged, hours saved (Overview page)
- [x] Weekly summary to the team group
- [x] Knowledge: docs, runbooks and past resolved issues as context (kept in the customer's repo or in Fixloop, their choice); past issues only from the same client
- [x] Learn from draft edits (what the team changes before sending), plus written style notes
- [x] Playbooks per issue type (by triage category and words in the report)
- [x] Replies in the reporter's language
- [x] Follow-up answers from known facts, without a full new run: a short run (12 turns) that starts from the earlier findings; "thanks" after a reply starts nothing
- [x] Faster runs: cache the Claude Code install and dependencies; self-hosted runners for teams that have them (`fixloop runner`)
- [x] Alerts and SLAs: alert the team group if a client issue has no reply in 30 minutes (time set in Settings)
- [ ] Live test: merge a fix, see "it's fixed" cards in the team group, send one

## Phase 19 (step 7): Billing, roles and audit before the first paid contract (§7)

- [x] Model billing: the customer's own Anthropic API key is the default (decided); the subscription-token option stays, marked "needs Anthropic approval"; no billing code yet. *If both secrets are set, the Action uses the API key. CLI, Integrations page, docs and workflow template say so.*
- [x] Roles: owner, admin, support agent, developer, viewer. *Invites carry a role; owners and admins change roles; only an owner adds or removes owners; the last owner stays. Every change in the API checks the role, and so do the Telegram team buttons. Buttons the role can't use are greyed out.*
- [x] Audit log export (CSV/JSON), with a date range, for owners and admins (Settings, Data and privacy)
- [x] Retention settings: auto-delete messages after N days (also sent or discarded drafts, team cards, job logs and stored job instructions/results; issues, knowledge and the audit log stay). Runs hourly.
- [x] PII redaction before anything is stored in Fixloop (emails, phones, card-like numbers). *Cards (Luhn check) on by default; emails and phones optional, since some lookups need emails.*
- [x] Data-flow page: what stays in GitHub, what Fixloop stores, what Anthropic sees (docs: Where your data goes)
- [ ] SSO / SAML and SCIM for larger buyers (later)
- [ ] Legal (DPA, terms, subprocessors), then SOC 2 Type 1 → Type 2 (founder)
- [ ] Hosting: data region choice (EU / US), status page, uptime (founder)
- [ ] Final product name, domain and bot name (founder decision; not "Centry")

## Phase 20 (step 8): Slack, helpdesks, logs, trackers, private databases

- [x] Slack Connect shared channels: same flow as Telegram groups (client channel, team channel, buttons). *The customer's own Slack app from Fixloop's manifest; one webhook URL for all; replies go in the thread; Approve / Edit (dialog) / Discard for members whose Slack email matches their login. Not yet tested with a real Slack.*
- [x] Helpdesk private notes with findings and a suggested reply: Zendesk. *A webhook only names the ticket; Fixloop reads it through the API, so a forged webhook can't inject text. Notes are added automatically (or after approval, per helpdesk). The team's replies there count as first reply.*
- [x] Helpdesk private notes: Intercom (deliveries checked with the app's client secret)
- [x] Helpdesk private notes: Freshdesk
- [x] Helpdesk private notes: HubSpot (workflow webhook; note linked to the ticket)
- [x] Logs, read-only tools in the customer's Action: Sentry. *`search_logs` and `get_error_details`; keys only in the investigate job (`log-secrets`), sources in `.fixloop.yml logs`; each search is logged as `l1`, `l2`… and facts must cite it; results masked; never further back than `lookback_hours`.*
- [x] Logs: CloudWatch (FilterLogEvents, signed in the Action without the AWS SDK)
- [x] Logs: Datadog
- [x] Logs: Grafana Loki (plain text matched inside your selector, or raw LogQL)
- [x] Issue trackers: Linear. *"Create ticket" on the issue page with the findings and a link back; a comment when the fix is live.*
- [x] Issue trackers: GitHub Issues (through the installed App; needs the Issues read and write permission added to the App)
- [x] Issue trackers: Jira (Cloud, API token)
- [x] Private databases: self-hosted runner guide + workflow option (`FIXLOOP_RUNS_ON`, `npx fixloop runner`, docs page "Private databases")
- [x] Private databases: a small connector container the customer runs. *`connector/` in fixloop-actions; the Action uses it when the database URL is `https://fixloop:<token>@host`; it checks the SQL again, runs it read-only, masks columns, rate-limits and logs queries; requests can only narrow its limits.*
- [ ] Live tests with real keys (Slack, helpdesks, logs, trackers): the founder adds the keys
- [x] WhatsApp on Fixloop's own number (Meta Cloud API): support link per workspace, issues from one-to-one chats, 24-hour reply window, listen-only mode. *Built and tested with a fake Meta; live test with the test number next. See Roadmap.md.*
- [ ] WhatsApp: bring your own number (Roadmap §2)
- [ ] Email, Discord (later)
- [ ] On-call alerts; assignment, SLAs and priorities (later)
- [ ] MySQL, then MongoDB (later)

---

> Added 2027-01-01: easy setup for non-technical teams. Design in [Easy-Setup-Plan.md](Easy-Setup-Plan.md) (§ numbers in this part point there). All four decisions in its §8 are accepted. Built in order on `feat/easy-setup`, committed and pushed after each phase.

## Phase 21: Quick wins (§7 phase 1)

- [x] Setup as a wizard: one step per screen, a progress bar, one main button, "Why we need this" and "Show developer details" on each step
- [x] Plain words on the default screens (glossary §6); technical words only under "developer details"
- [x] "Add the helper file to GitHub" button: opens GitHub's new-file page with the workflow filled in (`?filename=&value=`); the step ticks itself when the file appears. Check GitHub's URL length limit
- [x] Automatic repository choice: turn on every repository the App can see, pick the main app (one repo, or name and language score), ask only on a tie
- [x] Picture guide on the GitHub App step: which account or organization to pick, and what "all repositories" vs "only select" means
- [x] Several repositories turned on: offer "Treat these as one product?" (a system, §4.3); hub mode stays under "Advanced"
- [x] Descriptions from GitHub's description and language; the first connection test writes a better one-line description from inside the runner (editable)
- [x] Automatic connection test when the helper file and a Claude secret are in place, with live plain-language progress
- [x] Readable errors: every connection-test failure becomes one sentence of what, one of why, and one button (§4.4)
- [x] Tests for the repo pick, the description update and the automatic test trigger

## Phase 22: Value without GitHub (§7 phase 2)

- [x] Sign-up asks for the company name and uses it as the workspace name
- [x] Channel tiles on the first screen: WhatsApp (our number, support link and QR code), Telegram (shared bot by default; "Use my own bot" under "More options"), Slack, helpdesk (pick the tool, then at most 2 screens)
- [x] One-click "Add to Slack" with a Chattaloop Slack app (distributed app, OAuth install); the customer's own app from the manifest stays under "More options". Founder creates and submits the Slack app (steps in [Slack-App.md](Slack-App.md))
- [x] Website import into Knowledge: crawl the public pages of a given address (same domain only, page and size limits, robots.txt respected), store as articles, re-crawl on demand
- [x] File import into Knowledge (PDF, Word, text) and typed FAQs
- [x] Quick answers from Knowledge: a draft written on our side from the customer's message plus the workspace's Knowledge only (what triage already sees); says when account data is needed and points to Level 2. In every plan
- [x] "Message yourself a test question": QR code and link to the workspace's channel; the inbox highlights the test issue and its draft
- [x] "You're live" screen with the support link, then the Level 2 banner
- [x] Tests: crawl limits and same-domain rule, quick answers never see other workspaces' Knowledge, drafts still need approval

## Phase 23: Hand-off (§7 phase 3)

- [x] "Send to my developer" on every technical step: an invite link (email, slack, or WhatsApp share) that opens only the remaining technical steps
- [x] Developer role landing page after joining through that link
- [x] Shareable read-only progress link for the owner
- [x] Tests: invite links expire, are single-use and give only the Developer role

## Phase 24: Save to GitHub from the browser (§7 phase 4)

- [x] GitHub App: optional Secrets read and write permission (founder updates the App); everything still works without it
- [x] API: repository public key and secret-name listing through the installation; a relay endpoint that accepts only sealed values and never logs them
- [x] Browser sealing with libsodium sealed box (GitHub's documented method); the value never reaches our API unsealed
- [x] Ticks per secret from the names GitHub lists
- [x] Claude step offers three choices: our Claude for the trial (Phase 26), your own API key (default), your Claude subscription (under "Advanced", terminal)
- [x] Guided Anthropic key: a button to Anthropic's key page, a paste box, saved with the sealed flow
- [x] Fallback without the permission: a link to GitHub's secret page, with copy buttons for the name
- [x] Trust page and docs: "your browser locks it with GitHub's lock", and the caveat that the page code comes from us
- [x] Tests: the relay rejects unsealed-looking input, nothing is logged, tenant isolation on the public-key and relay endpoints

## Phase 25: Database without SQL (§7 phase 5)

- [x] Paste once: the owner address is saved as a temporary GitHub secret (sealed); a one-time `db_setup` job in the customer's GitHub creates the read-only user, saves its address as `FIXLOOP_DATABASE_URL` (sealed in the runner with the repo's public key, relayed by us) and deletes the temporary secret
- [x] Supabase sign-in (partner OAuth): create the read-only role through their API, save the address to GitHub. Check what Supabase's OAuth allows first (OAuth apps with Database write can run SQL; needs `SUPABASE_OAUTH_CLIENT_ID/SECRET`)
- [ ] Neon sign-in (partner OAuth): the same. Check what Neon's OAuth allows first (blocked: Neon's OAuth is only for approved partners; Neon users use "paste once" meanwhile)
- [x] "Go deeper" page: one card each for the database, fixes, logs, issue trackers and the team (invite teammates, team group with Approve buttons), each showing done or not
- [x] "Fixes as pull requests" card: a deep link to the Actions setting with a picture of the setting (detecting it needs the Administration permission, so it isn't detected)
- [x] Log-tool and tracker keys saved with the same sealed flow
- [x] Tests for the `db_setup` task (Action side: the owner address is never printed, the temporary secret is removed, failure leaves no user behind)

## Phase 26: Chattaloop's Claude for trials (§7 phase 6)

- [x] A model proxy on our side for trial workspaces: short-lived per-job credential instead of a key in the runner; no storage or logging of prompts and outputs
- [ ] Anthropic zero data retention for the proxy key, if Anthropic agrees (founder)
- [x] Usage metering per workspace, a 14-day trial with usage limits, and a clear switch to the customer's own key when they subscribe
- [x] Setup screen and trust page say plainly that trial jobs send code and data to Claude through our account
- [x] Research: Anthropic Workload Identity Federation from GitHub Actions, for keyless own-account Claude ([Research-WIF.md](Research-WIF.md))
- [x] Tests: proxy tokens are per job, expire, and stop working after the trial

## Phase 27: Polish (§7 phase 7)

- [x] Demo sandbox: "See it with demo data" fills a sample workspace (messages, a finished investigation, a draft)
- [x] Setup helper chat: answers setup questions from the docs and the workspace's setup status; never sees secrets
- [x] 30-second captioned video per step (founder records; the pages embed them): slots built, filled from `NEXT_PUBLIC_SETUP_VIDEOS`
- [x] Nudges: at most two messages (email or WhatsApp) with a link back to the exact step (email through Resend; WhatsApp would need an approved Meta template)
- [x] "Book a 15-minute setup call" button for the first customers
- [x] Setup funnel: step started, finished and failed events without personal data; an internal page with drop-off and time per step. Targets: 70% of sign-ups reach a first draft, median time to first draft under 5 minutes, Level 2 under 5 minutes for a developer
- [x] The CLI and the Claude Code plugin still work with the new flow (automatic repo pick, same steps), with tests
- [ ] Google sign-in (later)
- [x] Landing page and docs updated to the new setup (minutes instead of 20, quick answers, trial without a key); real pricing replaces the placeholder (founder: pricing still open, see Go-Live.md)

---

## Phase 28: Non-technical founder with Postgres on AWS (DEFERRED)

> Added 2027-01-01. **Deferred: WooCommerce shops come first** ([WooCommerce-Plan.md](WooCommerce-Plan.md), Phases 29–33). Problem, current steps and options A–H in [Non-Tech-AWS-Setup.md](Non-Tech-AWS-Setup.md). Short version: most AWS databases are private, so GitHub's runners can't reach them, and the founder can't build the connection link alone.

- [ ] C. Link builder on the Database card (endpoint, port, user, password, database); adds `sslmode=require` for `*.rds.amazonaws.com`, also for pasted links
- [ ] D. Clear error when an RDS host times out: "Your database is private to AWS", with buttons for A, E and F
- [ ] A. RDS host detected: "Send to my developer" shown first on the Database card (Phase 23 hand-off)
- [ ] B. Setup helper chat and `SETUP_GUIDE` learn the AWS steps (endpoint, Secrets Manager password, "Publicly accessible", when to hand off); AWS video slot
- [ ] E. One-click CloudFormation template that runs our self-hosted runner (`fixloop runner`, `FIXLOOP_RUNS_ON`) inside their VPC
- [ ] H. Code-only first: the AWS path says plainly the database can come later; answers that need account data say so
- [ ] F. Guided public access (security-group rule for GitHub's IP ranges) with the risks spelled out; last resort
- [ ] G. "Connect AWS" helper: cross-account IAM role by quick-create link, list databases, do E or F for them (needs an AWS security review; only if many AWS customers ask)
- [ ] Tests for C, D and A (RDS host detection, sslmode added, error text)

---

> Added 2027-01-01: WooCommerce shops (current focus). Design in [WooCommerce-Plan.md](WooCommerce-Plan.md) (§ numbers in this part point there). Plugin in the new repo `fixloop-wordpress`; no new server.

## Phase 29: Plugin basics and connect (§3, §4.1–4.2)

- [x] New repo `fixloop-wordpress`: plugin skeleton (GPL, PHP 7.4+), Chattaloop menu and settings page, HPOS compatibility declared
- [x] Connect flow: "Connect to Chattaloop" → approve on chattaloop.com → per-shop secret shared; API stores it encrypted; disconnect on both sides
- [x] Signed calls both ways (HMAC, timestamp, one-time number); HTTPS only
- [x] API: shop connection model, SSRF guard for calls to shops (fixed address, private IPs blocked after DNS, path prefix, timeouts, size limits)
- [x] Tests: plugin (PHPUnit + Brain Monkey) and API (signature, replay refused, SSRF guard, tenant isolation)

## Phase 30: Products and pages into Knowledge (§4.3)

- [x] Plugin sends products (name, price, stock status, short description, link) and chosen pages (shipping, returns, FAQ); resends on save or publish; removes deleted ones
- [x] API: stores them as Knowledge articles from the shop; a sync count on the done screen
- [x] Tests: sync, update and delete; other workspaces never see them

## Phase 31: Order lookups in answers (§4.4–4.5, §5)

- [x] Plugin endpoints `find_order` (order number + matching billing email or phone) and `product_availability`; smallest useful data; rate limit; owner-visible lookup log
- [x] Quick answers gain the tools through Claude tool use; tool results treated as untrusted data; asks for order number and email when missing
- [x] WhatsApp sender's phone matching the billing phone counts as ownership
- [x] Tests: no data without a match, no address or payment fields, drafts still need approval

## Phase 32: Website chat box (§4.6)

- [x] New channel `source = "web"`: chat script served by us, added to shop pages by the plugin; the one-channel rule in the database updated
- [x] Approved replies appear in the box; returning visitors see replies (same browser)
- [x] WhatsApp and Telegram buttons from the shop's support links
- [x] Tests: delivery, a visitor only sees their own chat, rate limits

## Phase 33: Setup path, docs and listing (§6)

- [x] "I use WooCommerce" tile in setup; done screen with synced count and "Try it" link
- [x] Plugin zip download until the WordPress.org listing is approved
- [x] WordPress.org readme (external service section, terms and privacy links), screenshots
- [ ] Founder submits the plugin to WordPress.org
- [x] Docs page for shop owners; landing page section
- [ ] Live test on a real staging shop (founder provides)

## Later (WooCommerce)

- [ ] Signed-in shop customers: `my_orders` with identity vouched for by the plugin (§8.3)
- [ ] Opt-in auto-send for order-status-only answers (§8.1)
- [ ] Actions with team approval: resend order email, order note, cancel unpaid order (§9)
- [ ] Shop health alerts (§9)
