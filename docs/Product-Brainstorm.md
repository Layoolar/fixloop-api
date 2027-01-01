# Fixloop: what it takes for companies to buy it

Brainstorm, 2026-12-26. Written after the first live test, which worked end to end (Telegram → investigation → approved reply; coupon bug → PR).

---

## 1. Summary

**Issue: Setup is too difficult** (about 10 manual steps across Telegram, GitHub, the database and Claude)
Solution
- One command does the setup: `npx fixloop init`, or a Claude Code skill that runs the steps for you.
- A shared Fixloop bot, so customers don't need BotFather (they just add our bot).
- Put secrets once at the GitHub org level, not in every repo.
- Repo descriptions and the "investigation home" are guessed automatically (from READMEs and code), not typed.
- The read-only DB user is created by the CLI, or the SQL is copied in one click, then checked.
- Sensible defaults everywhere; `.fixloop.yml` stays optional.
- The setup page fixes things itself where it can and only asks a human for what it truly can't do.

**Issue: Real products are many repos, and one job sees only one repo** (e.g. a fintech stack with 6 repos: widget, backend, liquidity, accounts, dashboard, risk)
Solution
- A "system": one setup that groups all the repos of a product, imported from a `.code-workspace`, a meta repo or a GitHub topic.
- Hub mode: one job checks out every repo of the system (read-only), so the investigation can follow a request from the widget through the backend to the risk service.
- A service map (who calls whom), built automatically, so the agent knows where to look.
- Several databases, one per service, each with its own read-only secret.
- Cross-repo fixes become a "change set": linked PRs, merge order, one view.

**Issue: B2B support happens in groups, not in a private chat with a bot**
Solution
- First-class group support: one group per client company, mapped to that client.
- Detect which group messages are real issues and ignore chit-chat.
- Group related messages into one issue (reply chains, topics, time windows), with many reporters.
- Never post in a client group without a human approving (except an optional "we're on it" acknowledgement).
- After Telegram: Slack Connect, then helpdesks (Zendesk, Intercom, Freshdesk), WhatsApp and email.

**Issue: The person reporting is often not the registered customer** (the owner signed up; their developer reports the bug; identity checks blocked a useful answer)
Solution
- Trust comes from the group: anyone in the "Acme" group counts as Acme staff, and data is scoped to Acme.
- People directory: link chat users to customer accounts once, by a support agent's click, an import, or a lookup rule.
- "Vouch" button: a support agent confirms who someone is, and the draft is rewritten with the full details.
- Self-verification: a one-time code or link sent to the email on file, or a signed link from the customer's own app.
- Sharing rules per trust level (unverified, client staff, verified owner, internal team).
- Internal reporters (your own devs) skip the customer reply and go straight to diagnosis and fix.

**Issue: Buyers need proof it saves money and that it's safe**
Solution
- Dashboard: time to first reply, time to fix, drafts sent unchanged, PRs merged, hours saved.
- Close the loop: when the fix is merged and deployed, every affected reporter gets told automatically.
- Duplicate detection: ten reports of one bug become one issue.
- Security pack: data-flow page, audit log export, roles, SSO, data retention, DPA, then SOC 2.
- A clear, legal model-billing story (see §7: the subscription token needs Anthropic's approval before we charge).

**Issue: It's slow and only answers from code and DB**
Solution
- Instant acknowledgement while the 1–3 minute runner starts.
- More evidence sources: logs and errors (Sentry, Datadog, CloudWatch), past resolved issues, docs and runbooks.
- Playbooks per issue type (failed payment, stuck KYC, missing payout).
- Approve drafts from Telegram itself (buttons in the team's private group).

**Issue: It doesn't fit how teams already work**
Solution
- Push issues to Linear, Jira or GitHub Issues; alert on-call in Slack or Telegram.
- Assignment, SLAs, escalation and priorities.
- Private databases: a self-hosted runner guide, or a small connector the customer runs.
- More databases: MySQL, then MongoDB.

---

## 2. Setup: from 10 steps to 2

### What setup asks today
1. Create a bot in BotFather and paste its token.
2. Install the GitHub App on selected repos.
3. Write a one-line description per repo.
4. Pick the investigation-home repo.
5. Add the Claude secret (token or API key).
6. Create a read-only DB user by hand (SQL) and add `FIXLOOP_DATABASE_URL`.
7. Copy the workflow file into each repo.
8. Turn on "Allow GitHub Actions to create and approve pull requests" in each repo.
9. Optionally write `.fixloop.yml`.
10. Run the connection test and read the errors.

Each step is a place where a trial dies.

### Ideas

**A. One setup command (biggest win)**
- `npx fixloop init` runs on the developer's machine, where `gh` (the GitHub CLI) and their DB access already work. It:
  - signs in to Fixloop in the browser (no key to paste);
  - lists the org's repos and lets them tick the ones that make up the product;
  - writes `.github/workflows/fixloop.yml` to each repo as a PR (the developer's own permissions, not ours);
  - sets the secrets with `gh secret set` at org or repo level. The values go straight from their machine to GitHub; Fixloop never sees them;
  - runs `claude setup-token` for them if they choose the subscription option;
  - creates the read-only DB role with a generated password and stores the URL as a GitHub secret (it shows the SQL first and asks);
  - turns on the PR-creation repo setting via the GitHub API;
  - runs the connection test and prints plain fixes.
- The same steps also ship as a **Claude Code skill / plugin** ("set up Fixloop for these repos"). Many target buyers already use Claude Code, and it can read the codebase to write better repo descriptions and `.fixloop.yml`.

**B. Remove steps outright**
- **Shared bot**: offer `@FixloopSupportBot` (final name TBD). The customer adds it to their groups and links each group with a one-time code. BotFather stays an option for white-label (their own bot name and logo).
- **Org-level secrets**: one Claude secret and one DB secret for the whole org, limited to the selected repos.
- **Auto descriptions**: read the README, package name and routes, and suggest "Payments API (Node/Express, Postgres)". The human only edits.
- **Auto investigation home**: the repo with the DB migrations or ORM schema.
- **Workflow file via the setup PR**: if the customer prefers clicking to a CLI, a one-time optional permission lets Fixloop open the "add Fixloop workflow" PR. The permission can be removed afterwards. Make it opt-in, since it changes the "no Contents access" promise.
- **Drop `ACTION_REF` from the customer's view**: they pin a major tag (`@v1`) and a bot proposes updates, or Fixloop shows "update available".

**C. Make failures self-explaining**
- The connection test already exists. Add a "fix it for me" button wherever the fix is an API call (e.g. turning on the repo setting).
- Live checklist: green ticks appear as soon as GitHub reports the workflow file, the secrets and the setting.
- Copy-paste commands with the repo name already filled in.

**D. Try before setup**
- A sandbox workspace with the demo repo already connected, so a buyer sees an investigation and a PR in 2 minutes before touching their own code.

---

## 3. Multiple repos

### The problem
One GitHub job token covers one repo. The investigation reads only the investigation-home repo, so a bug that starts in the widget, passes through the backend and fails in the risk service can't be followed. Most real products look like that.

### Ideas

**A. "System" = a group of repos**
- Import from a `.code-workspace` file, a meta repo, a GitHub topic (`fixloop-system-acme`), or tick boxes.
- Each system has repos, databases, a service map and one investigation home.

**B. Hub mode (read across repos)**
- One "hub" job checks out all repos of the system into one folder, read-only for investigations.
- How it gets access without Fixloop holding a broad token:
  - **Option 1 (recommended): the customer's own GitHub App.** The CLI creates a small private app in their org with Contents read (and write for fixes) on the system's repos. Its private key is a secret in the hub repo. At run time the workflow mints a short-lived token with `actions/create-github-app-token`, scoped to the listed repos. Fixloop never gets the key.
  - Option 2: a fine-grained personal access token as a secret. Simpler, but tied to one person and it expires.
- Fixes: the same token pushes a branch and opens a PR in each repo that changed.
- Our trust model stays intact: the code is still only read inside the customer's GitHub Actions.

**C. Service map**
- Built automatically: env var names like `RISK_SERVICE_URL`, HTTP client base URLs, queue/topic names, shared packages, docker-compose links.
- Shown as a graph; the agent gets it as context ("the widget calls backend `/checkout`; the backend calls risk `/score`").
- Customers can correct it.

**D. Many databases**
- A map of database name → secret (`FIXLOOP_DB_ACCOUNTS`, `FIXLOOP_DB_RISK`), each read-only, each with its own redaction rules.
- The agent picks the right DB from the map and the question.

**E. Cross-repo fixes as one change set**
- One issue → several linked PRs, each stating the merge and deploy order.
- One status view: "2 of 3 merged".
- Shared contract changes (API shape) are flagged for extra review.

**F. Fallback without hub mode**
- Chained investigation: the first job says "the cause is likely in risk-service" and Fixloop starts a follow-up job there automatically, passing findings as text. Slower (1–3 minutes per hop), but needs no extra access.

---

## 4. Groups (B2B support)

### How B2B support really works
- One shared group per client company (often Telegram for fintech in Africa and crypto, Slack Connect for SaaS, WhatsApp in some markets).
- Several people per side: the client's ops, devs and founders; your support, devs and account manager.
- Messages are mixed: greetings, follow-ups, screenshots, real incidents, feature asks.
- Nobody types `/start`.

### Ideas

**A. Groups as the main mode**
- Add the bot to the group, then run `/link <code>` (or a button on the setup page) to map the group to a client account.
- Privacy mode: the bot must be an admin or have privacy off to see normal messages. The setup page checks this and explains it in one line.
- Forum groups (Telegram topics): each topic can be its own issue stream.

**B. Detect real issues**
- A cheap filter on every message: is this a support issue, a follow-up to an open issue, or chat?
- It works without a model key: keyword rules plus "mentions an ID, amount, error or failed/stuck/not working".
- Low-confidence messages go to a "maybe" lane for a human to accept or ignore.

**C. Group messages into issues**
- Reply chains, the same reporter within N minutes, the same order or transaction ID, or the same topic.
- One issue can have many reporters and many messages; a human can split or merge.

**D. Replying in groups**
- Default: draft only, a human approves, and the bot replies to the original message.
- Optional instant acknowledgement: "Thanks, we're looking into this (ref #142)." It can be turned off per client.
- Optional "send as me": the draft is copied for the agent to paste from their own account, for teams that don't want a bot voice in client groups.

**E. Internal team group**
- A private group of your own staff gets the alerts: new issue, draft ready (with Approve / Edit / Discard buttons), PR opened.
- Small teams can run everything from Telegram without opening the dashboard.

**F. Other channels (in order of value for B2B)**
1. Slack Connect (shared channels).
2. Helpdesks the client already pays for: Zendesk, Intercom, Freshdesk, HubSpot. Fixloop adds the diagnosis and draft as an internal note, so it fits their workflow instead of replacing it. This may be the easiest sale.
3. WhatsApp (Business API; groups are limited), email, Discord.

---

## 5. Who is reporting (identity and trust)

### The problem
The test showed it: the agent correctly refused to share order details with an unlinked chat user. That's safe but frustrating. In B2B the reporter is usually a client staff member (dev, ops) who was never registered; only the owner signed up.

### Ideas

**A. Trust from the group**
- A group mapped to client "Acme" means every member counts as Acme staff.
- The investigation gets a **tenant scope**: it may only look at Acme's data (e.g. `merchant_id = 123`). The scope rule is set once per system.
- This alone fixes most B2B cases.

**B. People directory**
- Each chat user can be linked to a client account and a role (owner, staff, end customer, internal).
- Ways to link:
  - a support agent clicks "Link to Acme" on the issue;
  - the client owner invites teammates with a link (they open it in Telegram and are linked);
  - a CSV import;
  - a lookup rule, e.g. `customers.telegram_id` or matching the Telegram username against a column (as the agent already tried).
- Links are remembered, so verification happens once per person.

**C. "Vouch" and re-draft**
- When the agent says "identity not verified", the issue shows "Who is this?", with suggestions from the evidence: "Maybe Ada Demo (owns order 1042)?"
- The support agent confirms, and the draft is rewritten automatically with the full details. No second 2-minute run needed if the facts are already found.

**D. Self-verification**
- The bot sends a one-time code to the email or phone on file, and the user types it back.
- Or a signed link: the client's app already knows who the user is, so it opens Telegram with a signed token (like Intercom's identity verification). The best option for end-customer (B2C-of-B2B) support.

**E. Sharing rules per trust level**
- Unverified: general answers only, no account data.
- Client staff (from the group): data for that client only.
- Verified owner or user: their own records.
- Internal team: everything, including technical details.
- Set by default and changeable per workspace; the draft shows which level was used.

**F. Approval rules**
- Any support agent can approve a reply.
- Sensitive drafts (refunds, account data, the words "refund", "chargeback", "KYC") need a second approver, or a lead.
- Every approval is in the audit log.

**G. Internal reporters**
- Your own devs and ops reporting in the internal group skip the customer reply and go straight to investigation, then "Create fix".

---

## 6. Making it worth paying for

**Close the loop (the "wow")**
- Issue → PR → merged → deployed → every affected reporter told "this is fixed", with a human approving the message.
- Track deploys from GitHub deployments or a release tag.

**Duplicates**
- New reports matching an open issue attach to it ("3 clients affected").
- The issue's severity rises with the number of reporters.

**Better answers**
- Knowledge: docs, runbooks and past resolved issues become context (stored in the customer's repo or in Fixloop, their choice).
- Learn from edits: when agents change drafts, keep the changes as style and fact hints.
- Playbooks per issue type: "failed payout → check payouts table, provider status, webhook log".
- Logs and errors: Sentry, Datadog, CloudWatch, Grafana Loki, read-only and run in their Actions like the DB.
- Multilingual replies in the reporter's language.

**Proof of value**
- Dashboard: first-reply time, resolution time, drafts sent unchanged vs edited, PRs opened and merged, estimated hours saved.
- A weekly email or Telegram summary to the owner.

**Fits existing tools**
- Create and sync tickets in Linear, Jira or GitHub Issues.
- Alerts to Slack or Telegram; on-call escalation.
- Assignment, SLAs (alert if a client issue has no reply in 30 minutes), priorities.

**Speed**
- Instant acknowledgement.
- Faster runners: cache the Claude Code install and deps; self-hosted runners for teams that have them.
- Re-use findings: answering the follow-up messages in an issue without a full new run when the facts are known.

**Reach**
- Private databases: a self-hosted runner guide, or a tiny connector container in their network (later).
- MySQL next, then MongoDB.

---

## 7. Trust, security and buying blockers

- **Model billing (must solve before charging)**: the Claude subscription token option needs written approval from Anthropic for a paid product. Options:
  - get that approval;
  - make the customer's own API key the paid default (they own the spend);
  - offer bundled model usage at a markup (we pay Anthropic).
- **Roles**: owner, admin, support agent, developer, viewer.
- **SSO / SAML, SCIM** (Okta, Google) for larger buyers.
- **Audit log export** and data retention settings (auto-delete messages after N days).
- **PII redaction** before anything is stored in Fixloop (emails, phones, card-like numbers).
- **Data-flow page**: what stays in GitHub, what Fixloop stores, what Anthropic sees. This is our strongest selling point; show it plainly.
- **Legal**: DPA, terms, subprocessors list; later SOC 2 Type 1 → Type 2.
- **Hosting**: data region choice (EU / US), status page, uptime.
- **Name and brand**: final product name (not "Centry"), domain, bot name.

---

## 8. Suggested order

1. **Groups + client mapping + trust from the group** (§4A–D, §5A). This makes it work for real B2B support at all.
2. **Setup CLI / Claude Code skill + shared bot + org secrets** (§2A–B). Trials stop dying in setup.
3. **Vouch + re-draft + people directory** (§5B–C). Unblocks the "who is this?" case.
4. **Internal team group with Approve buttons + instant acknowledgement** (§4D–E).
5. **Systems + hub mode + multiple DBs** (§3A–D). Needed for multi-service products.
6. **Close the loop + duplicates + dashboard** (§6). The story that sells renewals.
7. **Model billing decision + roles + audit export** (§7) before the first paid contract.
8. Then: Slack Connect / helpdesk notes, logs integration, Linear/Jira, private DB connector.

---

## 9. Decisions (2026-12-28)

Questions asked before building steps 4–8, the options offered, and what was decided. ✅ = chosen.

**Step 4: who may press Approve on a draft in the team's Telegram group?**
- ✅ Linked team only: only group members who linked their Telegram to a Fixloop login (one-time `/me` code). A stranger added to the group can't send replies to customers.
- Anyone in the team group: simpler, but anyone added to the group can send replies.

**Step 5: how does a hub-mode job get read access to a product's other repos?** (Fixloop never holds this key either way.)
- Customer's own GitHub App: the CLI creates a small private app in their org; its key is a secret in the hub repo; each run makes a short-lived token. Doesn't expire, not tied to one person.
- Personal access token: a fine-grained token pasted as a secret. Quicker, but tied to one person and it expires.
- ✅ Both: the app as the default, the token as a fallback.

**Step 7: who pays Anthropic for the agent's runs?**
- ✅ Customer's key: customers use their own Anthropic API key by default (they own the spend). The subscription-token option stays, labelled as needing Anthropic's approval for a paid product. No billing code from Fixloop.
- Bundled usage: Fixloop pays Anthropic and charges customers (metering, limits, usage page; payments later).
- Metering only: customers keep their own keys; usage is recorded so pricing can be decided later.

**Pushing while building**
- ✅ Push after each step: each step's commit goes to the `feat/roadmap` branch on GitHub (never main), so live tests can use the pushed Action.
- Local only: commit, push when asked.

**Step 8: helpdesks that get Fixloop's findings and a suggested reply as a private note** (agents send the reply themselves; nothing reaches the customer automatically)
- ✅ Zendesk · ✅ Intercom · ✅ Freshdesk · ✅ HubSpot

**Step 8: log and error sources investigations can read** (read-only, inside the customer's GitHub Actions, like the database)
- ✅ Sentry · ✅ Datadog · ✅ CloudWatch · ✅ Grafana Loki

**Step 8: issue trackers Fixloop creates and syncs tickets in**
- ✅ Linear · ✅ Jira · ✅ GitHub Issues (needs the Issues permission added to the Fixloop GitHub App)

**Step 8: private databases not reachable from GitHub's runners**
- Self-hosted runner: a guide plus a workflow option to run jobs on the customer's own runner inside their network.
- Connector container: a small service the customer runs in their network that the job talks to.
- ✅ Both: the runner guide and workflow option, plus the connector.
