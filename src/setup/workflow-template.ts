// The customer workflow file (copy of fixloop-actions/templates/fixloop.yml), filled in with this
// server's API URL and the pinned Action ref, for the Setup page's copy button.

export function renderWorkflow(apiUrl: string, actionRef: string): string {
  return `# Fixloop workflow. Save as .github/workflows/fixloop.yml on your default branch.
# Secrets (Settings -> Secrets and variables -> Actions):
#   Claude, one of (if both are set, the subscription token is used):
#     CLAUDE_CODE_OAUTH_TOKEN  your Claude subscription (Pro, Max, Team, Enterprise): run \`claude setup-token\`
#     ANTHROPIC_API_KEY        an Anthropic API key (an organization secret works for every repo)
#   FIXLOOP_DATABASE_URL   read-only Postgres URL, in the investigation-home repo only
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
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: ${actionRef}
        with:
          task-id: \${{ inputs.task_id }}
          attempt: \${{ inputs.attempt }}
          mode: investigate
          api-url: ${apiUrl}
          anthropic-api-key: \${{ secrets.ANTHROPIC_API_KEY }}
          claude-code-oauth-token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          database-url: \${{ secrets.FIXLOOP_DATABASE_URL }}

  fix:
    if: inputs.mode == 'fix'
    runs-on: ubuntu-latest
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
      - uses: ${actionRef}
        with:
          task-id: \${{ inputs.task_id }}
          attempt: \${{ inputs.attempt }}
          mode: fix
          api-url: ${apiUrl}
          anthropic-api-key: \${{ secrets.ANTHROPIC_API_KEY }}
          claude-code-oauth-token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          github-token: \${{ github.token }}
`;
}
