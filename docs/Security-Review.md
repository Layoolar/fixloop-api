# Security review (Phase 10)

Reviewed 2026-12-22 across `fixloop-api`, `fixloop-actions` and `fixloop-frontend`. Each line says what protects it and which test proves it.

## Tenant isolation
- Every route takes `workspaceId` from the session, never from the client. Lookups by id always include `workspaceId`.
- Runner endpoints: the job token is bound to one task attempt; the OIDC exchange checks repo id, owner id, event, workflow file, mode and run id.
- Tested: `test/security.test.ts` "tenant isolation" tries 19 write/read routes and 7 lists from another workspace (all 403/404, nothing changed, nothing leaked), plus runner tokens and OIDC tokens against another workspace's task.

## Secrets
- Logs: pino removes known fields (top level and one level down) and runs `redact()` on messages and error messages/stacks. Found and fixed in this review: field rules only matched nested keys, so a top-level `botToken` would have been logged.
- Stored data: events, failure summaries and the whole task result are redacted on the server (second pass; the Action already redacts).
- Action: everything sent back goes through `redactDeep` in `FixloopApi.postResult`, including the customer's own secret values. Found and fixed in this review: a fix result's test output could carry a secret if the test command printed one.
- PR body: redacted before the PR is opened. The diff itself is scanned and the PR is refused if an added line looks like a secret.
- Tested: `test/security.test.ts` "secret redaction"; Action `test/fix.test.ts` and `test/main.test.ts` "api client".

## Prompt injection
Support messages, repo files, DB values and test output are untrusted. What they cannot change:
- **Tools and permissions**: fixed in the Action's code per mode (`tools`, `allowedTools`, `disallowedTools`, `permissionMode: dontAsk`, path guard hook with `onFailure: block`, `settingSources: []`). Nothing in the task payload selects tools.
- **Commands**: the only commands are `install` and `test` from the customer's committed `.fixloop.yml`. The agent can't run a shell.
- **SQL**: parser allow-list (one SELECT, no side-effect functions, no system schemas) inside a read-only transaction with the customer's read-only user.
- **Approval**: replies are sent only by a person clicking Approve; fixes start only from a person's click; PRs are never merged.
- **Evidence**: facts must cite a query that ran or a file that exists, otherwise they become hypotheses.
- **Cost**: found and fixed in this review: turn count and timeout came from the server payload without a ceiling. The Action now caps them (80 turns, 40 minutes) so even a compromised server can't run up the customer's bill.
- Prompts label all untrusted input as data (`<support_conversation untrusted="true">`), and JSON is escaped so it can't close the tag.

## Limits
- Body size: 256 KB on every JSON route (413). Every string field has a max length; Telegram text is cut to 4000 characters.
- Rate limits (in memory, per instance): 600/min per IP on `/api`, 30/min per IP on auth, 10 login attempts per email per 15 minutes (any IP), 1200/min per IP on webhooks, 240/min per runner token. 429 with `Retry-After`.
- Runner: 64 KB result, 300 events per attempt, 2000-character events.
- Tested: `test/security.test.ts` "rate and size limits".

## Dependencies and supply chain
- `pnpm audit --prod`: Action and frontend clean. API had two high advisories in Prisma's CLI config loader (`effect`, `deepmerge-ts`), not reachable with customer input; fixed with pnpm overrides, Prisma CLI re-checked.
- Third-party actions pinned to full commit SHAs (`actions/checkout`). The Agent SDK runtime is installed at an exact version with `--ignore-scripts`. Customers pin this Action to a SHA.
- Never `pull_request_target`.

## Retention
- `DELETE /api/workspace` (owner types the workspace name): removes the Telegram webhook, uninstalls the GitHub App, deletes all workspace rows and the accounts of users in no other workspace. Running jobs lose their token at once.
- Tested: `test/security.test.ts` "workspace deletion".

## Open items
- Rate limits are per instance; use a shared store if the API runs on more than one instance.
- No account lockout or CAPTCHA beyond the per-email login limit.
- A removed member's account remains (it can't see any workspace); full account deletion is not built.
- The review was done by the same author as the code. An outside review before handling real customer data is recommended.
