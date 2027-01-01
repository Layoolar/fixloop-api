# Roadmap

What comes after the 8 steps in [Checklist.md](Checklist.md). Facts about WhatsApp checked against Meta's docs on 2026-12-30.

## 1. WhatsApp: one Fixloop number (now)

Status: built (fixloop-api, fixloop-frontend on feat/roadmap). Live test with the test number pending.

All customers message one WhatsApp number owned by Fixloop, through Meta's Cloud API directly (no Twilio, WATI or 360dialog).

- Webhook in fixloop-api: Meta's GET check (verify token) and POST messages, signed with the app secret (`X-Hub-Signature-256`).
- Route each sender to a workspace the same way as the shared Telegram bot: a support link (`wa.me/<number>?text=<code>`) sets who a person is talking to, and the latest link they opened wins.
- Map the sender's phone number to a person and client (people directory, client mapping).
- Replies go out only inside the 24-hour window (non-template messages). Outside it, the draft goes to the team instead of WhatsApp.
- Optional "listen only" mode: one short acknowledgement, and the team replies elsewhere. `WHATSAPP_LISTEN_ONLY_ACK=false` makes those lines fully silent (no greeting, no acknowledgement).
- Server settings in `.env`: phone number ID, system user token (does not expire), app secret, verify token, the number for links.
- Tests with a fake Meta API; live test with Meta's test number, then a real number.

Limits to know:

- Unverified: 250 people a day, counted only for chats Fixloop starts. Replies to customers who wrote first don't count.
- The business name shows at the top of chats only after a higher limit is reached (verification, or 2,000 good template messages in 30 days). Until then customers may see the phone number.
- Cost: 1,000 free replies a month per number, shared by every customer on that one number. Meta charges per reply after that (since 2026-10-01). Messages from customers are free.
- No groups: a Cloud API number can't join groups made in the WhatsApp app. Tenants message the number one-to-one and are told apart by phone number.

## 2. WhatsApp: bring your own number (next)

Each customer connects their own WhatsApp Business number. They do Meta's verification and pay Meta directly; their 1,000 free replies are their own.

- Stage A, no Meta approval needed by Fixloop: the customer creates their own Meta app and pastes a system user token, phone number ID and app secret into Fixloop (same pattern as the customer's own Slack app). Setup steps shown on the Integrations page.
- Stage B, one click: Fixloop becomes a Meta Tech Provider and adds Embedded Signup. Needs Fixloop's business verification, then App Review (two videos: sending a message, creating a template). Uses Business Integration System User tokens per customer.
- Customers with an Official Business Account (green tick) can also use the Groups API: groups created by the number, up to 8 people each, one group per tenant.

## 3. Easy setup for non-technical teams

Plan: [Easy-Setup-Plan.md](Easy-Setup-Plan.md). Value before GitHub, no terminal, hand-off to a developer, secrets saved from the browser.

## 4. WooCommerce shops (now)

Current focus. One plugin, one "Connect" click: order status and tracking (after an ownership check), products and pages in Knowledge, a chat box on the shop. Plan: [WooCommerce-Plan.md](WooCommerce-Plan.md). Checklist: Phases 29–33. New repo `fixloop-wordpress`; no new server.

## 5. Non-technical founders with Postgres on AWS (deferred)

Most AWS databases are private, so GitHub's runners can't reach them, and the founder can't build the connection link alone. Problem and options A–H: [Non-Tech-AWS-Setup.md](Non-Tech-AWS-Setup.md). Checklist: Phase 28 (deferred).

## 6. Knowledge base: public and team-only (later)

Build a knowledge base per workspace from two sources:

- **Crawled pages:** the website import from Easy setup (Phase 22), kept fresh with scheduled re-crawls.
- **Solved issues:** each resolved issue becomes a draft article (question, cause, answer), with customer names, emails, IDs and data removed. A person reviews it before it's saved.

Two audiences:

- **Public:** articles marked public appear on a help center page the company can link to or embed, and are indexed for search engines. Only reviewed articles with no customer data.
- **Team-only:** internal details (diagnosis, queries, code areas, runbooks) show only to signed-in team members.

Both feed quick answers and investigations. A public article never includes anything from a team-only one.

## 7. Open items from the checklist

- Live tests with real keys: Slack, helpdesks, logs, trackers, GitHub App permissions (Issues read/write, Deployments read, deployment status).
- Publish the `fixloop` CLI to npm.
- Point the demo workflow at the latest Action commit.
- Product name (not final; not "Centry").
