import type { GitHubInstallation } from "@prisma/client";
import { commentOnTicket } from "../integrations/trackers/service.js";
import type { Db } from "../db.js";
import { PRODUCT } from "../product.js";
import type { AppDeps } from "../deps.js";
import { alertFixLive } from "../integrations/telegram/team.js";
import { handleDeploymentStatus, handleRelease, onFixLive } from "./deploys.js";
import { handlePullRequest } from "./fix.js";
import { finishTask } from "./service.js";

interface WorkflowRunPayload {
  action?: string;
  workflow_run?: {
    id?: number;
    path?: string;
    display_title?: string;
    conclusion?: string | null;
    html_url?: string;
    repository?: { id?: number };
  };
}

// run-name in the workflow template is "Fixloop <mode> <task_id>".
const RUN_NAME = /^Fixloop (investigate|fix) ([a-z0-9]{10,40})$/;

/**
 * workflow_run.completed: if the run ended and the attempt never reported, the task fails with
 * run_failed_before_report (missing secret, bad key, crash before the Action could call back).
 * Only tasks on repos of this installation are touched.
 */
export async function handleWorkflowRun(db: Db, payload: WorkflowRunPayload, inst: GitHubInstallation): Promise<"ignored" | "failed" | "ok"> {
  const run = payload.workflow_run;
  if (payload.action !== "completed" || !run?.id || !run.path?.endsWith(`/${PRODUCT.workflowFile}`)) return "ignored";

  const runId = BigInt(run.id);
  let attempt = await db.taskAttempt.findFirst({
    where: { githubRunId: runId, task: { repository: { installationRef: inst.id } } },
    include: { task: true },
  });
  if (!attempt) {
    // Older dispatch API without a run id: map by run-name to the current attempt.
    const m = RUN_NAME.exec(run.display_title ?? "");
    if (!m) return "ignored";
    attempt = await db.taskAttempt.findFirst({
      where: {
        taskId: m[2],
        githubRunId: null,
        state: { in: ["dispatched", "running"] },
        task: { repository: { installationRef: inst.id, githubRepoId: run.repository?.id ? BigInt(run.repository.id) : undefined } },
      },
      orderBy: { number: "desc" },
      include: { task: true },
    });
    if (!attempt) return "ignored";
  }
  if (attempt.state === "finished" || attempt.state === "superseded" || attempt.state === "expired") return "ok";

  const conclusion = run.conclusion ?? "unknown";
  await db.taskAttempt.updateMany({
    where: { id: attempt.id, state: { in: ["dispatched", "running"] } },
    data: { state: "finished", finishedAt: new Date(), githubRunId: runId, githubRunUrl: run.html_url ?? attempt.githubRunUrl },
  });
  const summary =
    conclusion === "cancelled"
      ? "The workflow run was cancelled before it reported a result."
      : `The workflow run ended (${conclusion}) before reporting a result. Open the run logs on GitHub: a missing secret or invalid key is the usual cause.`;
  const ok = await finishTask(
    db,
    attempt.taskId,
    ["dispatched", "running"],
    { state: "failed", failureCategory: "run_failed_before_report", failureSummary: summary },
    { type: "system" },
  );
  return ok ? "failed" : "ok";
}

/**
 * Entry point for workflow_run, pull_request, deployment_status and release webhooks on a linked
 * installation. A fix whose PRs are all live gets "it's fixed" drafts, posted to the team group.
 */
export async function handleTaskGitHubEvent(deps: Pick<AppDeps, "db" | "github" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "trackers" | "config">, event: string, payload: Record<string, unknown>, inst: GitHubInstallation): Promise<void> {
  const { db } = deps;
  let live: string[] = [];
  if (event === "workflow_run") await handleWorkflowRun(db, payload as WorkflowRunPayload, inst);
  else if (event === "pull_request") live = (await handlePullRequest(db, payload, inst.id)).live;
  else if (event === "deployment_status") live = await handleDeploymentStatus(deps, payload, inst);
  else if (event === "release") live = await handleRelease(deps, payload, inst);
  for (const taskId of live) {
    const drafts = await onFixLive(db, taskId);
    if (drafts.length) await alertFixLive(deps, taskId, drafts);
    const task = await db.task.findUnique({ where: { id: taskId }, select: { issueId: true, prUrl: true } });
    if (task?.issueId) await commentOnTicket(deps, task.issueId, `The fix is live${task.prUrl ? ` (${task.prUrl})` : ""}. Fixloop is asking the reporters to confirm.`);
  }
}
