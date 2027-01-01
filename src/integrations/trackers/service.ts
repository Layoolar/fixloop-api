import type { TrackerConnection, TrackerKind } from "@prisma/client";
import type { AppDeps } from "../../deps.js";
import { audit } from "../../lib/audit.js";
import { decrypt } from "../../lib/crypto.js";
import { conflict, HttpError, notFound } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { GitHubError } from "../github/client.js";
import { TRACKER_LABEL, TrackerError, type TrackerCreds, type TrackerSettings } from "./client.js";
import { PRODUCT } from "../../product.js";

type Deps = Pick<AppDeps, "db" | "github" | "trackers" | "config">;

const credsOf = (t: TrackerConnection): TrackerCreds => (t.credentialsEnc ? (JSON.parse(decrypt(t.credentialsEnc)) as TrackerCreds) : {});
const settingsOf = (t: TrackerConnection) => t.settings as TrackerSettings;

/** The ticket text: what the customer reported, what the investigation found, a link back. */
async function ticketText(deps: Deps, issueId: string) {
  const issue = await deps.db.issue.findUniqueOrThrow({
    where: { id: issueId },
    include: { conversation: { include: { client: true } }, duplicates: { select: { id: true } }, tasks: { where: { type: "investigate", state: "completed" }, orderBy: { finishedAt: "desc" }, take: 1 } },
  });
  const first = await deps.db.message.findFirst({ where: { issueId, direction: "inbound" }, orderBy: { sentAt: "asc" } });
  const result = (issue.tasks[0]?.result ?? {}) as { diagnosis?: unknown; facts?: unknown; suggested_next_step?: unknown };
  const facts = Array.isArray(result.facts) ? (result.facts as Array<{ statement?: unknown }>).map((f) => f.statement).filter((s): s is string => typeof s === "string") : [];
  const from = issue.conversation.client?.name ?? issue.conversation.title ?? issue.conversation.endUserName ?? "a customer";
  const title = (issue.summary ?? first?.text.split("\n")[0] ?? "Support issue").slice(0, 200);
  const parts = [
    `Reported by ${from}${issue.duplicates.length ? ` and ${issue.duplicates.length} more` : ""}.${issue.severity ? ` Severity: ${issue.severity}.` : ""}${issue.category ? ` Category: ${issue.category}.` : ""}`,
    first ? `They said:\n${first.text.slice(0, 1500)}` : "",
    typeof result.diagnosis === "string" && result.diagnosis ? `Findings:\n${result.diagnosis}` : "",
    facts.length ? `Facts:\n${facts.slice(0, 10).map((f) => `- ${f}`).join("\n")}` : "",
    typeof result.suggested_next_step === "string" && result.suggested_next_step ? `Suggested next step:\n${result.suggested_next_step}` : "",
    `Open in ${PRODUCT.name}: ${deps.config.PUBLIC_APP_URL}/issues/${issueId}`,
  ];
  return { issue, title, body: parts.filter(Boolean).join("\n\n") };
}

export async function createTrackerTicket(deps: Deps, workspaceId: string, issueId: string, kind: TrackerKind, userId: string) {
  const conn = await deps.db.trackerConnection.findFirst({ where: { workspaceId, kind, status: "active" } });
  if (!conn) throw notFound(`${TRACKER_LABEL[kind]} is not connected`);
  const exists = await deps.db.issue.findFirst({ where: { id: issueId, workspaceId } });
  if (!exists) throw notFound("Issue not found");
  if (exists.trackerUrl) throw conflict(`This issue already has a ticket: ${exists.trackerRef}`, "has_ticket");
  const { title, body } = await ticketText(deps, issueId);
  let out: { ref: string; url: string };
  try {
    if (kind === "github") {
      const repo = await deps.db.repository.findFirst({ where: { id: settingsOf(conn).repositoryId, workspaceId }, include: { installation: true } });
      if (!repo) throw new HttpError(409, "tracker_repo_missing", "The GitHub Issues repository is no longer connected. Pick it again.");
      const r = await deps.github.createIssue(Number(repo.installation.installationId), repo.fullName, { title, body });
      out = { ref: `${repo.fullName}#${r.number}`, url: r.url };
    } else {
      out = await deps.trackers.createTicket(kind, credsOf(conn), settingsOf(conn), { title, body });
    }
  } catch (err) {
    if (err instanceof TrackerError || err instanceof GitHubError) {
      const hint = kind === "github" && err instanceof GitHubError && err.message.includes("not accessible") ? " Add the Issues permission to the GitHub App." : "";
      throw new HttpError(502, "tracker_failed", `${TRACKER_LABEL[kind]}: ${err.message.slice(0, 200)}${hint}`);
    }
    throw err;
  }
  // Claimed once: two clicks don't make two tickets' links fight.
  const claimed = await deps.db.issue.updateMany({ where: { id: issueId, trackerUrl: null }, data: { trackerKind: kind, trackerRef: out.ref, trackerUrl: out.url } });
  if (!claimed.count) throw conflict("This issue already has a ticket", "has_ticket");
  await audit(deps.db, { workspaceId, actorType: "user", actorId: userId, action: "issue.ticket_created", targetType: "issue", targetId: issueId, metadata: { kind, ref: out.ref } });
  return out;
}

/** Adds a comment to the issue's ticket, if it has one. Never throws. */
export async function commentOnTicket(deps: Deps, issueId: string, text: string): Promise<boolean> {
  try {
    const issue = await deps.db.issue.findUnique({ where: { id: issueId } });
    if (!issue?.trackerKind || !issue.trackerRef) return false;
    const conn = await deps.db.trackerConnection.findFirst({ where: { workspaceId: issue.workspaceId, kind: issue.trackerKind, status: "active" } });
    if (!conn) return false;
    if (issue.trackerKind === "github") {
      const [fullName, num] = issue.trackerRef.split("#");
      const repo = await deps.db.repository.findFirst({ where: { workspaceId: issue.workspaceId, fullName }, include: { installation: true } });
      if (!repo || !num) return false;
      await deps.github.commentOnIssue(Number(repo.installation.installationId), repo.fullName, Number(num), text);
    } else {
      await deps.trackers.comment(issue.trackerKind, credsOf(conn), settingsOf(conn), issue.trackerRef, text);
    }
    return true;
  } catch (err) {
    logger.warn({ issueId, err: { message: (err as Error).message } }, "tracker comment failed");
    return false;
  }
}
