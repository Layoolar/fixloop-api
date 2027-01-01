# Easy setup: a plan to make Chattaloop setup possible for anyone

> Written 2027-01-01. Goal: a support lead, founder or ops person with no coding background gets value alone, in minutes. The technical part becomes a few clicks a developer can finish in about 3 minutes, with no terminal.
> Nothing here is built yet. Items marked **(verify)** rely on a third-party behavior to confirm before building.

---

## 1. Where people get stuck today

What the Setup page asks today, and why a non-technical person stops:

| Step today | What it asks | Why a non-technical person stops |
|---|---|---|
| 1. Connect Telegram | Shared bot (easy) or BotFather token | Fine with the shared bot. "Webhook" and "token" words scare people |
| 2. Connect GitHub | Install the GitHub App | Many don't know if they have GitHub, or which "organization" to pick |
| 3. Choose repositories | Enable repos, write a description for each, pick an "investigation home" | Jargon. They don't know what a repo does, or which one has the database |
| 4. Workflow and secrets | Copy a YAML file into the repo, create secrets, run `claude setup-token` or make an API key | Impossible without a developer: YAML, GitHub secrets and a terminal |
| 5. Connection test | Click Test on the investigation home | Errors are technical (OIDC, workflow_dispatch) |
| (Database) | Create a read-only database user with SQL | Impossible without a developer |
| (Fixes) | Turn on a GitHub Actions setting | Hidden deep in GitHub settings |

The two hard problems:
- **Nothing useful happens until all 5 steps are done.** Without GitHub, Chattaloop only sorts messages. It writes no draft replies, so a non-technical person sees no value alone.
- **Steps 4 and the database need a developer and a terminal.** The CLI and the Claude Code plugin help developers, not everyone else.

---

## 2. Principles

1. **Value first, setup later.** Show a real draft reply within 3 minutes of signing up, before any GitHub step.
2. **One question per screen.** A wizard, not a long page. Each screen says what happens and why, with one main button.
3. **Never make people type what we can detect.** Pick repos, the main app and descriptions automatically; ask only when unsure.
4. **No terminal, no YAML, no copy-paste of code** for the default path. The CLI stays for developers who like it.
5. **Hand off, don't block.** Any technical step has a "Send this to my developer" button that gives a link to just that step.
6. **Plain words everywhere.** No "repository", "workflow", "secret" or "OIDC" in the default screens (glossary in §6).
7. **The trust story stays true.** Every shortcut keeps the rule "we don't see your code, your database or your Claude key", or says plainly what changes.
8. **Every error has a button.** No error shows without a one-click fix or a "send to developer" link.

---

## 3. The new setup in three levels

### Level 1: "Start answering" (anyone, about 3 minutes, no GitHub)

1. **Sign up** (email, or Google sign-in later). Workspace name taken from the company name.
2. **"Where do your customers message you?"** Big tiles: WhatsApp, Telegram, Slack, Email/helpdesk.
   - WhatsApp: our number, nothing to create. Shows the support link and a QR code to put on their site.
   - Telegram: our shared bot by default. "Use my own bot" stays under "More options".
   - Slack: the one-click "Add to Slack" button.
   - Helpdesk: pick the tool and follow 2 screens.
3. **"Teach Chattaloop about your product."** Paste your website or help-center address. We read the public pages and save them as Knowledge. Uploading files (PDF or Word) and typing FAQs also work.
4. **"Try it now."** A QR code and a button: "Message yourself a test question". The person sends a question from their phone and watches it appear in the inbox, with a draft reply written from their Knowledge.
5. **Done: "You're live."** Their support link is ready to share. Then a banner: "Want answers about orders and accounts too? Connect your app" (Level 2).

**New capability needed: quick answers from Knowledge.** Today drafts come only from investigations in GitHub. Add a "quick answer" that runs on our side with our model: it sees only the customer's message and the company's Knowledge, exactly what triage already sees. It handles "how do I…" and "what's your refund policy" questions. If the question needs account data ("where is my order?"), the draft says so and suggests Level 2.

### Level 2: "Connect your app" (a developer, or anyone brave, about 3 minutes, no terminal)

The first screen offers two big buttons: **"I'll do it"** and **"Send to my developer"**. The second makes an invite link (email or WhatsApp share) that opens a page with only these steps. The developer joins with the Developer role.

1. **Install the GitHub App** (as today), with a short picture-guide on choosing the account.
2. **We choose the repositories.** All repositories the App can see are turned on. We pick the main app (today's "investigation home") automatically:
   - if there's one repository, it's that one;
   - otherwise we score names and languages (api, backend, server; Go/Python/Node over pure frontend) and ask only if two score the same: "Which one talks to your database?" with two buttons.
   - Descriptions come from GitHub's own description and language. The first connection test also writes a one-line description from inside the runner (the code never leaves their GitHub), and the person can edit it.
3. **"Add Chattaloop's helper file to GitHub"** (today's workflow). One button opens GitHub's "new file" page with the file already filled in (GitHub supports `?filename=…&value=…` on the new-file page **(verify length limits)**). The person clicks GitHub's green "Commit changes" button. We notice the file within seconds and tick the step. No copying, and no new permission for us.
4. **"Give Chattaloop a Claude key."** See §4 for the three choices. The default is a guided API key: a button opens Anthropic's key page, they click "Create key", then paste it into our box. The box saves it straight into their GitHub (see §4.2, "Save to GitHub from the browser"). No GitHub settings page, no terminal.
5. **Automatic test.** As soon as the helper file and the key are in place, we run the connection test ourselves. Live, plain steps: "Starting a helper in your GitHub… Checking your Claude key… Done." A failure shows one sentence and one button.

### Level 3: "Go deeper" (optional, one card each, any time)

- **Your database** (so answers can use real order and account data). Three ways, easiest first:
  1. **Connect Supabase or Neon** with their sign-in button (OAuth, where a service lets you approve access without sharing a password). We create the read-only user through their official API and save it to GitHub. No SQL. **(verify both offer partner OAuth that can run SQL or create roles)**
  2. **Paste your database address once.** The browser saves it to GitHub as a temporary secret, encrypted (§4.2). A one-time "database setup" job in their own GitHub creates the read-only user, saves its address as the real secret (sealed the same way, §4.2) and deletes the temporary one. We never see either address.
  3. **Developer way:** the SQL and the CLI, as today.
- **Fixes as pull requests:** one button that opens the exact GitHub settings page for "Allow GitHub Actions to create pull requests", with a screenshot showing the checkbox. We check it's on where GitHub lets us **(verify which permission reading this setting needs)**. Otherwise the next fix attempt tells them.
- **Logs (Sentry, Datadog…)** and **issue trackers:** the same "paste a key → saved to GitHub from the browser" pattern.
- **Team:** invite teammates, add the team group with Approve buttons.

---

## 4. The hard parts, solved

### 4.1 The Claude credential (the biggest blocker)

Offer three choices, in this order:

| Choice | Who it suits | Setup | Trust |
|---|---|---|---|
| **A. Chattaloop's Claude** (new) | Non-technical teams, trials | Nothing. We include Claude usage in the plan and bill per investigation | Their code and data are sent to Claude through our account. We must say so plainly. Needs a proxy with no logging and no storage, and Anthropic's zero-retention terms if possible |
| **B. Your own API key** (default for paying teams) | Most teams | 3 clicks + paste (§3, Level 2 step 4) | As today: we never see it |
| **C. Your Claude subscription** | Developers with Claude Pro or Max | Terminal (`claude setup-token`), shown under "Advanced" | As today (keep the legal caveat in Plan §18) |

Recommendation: build B's guided flow first (no trust change). Offer A as **"Try free with our Claude for 14 days"** so a trial needs zero keys, then ask for B when they subscribe. A also makes the Level 1 → Level 2 jump painless.

Research item **(verify)**: Anthropic's Workload Identity Federation might let a GitHub job sign in to the customer's Anthropic account with GitHub's identity token, with no stored key at all. If it works for GitHub Actions, it becomes option B+, with no key to copy ever.

### 4.2 Save to GitHub from the browser (no GitHub settings pages)

Today people must open GitHub's secret settings and paste names and values. Instead:

1. Add **Secrets: write** to the GitHub App. It lets us create or replace a secret, but never read one back; GitHub doesn't allow reading secret values at all.
2. Our page asks GitHub (through our API) for the repository's public key, used only for sealing.
3. **The person's browser seals the value with GitHub's key** (libsodium "sealed box", GitHub's documented method). Only GitHub can open it.
4. We pass the sealed value to GitHub. We can't open it.
5. We show a tick when GitHub confirms, and we can list secret *names* to show what's present.

Honest wording for the trust page: "Your browser locks the key with GitHub's lock before it reaches us. We pass along a box we can't open." Caveat to admit: the page code comes from us, so a customer who wants zero reliance on us uses the CLI or GitHub's own page (both stay available).

The same pattern covers the database (§3 Level 3, option 2), log keys and tracker tokens.

Cost of this choice: the GitHub App asks for one more permission during install. Some security-minded companies may refuse, so keep it optional: an install without it falls back to "open GitHub's secret page" links with copy buttons.

### 4.3 Nobody knows which repository is which

- Automatic main-app pick and descriptions (§3 Level 2 step 2).
- Plain labels: "Main app (has the database)", "Other parts".
- Systems (several repositories for one product): detect automatically when there's more than one enabled repository and offer "Treat these as one product?" Keep hub mode under "Advanced".

### 4.4 Errors people can't read

Rewrite every connection-test result into: what happened (one sentence), why (one sentence), one button. Examples:
- "Your Claude key didn't work. It may have been deleted. [Paste a new key]"
- "GitHub didn't start the helper. The helper file is missing from your main branch. [Add it again]"
- "Your database refused the connection. It may only accept connections from your office network. [Send to my developer]"

---

## 5. Things around the steps

- **Try before connecting anything:** a "See it with demo data" button fills a sandbox workspace with sample messages, a finished investigation and a draft reply, using the existing fixloop-demo repository. People see what they get before doing work.
- **Setup helper chat:** a small "Need help?" assistant on the setup pages. It knows their progress and the docs, answers "what's a repository?" or "where do I find my key?", and can send the developer link. It sees only their setup status, never secrets.
- **Short videos:** one 30-second clip per step, silent with captions, embedded in the step.
- **Nudges:** if someone stops halfway, one email or WhatsApp message the next day with a link that reopens the exact step. Stop after two.
- **Done-for-you call:** for the first 20 customers, a "Book a 15-minute setup call" button. The founder sets it up with them on a screen share. We learn where they struggle.
- **Progress you can share:** a read-only link to the setup status, so the owner can see whether the developer finished.
- **Measure the funnel:** record when each step starts, finishes or fails, with no personal data, plus an internal page showing where people drop off and how long each step takes. Target: 70% of sign-ups reach a first draft; median time to first draft under 5 minutes; Level 2 under 5 minutes for a developer.

---

## 6. Plain words (default screens)

| Today's word | New word |
|---|---|
| Repository | App code (or the repo's name) |
| Investigation home | Main app (has the database) |
| Workflow file / `fixloop.yml` | Chattaloop's helper file |
| GitHub secret | Private key saved in your GitHub |
| Connection test | Check everything works |
| Task / job / run | Investigation or fix |
| OIDC, dispatch, webhook | Not shown. Only in developer details |
| Triage | Sorting |
| Draft reply | Suggested answer |

Technical details stay one click away ("Show developer details") for people who want them.

---

## 7. Build order

Each phase is useful on its own. Rough sizes assume the current codebase.

| # | Phase | What ships | Size |
|---|---|---|---|
| 1 | Quick wins | Wizard layout with one step per screen, plain words, prefilled "Add helper file to GitHub" button, automatic repo and main-app pick, automatic connection test, readable errors | 2–3 days |
| 2 | Value without GitHub | Quick answers from Knowledge, website import into Knowledge, "Message yourself a test question" with QR, channel tiles | 3–4 days |
| 3 | Hand-off | "Send to my developer" invite links per step, Developer role landing page, shareable progress link | 1–2 days |
| 4 | Save to GitHub from the browser | Secrets: write permission (optional), sealed-box saving, secret-name ticks, guided Anthropic key | 2–3 days |
| 5 | Database without SQL | One-time database setup job (paste once), then Supabase/Neon sign-in buttons | 3–5 days |
| 6 | Chattaloop's Claude for trials | Proxy with no storage, usage metering, trial limits, trust-page wording | 4–6 days, after a decision |
| 7 | Polish | Setup helper chat, videos, nudges, demo sandbox, funnel page | 3–4 days |

Start with phases 1 to 3. They remove most drop-off without any trust or legal change.

---

## 8. Decisions (accepted by the founder, 2027-01-01)

1. **Chattaloop's Claude for trials (§4.1 A): yes.** Opt-in, disclosed on the setup screen and the trust page.
2. **Secrets: write on the GitHub App (§4.2): yes**, as an optional permission with the link fallback.
3. **Quick answers from Knowledge (§3 Level 1): yes, in every plan.**
4. **Database sign-ins: both Supabase and Neon.**

Build all phases in §7, in order. Progress is tracked in [Checklist.md](Checklist.md), Phases 21–27.

---

## 9. What stays the same

- The CLI (`npx fixloop init`) and the Claude Code plugin stay for developers.
- The trust table in Plan §2 stays true for options B and C, and for every database path. Option A is the one exception, and it's opt-in and disclosed.
- A person still approves every reply before it's sent.
