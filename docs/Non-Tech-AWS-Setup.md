# Non-technical founder with Postgres on AWS (DEFERRED)

> Written 2027-01-01. Status: **deferred**. We focus on WooCommerce shops first ([WooCommerce-Plan.md](WooCommerce-Plan.md), Roadmap §4).
> Checklist items: Phase 28 in [Checklist.md](Checklist.md). Builds on the easy setup in [Easy-Setup-Plan.md](Easy-Setup-Plan.md) (Phases 21–27).

## Who

A founder who can't code. Their app's code is on GitHub and its database is Postgres on AWS (RDS or Aurora). They want Chattaloop to answer customers using real account data.

## What they do today (after Phases 21–27)

1. Sign up at chattaloop.com. Setup opens as a step-by-step wizard.
2. Connect a channel (shared Telegram bot, WhatsApp, Slack), or try the demo. Quick answers from Knowledge work in about 5 minutes, with no GitHub needed.
3. Connect GitHub and pick their repos. The main app is chosen automatically.
4. Add the helper file (workflow). This opens a pull request, and they click Merge on GitHub.
5. Claude: use the trial, or paste an Anthropic key (sealed in the browser and saved to GitHub).
6. Database (Go deeper page): paste the owner connection link. A one-off `db_setup` job creates a read-only user and deletes the owner link.
7. Connection test.
8. Share the customer link.

Steps 1–5, 7 and 8 work for this founder. **Step 6 is where they get stuck.**

## The problem

1. **GitHub can't reach the database.** Most RDS databases are private: they sit inside the company's AWS network (VPC) with "Publicly accessible" off. Jobs run on GitHub's servers, so both the `db_setup` job and later investigations time out. The founder sees a failure they can't act on.
2. **The connection link is hard to find.** The AWS console shows the endpoint, port and master username, but not a ready link. The password is often kept in AWS Secrets Manager, and the founder has to build `postgresql://user:pass@host:5432/db` by hand.
3. **Encryption.** RDS for Postgres 15 and later forces encrypted connections (`rds.force_ssl=1`). `readOnlyUrl()` in `fixloop-actions/src/modes/db-setup.ts` copies the pasted link's query string. A hand-built link without `?sslmode=require` may be refused, or lose encryption on older versions.
4. **Opening the firewall is risky.** Making the database public and allowing GitHub's IP ranges is possible, but the ranges are large and change. A founder shouldn't be asked to do this alone.

## Options (none built yet)

- **A. Send it to the developer by default.** When the host ends in `.rds.amazonaws.com`, the Database card says "AWS databases usually need a developer" and puts "Send to my developer" first (the hand-off from Phase 23).
- **B. The setup helper knows AWS.** Teach the setup helper chat (Phase 27, `SETUP_GUIDE` in `fixloop-api/src/setup/helper.ts`) the AWS steps: where the endpoint is, where the password is, how to check "Publicly accessible", and when to stop and hand off. Add a short AWS video slot.
- **C. Link builder.** A small form (endpoint, port, user, password, database) that builds the link and adds `sslmode=require` for RDS hosts. It also fixes problem 3 for pasted links.
- **D. Clear error for private databases.** When the connection test or `db_setup` times out on an RDS host, show one sentence: "Your database is private to AWS", with buttons for A, E and F.
- **E. Run jobs inside their AWS.** A one-click AWS CloudFormation template that starts our self-hosted runner (`fixloop runner`, `FIXLOOP_RUNS_ON`) in their VPC. Jobs then reach the private database without opening it up. A developer or an admin still has to click it.
- **F. Guided public access.** Step-by-step guide to "Publicly accessible" plus a security-group rule, with the risks spelled out. Last resort only.
- **G. "Connect AWS" helper.** The founder signs in to AWS (a cross-account IAM role created by a CloudFormation quick-create link). We list their databases, pick the app's one, and do E or F for them. Biggest build; needs an AWS security review.
- **H. Code-only first.** The database is already optional. For AWS users, say so plainly: go live with code, logs and Knowledge; answers that need account data say so; add the database later through A–G.

## Suggested order when we pick this up

C + D first (small), then A + B (copy and helper), then E (template), then H. G only if many AWS customers ask.
