# Research: keyless Claude with Workload Identity Federation (WIF)

Result: possible later, as a "no key to paste" option for customers with their own Anthropic account. Not built.

- Anthropic supports WIF for GitHub Actions: each run gets GitHub's signed OIDC token and swaps it for a short-lived Anthropic token. No stored API key.
- Customer does once, in their Anthropic Console (Settings → Workload identity → GitHub Actions): register GitHub's issuer (`https://token.actions.githubusercontent.com`), create a service account, add a rule for their repo.
- Workflow: job already has `id-token: write`; it fetches a token with audience `https://api.anthropic.com`, writes it to a file and sets `ANTHROPIC_IDENTITY_TOKEN_FILE` (plus the rule's settings).
- For us: add an optional step to the helper file and pass those env vars to Claude Code. Open question: confirm the Claude Code runtime in the Action reads the WIF variables before offering it.
- Trial Claude (phase 26) stays the zero-setup path; WIF is for paying customers who want no long-lived key.

Sources: https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions, https://platform.claude.com/docs/en/manage-claude/workload-identity-federation
