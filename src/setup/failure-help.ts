import { PRODUCT } from "../product.js";

/** The one button shown with a problem (Easy-Setup-Plan §4.4). The page decides where each one goes. */
export type HelpAction =
  | "add_helper_file"
  | "add_claude_key"
  | "add_database"
  | "retry"
  | "open_run"
  | "open_app_settings"
  | "open_actions_settings"
  | "reconnect_github"
  | "send_to_developer";

/** What to do about each job failure (Plan §5.1, §12): what happened, why, one button, and developer details. */
export interface FailureHelp {
  /** What happened, in one plain sentence. */
  title: string;
  /** Why, in one plain sentence. */
  why: string;
  action: HelpAction;
  /** Developer details: the exact technical fix. */
  fix: string;
  /** Text the user can paste as-is (a secret name, a YAML snippet, SQL). */
  copy?: string;
}

const WORKFLOW = `.github/workflows/${PRODUCT.workflowFile}`;

const HELP: Record<string, FailureHelp> = {
  workflow_missing: {
    title: "GitHub didn't start the helper", why: `The helper file is missing from your main branch, so GitHub had nothing to start.`, action: "add_helper_file",
    fix: `Add ${WORKFLOW} to the repo's default branch (copy it from Setup), then click Check workflow file.`,
  },
  dispatch_forbidden: {
    title: "GitHub didn't let us start the helper", why: `GitHub hasn't given ${PRODUCT.name} permission to start the helper yet.`, action: "open_app_settings",
    fix: "The GitHub App needs the Actions (read and write) permission on this repo. Open the app's settings on GitHub, accept any pending permission request, then retry.",
  },
  dispatch_rejected: {
    title: "GitHub refused to start the helper", why: `The helper file is out of date or was changed by hand.`, action: "add_helper_file",
    fix: `${WORKFLOW} is out of date or was edited. Replace it with the current template from Setup and retry.`,
  },
  dispatch_failed: { title: "We couldn't reach GitHub", why: `GitHub had a short problem on its side.`, action: "retry", fix: "GitHub had a problem starting the run. Retry in a minute." },
  not_claimed: {
    title: "The helper never started", why: `GitHub Actions may be turned off for this code, or busy.`, action: "open_run",
    fix: "The run did not call back within 10 minutes. Check the repo's Actions tab: Actions may be disabled, the runner queue may be full, or the workflow file may have a syntax error.",
  },
  timed_out: { title: "It ran too long", why: `It took longer than the time limit.`, action: "retry", fix: "The run went past its time limit. Retry; if it keeps happening, add notes that narrow the problem down." },
  run_failed_before_report: {
    title: "The helper stopped early", why: `Usually the Claude key is missing from your GitHub.`, action: "add_claude_key",
    fix: "Open the run logs on GitHub (link on the job). The usual cause is a missing Claude secret (CLAUDE_CODE_OAUTH_TOKEN for a Claude subscription, or ANTHROPIC_API_KEY), or the job missing `permissions: id-token: write`.",
    copy: "CLAUDE_CODE_OAUTH_TOKEN",
  },
  invalid_input: {
    title: "The helper refused its settings", why: `A setting in the helper file or in .fixloop.yml is not valid.`, action: "send_to_developer",
    fix: "The Action refused its configuration (for example a database URL passed to a fix job, a non-https API URL, or an invalid .fixloop.yml). The run log names the exact field.",
  },
  auth_failed: {
    title: `${PRODUCT.name} could not verify the run`, why: `The helper file doesn't match what we expect, so we couldn't confirm it's yours.`, action: "add_helper_file",
    fix: `Make sure the workflow file is exactly ${WORKFLOW}, it runs on workflow_dispatch, and the job has \`permissions: id-token: write\`.`,
  },
  model_auth_failed: {
    title: "Your Claude key didn't work", why: `The Claude key may have been deleted, changed or expired.`, action: "add_claude_key",
    fix: "Replace the secret, then retry. Claude subscription: run `claude setup-token` again and update CLAUDE_CODE_OAUTH_TOKEN (tokens last one year). API key: update ANTHROPIC_API_KEY.",
    copy: "CLAUDE_CODE_OAUTH_TOKEN",
  },
  model_error: {
    title: "Claude had a problem", why: `Claude is busy or a usage limit was reached.`, action: "retry",
    fix: "Anthropic returned an error, or a rate or usage limit was hit. On a Claude subscription, runs count against the limits of the person who made the token. Retry once the limit resets.",
  },
  database_error: {
    title: "We couldn't read your database", why: `Your database refused the connection. It may only accept connections from your own network.`, action: "send_to_developer",
    fix: "Check FIXLOOP_DATABASE_URL in the investigation-home repo: the host must be reachable from GitHub-hosted runners, SSL on, and the user must have SELECT on your tables.",
    copy: "FIXLOOP_DATABASE_URL",
  },
  timeout: { title: "The agent ran out of time", why: `The question needed more time than allowed.`, action: "retry", fix: "Retry with notes that point at the right area, or split the problem." },
  max_turns: { title: "The agent hit its step limit", why: `It needed more steps than allowed.`, action: "retry", fix: "Retry with notes that point at the right files or tables." },
  budget_exceeded: { title: "Budget limit reached", why: `It reached its spending limit.`, action: "retry", fix: "The job stopped at its spending limit. Retry with narrower notes." },
  invalid_output: { title: "The agent's answer was malformed", why: `The answer came back in the wrong shape.`, action: "retry", fix: "Retry. If it repeats, report it to us with the job id." },
  scope_violation: {
    title: "The change touched protected files", why: `The change touched protected files, so no pull request was opened.`, action: "retry",
    fix: "No PR was opened. The agent edited a protected path (workflows, secrets, infra or your protected_paths). Retry with notes that keep it to application code.",
  },
  git_error: { title: "Could not push the branch", why: `GitHub refused the new branch.`, action: "send_to_developer", fix: "Check the job has `permissions: contents: write` and the branch isn't protected by a rule that blocks bots." },
  pr_failed: {
    title: "We couldn't open the pull request", why: `GitHub doesn't let the helper open pull requests yet.`, action: "open_actions_settings",
    fix: "In the repo: Settings → Actions → General → enable “Allow GitHub Actions to create and approve pull requests”, and give the fix job `permissions: pull-requests: write`.",
  },
  internal: { title: "Unexpected error in the Action", why: `Something unexpected went wrong on the helper.`, action: "retry", fix: "Retry. If it repeats, send us the job id and the run log." },
  installation_removed: { title: "GitHub was disconnected", why: `${PRODUCT.name} was removed from your GitHub.`, action: "reconnect_github", fix: "Reconnect GitHub in Integrations." },
  cancelled_by_user: { title: "Cancelled", why: `Someone on your team stopped it.`, action: "retry", fix: "Someone cancelled this job." },
};

export function failureHelp(category: string | null | undefined): FailureHelp | null {
  if (!category) return null;
  const base = category.startsWith("needs_review:") ? category.slice("needs_review:".length) : category;
  return HELP[base] ?? { title: "Something went wrong", why: base.replace(/_/g, " "), action: "open_run", fix: "Open the job's run log on GitHub for details, then retry." };
}
