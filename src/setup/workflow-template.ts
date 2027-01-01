// The customer workflow file (copy of fixloop-actions/templates/fixloop.yml), filled in with this
// server's API URL and the pinned Action ref, for the Setup page's copy button.

const APP_TOKEN_ACTION = "actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e # v3.5.0";

/** Hub access: a short-lived token for the system's other repos, from the customer's own GitHub App. */
function hubStep(write: boolean): string {
  return `      - id: hub
        if: \${{ vars.FIXLOOP_APP_CLIENT_ID != '' }}
        uses: ${APP_TOKEN_ACTION}
        with:
          client-id: \${{ vars.FIXLOOP_APP_CLIENT_ID }}
          private-key: \${{ secrets.FIXLOOP_APP_PRIVATE_KEY }}
          owner: \${{ github.repository_owner }}
          permission-contents: ${write ? "write" : "read"}
${write ? "          permission-pull-requests: write\n" : ""}`;
}

export function renderWorkflow(apiUrl: string, actionRef: string, opts: { databases?: string[] } = {}): string {
  // Named databases of a system: one read-only secret each, FIXLOOP_DB_<NAME>.
  const dbLines = (opts.databases ?? []).map((n) => `            ${n}=\${{ secrets.FIXLOOP_DB_${n.toUpperCase()} }}`).join("\n");
  const databases = dbLines ? `\n          databases: |\n${dbLines}` : "";
  return `# Fixloop workflow. Save as .github/workflows/fixloop.yml on your default branch.
# Secrets (Settings -> Secrets and variables -> Actions):
#   Claude, one of (if both are set, the API key is used):
#     CLAUDE_CODE_OAUTH_TOKEN  a Claude subscription (needs Anthropic's approval for a paid product): run \`claude setup-token\`
#     ANTHROPIC_API_KEY        your Anthropic API key, the default (an organization secret works for every repo)
#   FIXLOOP_DATABASE_URL   read-only Postgres URL, in the investigation-home repo only
#   FIXLOOP_DB_<NAME>      more read-only databases of a system (see "databases" below)
#   Reading a system's other repos (hub mode), one of:
#     variable FIXLOOP_APP_CLIENT_ID + secret FIXLOOP_APP_PRIVATE_KEY   your own GitHub App (\`npx fixloop hub-app\`)
#     secret FIXLOOP_HUB_TOKEN                                         a fine-grained read-only token (\`npx fixloop hub-token\`)
#   Optional log search (investigate jobs only, read-only keys; pick sources in .fixloop.yml "logs"):
#     SENTRY_AUTH_TOKEN, DATADOG_API_KEY + DATADOG_APP_KEY, LOKI_TOKEN, FIXLOOP_AWS_ACCESS_KEY_ID + FIXLOOP_AWS_SECRET_ACCESS_KEY
#   Optional variable FIXLOOP_RUNS_ON: your own runners, e.g. ["self-hosted","linux"] (\`npx fixloop runner\`). Default: GitHub's ubuntu-latest.
name: Fixloop
run-name: Fixloop \${{ inputs.mode }} \${{ inputs.task_id }}
on:
  workflow_dispatch:
    inputs:
      task_id:
        description: Fixloop task ID
        required: true
        type: string
      attempt:
        description: Attempt number
        required: true
        type: string
      mode:
        description: investigate or fix
        required: true
        type: choice
        options: [investigate, fix]

permissions: {}

concurrency:
  group: fixloop-\${{ inputs.task_id }}
  cancel-in-progress: false

jobs:
  investigate:
    if: inputs.mode == 'investigate'
    runs-on: \${{ fromJSON(vars.FIXLOOP_RUNS_ON || '"ubuntu-latest"') }}
    timeout-minutes: 20
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
${hubStep(false)}      - uses: ${actionRef}
        with:
          task-id: \${{ inputs.task_id }}
          attempt: \${{ inputs.attempt }}
          mode: investigate
          api-url: ${apiUrl}
          anthropic-api-key: \${{ secrets.ANTHROPIC_API_KEY }}
          claude-code-oauth-token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          database-url: \${{ secrets.FIXLOOP_DATABASE_URL }}
          hub-token: \${{ steps.hub.outputs.token || secrets.FIXLOOP_HUB_TOKEN }}${databases}
          log-secrets: |
            SENTRY_AUTH_TOKEN=\${{ secrets.SENTRY_AUTH_TOKEN }}
            DATADOG_API_KEY=\${{ secrets.DATADOG_API_KEY }}
            DATADOG_APP_KEY=\${{ secrets.DATADOG_APP_KEY }}
            LOKI_TOKEN=\${{ secrets.LOKI_TOKEN }}
            AWS_ACCESS_KEY_ID=\${{ secrets.FIXLOOP_AWS_ACCESS_KEY_ID }}
            AWS_SECRET_ACCESS_KEY=\${{ secrets.FIXLOOP_AWS_SECRET_ACCESS_KEY }}

  fix:
    if: inputs.mode == 'fix'
    runs-on: \${{ fromJSON(vars.FIXLOOP_RUNS_ON || '"ubuntu-latest"') }}
    timeout-minutes: 30
    permissions:
      contents: write
      pull-requests: write
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
${hubStep(true)}      - uses: ${actionRef}
        with:
          task-id: \${{ inputs.task_id }}
          attempt: \${{ inputs.attempt }}
          mode: fix
          api-url: ${apiUrl}
          anthropic-api-key: \${{ secrets.ANTHROPIC_API_KEY }}
          claude-code-oauth-token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          github-token: \${{ github.token }}
          hub-token: \${{ steps.hub.outputs.token || secrets.FIXLOOP_HUB_TOKEN }}
`;
}
