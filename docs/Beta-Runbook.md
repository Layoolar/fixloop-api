# Beta runbook

What to do before inviting design partners, and when something breaks during the beta.

## 1. Before inviting anyone

Deploy first (see `Deploy.md`), then do one full run on **fresh accounts**: a new GitHub org, a new Telegram bot and a new Anthropic key. Use the demo repo (`fixloop-demo`, see its `DEMO.md`).

- [ ] Sign up. Open Setup and follow it top to bottom.
- [ ] Connect the Telegram bot. Message it and check the ticket shows up in the inbox, triaged.
- [ ] Install the GitHub App on the demo repo only. Check that it does not ask for Contents access.
- [ ] Add the workflow file and the two secrets to the demo repo (`ANTHROPIC_API_KEY`, `FIXLOOP_DATABASE_URL`). Turn on "Allow GitHub Actions to create and approve pull requests".
- [ ] Run the connection test until it passes.
- [ ] Story 1 (investigation): run DEMO.md story 1 (order 1042). A draft reply appears, you approve it, and the reply arrives in Telegram.
- [ ] Story 2 (bug): run DEMO.md story 2 (order 1045, WELCOME10). Start the fix. A PR opens with the tax fix and the tests pass.
- [ ] Merge the PR on a throwaway copy of the repo. The issue page shows "merged".
- [ ] Invite a second person. They join as a member and see the same inbox.
- [ ] Disconnect checks (below). Then delete the workspace and check that the bot webhook is gone and the App is uninstalled.

## 2. Failure drills

Each drill is already covered by an automated test. Repeat it once by hand on the real accounts and check the Jobs page shows the error and the "how to fix" box.

| Drill | How to cause it by hand | Expected on Jobs page | Test |
|---|---|---|---|
| Missing workflow | Delete `.github/workflows/fixloop.yml` | `workflow_missing`, issue freed | api `tasks.test.ts` "missing workflow fails the task" |
| Missing secret | Delete the Anthropic key secret | `run_failed_before_report` with the run link | api `tasks.test.ts` "workflow_run completed without a result"; actions `config-inputs.test.ts` "empty key" |
| Bad Anthropic key | Set the secret to a wrong key | `model_auth_failed` | actions `agent.test.ts` "recognizes a bad API key" |
| DB unreachable | Point the DB secret at a closed port | `database_error`, no password shown | actions `investigate.test.ts` "database connection failure" |
| Runner timeout | Cancel the run in GitHub, or block the runner | task `expired` after the deadline | api `tasks.test.ts` "expires unclaimed and overdue tasks" |
| Tests fail | Break a test on purpose, then start a fix | draft PR, `tests_failed` | actions `fix.test.ts` "failed tests -> draft PR"; api `fix.test.ts` "draft PR from failing tests" |
| PR permission denied | Turn off "Allow GitHub Actions to create and approve pull requests" in repo settings | `pr_failed` with a hint | actions `fix.test.ts` "PR permission error" |
| Callback lost | Block the API from the runner for a minute | result arrives after retries; if not, `run_failed_before_report` or `expired` | actions `main.test.ts` (retry after 503); api `tasks.test.ts` workflow_run and expiry tests |
| Duplicate job | Click Investigate twice fast | one task only | api `tasks.test.ts` "same requestId is idempotent"; `telegram.test.ts` "duplicate update once" |

## 3. Disconnect and uninstall checks

| Action | Expected | Test |
|---|---|---|
| Disconnect GitHub in Integrations | App uninstalled on GitHub, repos disabled, running jobs cancelled | api `github.test.ts` "disconnect deletes the installation" |
| Uninstall the App from GitHub's side | same as above, done once even if GitHub sends the event twice | api `github.test.ts` "processes installation.deleted once" |
| Disconnect Telegram | webhook removed, token wiped, new messages rejected | api `telegram.test.ts` "disconnect removes the webhook" |
| Send a reply after disconnect | refused | api `replies.test.ts` "refuses to send through a disconnected bot" |
| Delete the workspace | everything gone, hooks removed, other workspaces untouched | api `security.test.ts` "owner deletes everything" |

## 4. Incidents

Severity:

- **P1**: a secret or customer data leaked, a reply went out without approval, or a PR opened on the wrong repo. Drop everything.
- **P2**: jobs fail for every customer, or the API is down.
- **P3**: one customer's jobs fail, or a wrong triage.

P1 steps, in order:

1. Stop the harm. Set the API to maintenance (stop it) or disconnect the affected integration.
2. Tell the affected customer within 24 hours: what happened, what data, what we did.
3. Ask them to rotate any exposed key (their Anthropic key, DB password, bot token). We cannot rotate their keys for them.
4. If it was our key or secret: rotate it, redeploy. Never rotate `ENCRYPTION_KEY` without re-encrypting stored credentials first.
5. Write a short note: cause, fix, the test added so it cannot happen again.

P2 steps: check `/health`, then the logs (pino, JSON), then Postgres. Retry failed jobs from the Jobs page once fixed.

## 5. Support for design partners

- One shared channel per partner (Telegram or Slack). Answer within one working day.
- First question to ask: the job ID from the Jobs page, and the GitHub run link next to it.
- Most issues are setup issues. The "how to fix" box on the job usually has the answer: send it to them.
- We never ask for their keys, DB URL or code. If we need to see a failure, ask for the run log with secrets already masked by GitHub.
- Keep a simple list of every reported problem and what fixed it. Turn repeats into Setup page hints or FAQ entries.
