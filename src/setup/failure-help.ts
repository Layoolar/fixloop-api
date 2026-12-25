import { PRODUCT } from "../product.js";

/** What to do about each job failure, written for the person fixing it (Plan §5.1, §12). */
export interface FailureHelp {
  title: string;
  fix: string;
  /** Text the user can paste as-is (a secret name, a YAML snippet, SQL). */
  copy?: string;
}

const WORKFLOW = `.github/workflows/${PRODUCT.workflowFile}`;

const HELP: Record<string, FailureHelp> = {
  workflow_missing: {
    title: "Workflow file not found",
    fix: `Add ${WORKFLOW} to the repo's default branch (copy it from Setup), then click Check workflow file.`,
  },
  dispatch_forbidden: {
    title: "GitHub refused to start the workflow",
    fix: "The GitHub App needs the Actions (read and write) permission on this repo. Open the app's settings on GitHub, accept any pending permission request, then retry.",
  },
  dispatch_rejected: {
    title: "GitHub rejected the workflow inputs",
    fix: `${WORKFLOW} is out of date or was edited. Replace it with the current template from Setup and retry.`,
  },
  dispatch_failed: { title: "Could not reach GitHub", fix: "GitHub had a problem starting the run. Retry in a minute." },
  not_claimed: {
    title: "The workflow never started",
    fix: "The run did not call back within 10 minutes. Check the repo's Actions tab: Actions may be disabled, the runner queue may be full, or the workflow file may have a syntax error.",
  },
  timed_out: { title: "The job ran too long", fix: "The run went past its time limit. Retry; if it keeps happening, add notes that narrow the problem down." },
  run_failed_before_report: {
    title: "The run failed before reporting",
    fix: "Open the run logs on GitHub (link on the job). The usual cause is a missing Claude secret (CLAUDE_CODE_OAUTH_TOKEN for a Claude subscription, or ANTHROPIC_API_KEY), or the job missing `permissions: id-token: write`.",
    copy: "CLAUDE_CODE_OAUTH_TOKEN",
  },
  invalid_input: {
    title: "The job's inputs were refused",
    fix: "The Action refused its configuration (for example a database URL passed to a fix job, a non-https API URL, or an invalid .fixloop.yml). The run log names the exact field.",
  },
  auth_failed: {
    title: `${PRODUCT.name} could not verify the run`,
    fix: `Make sure the workflow file is exactly ${WORKFLOW}, it runs on workflow_dispatch, and the job has \`permissions: id-token: write\`.`,
  },
  model_auth_failed: {
    title: "Claude credential rejected",
    fix: "Replace the secret, then retry. Claude subscription: run `claude setup-token` again and update CLAUDE_CODE_OAUTH_TOKEN (tokens last one year). API key: update ANTHROPIC_API_KEY.",
    copy: "CLAUDE_CODE_OAUTH_TOKEN",
  },
  model_error: {
    title: "Claude had a problem",
    fix: "Anthropic returned an error, or a rate or usage limit was hit. On a Claude subscription, runs count against the limits of the person who made the token. Retry once the limit resets.",
  },
  database_error: {
    title: "Could not query the database",
    fix: "Check FIXLOOP_DATABASE_URL in the investigation-home repo: the host must be reachable from GitHub-hosted runners, SSL on, and the user must have SELECT on your tables.",
    copy: "FIXLOOP_DATABASE_URL",
  },
  timeout: { title: "The agent ran out of time", fix: "Retry with notes that point at the right area, or split the problem." },
  max_turns: { title: "The agent hit its step limit", fix: "Retry with notes that point at the right files or tables." },
  budget_exceeded: { title: "Budget limit reached", fix: "The job stopped at its spending limit. Retry with narrower notes." },
  invalid_output: { title: "The agent's answer was malformed", fix: "Retry. If it repeats, report it to us with the job id." },
  scope_violation: {
    title: "The change touched protected files",
    fix: "No PR was opened. The agent edited a protected path (workflows, secrets, infra or your protected_paths). Retry with notes that keep it to application code.",
  },
  git_error: { title: "Could not push the branch", fix: "Check the job has `permissions: contents: write` and the branch isn't protected by a rule that blocks bots." },
  pr_failed: {
    title: "Could not open the pull request",
    fix: "In the repo: Settings → Actions → General → enable “Allow GitHub Actions to create and approve pull requests”, and give the fix job `permissions: pull-requests: write`.",
  },
  internal: { title: "Unexpected error in the Action", fix: "Retry. If it repeats, send us the job id and the run log." },
  installation_removed: { title: "GitHub was disconnected", fix: "Reconnect GitHub in Integrations." },
  cancelled_by_user: { title: "Cancelled", fix: "Someone cancelled this job." },
};

export function failureHelp(category: string | null | undefined): FailureHelp | null {
  if (!category) return null;
  const base = category.startsWith("needs_review:") ? category.slice("needs_review:".length) : category;
  return HELP[base] ?? { title: base.replace(/_/g, " "), fix: "Open the job's run log on GitHub for details, then retry." };
}
