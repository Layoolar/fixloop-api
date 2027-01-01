import type { Db } from "../../db.js";
import { audit } from "../../lib/audit.js";
import { hmacSha256Hex, safeEqual } from "../../lib/crypto.js";
import type { GitHubApi } from "./client.js";
import { autoPickHome } from "../../setup/auto.js";

export const ACTIVE_TASK_STATES = ["created", "dispatched", "running"] as const;

/** Verifies GitHub's X-Hub-Signature-256 header against the exact request bytes. */
export function verifyGitHubSignature(secret: string, rawBody: Buffer | undefined, header: string | undefined): boolean {
  if (!rawBody || !header || !header.startsWith("sha256=")) return false;
  return safeEqual(header, `sha256=${hmacSha256Hex(secret, rawBody)}`);
}

/** Upserts the installation's repos; repos no longer accessible are disabled (kept for history). */
export async function syncRepositories(db: Db, github: GitHubApi, installationRowId: string): Promise<number> {
  const inst = await db.gitHubInstallation.findUniqueOrThrow({ where: { id: installationRowId } });
  const repos = await github.listInstallationRepos(Number(inst.installationId));
  const seen = new Set<bigint>();
  for (const r of repos) {
    const githubRepoId = BigInt(r.id);
    seen.add(githubRepoId);
    const ghDescription = r.description?.trim().slice(0, 300) || null;
    // GitHub's own description fills in until the connection test or a person writes a better one.
    const current = await db.repository.findUnique({ where: { installationRef_githubRepoId: { installationRef: inst.id, githubRepoId } }, select: { descriptionSource: true, description: true } });
    const takeGitHub = ghDescription && (!current || (!current.description && current.descriptionSource !== "user") || current.descriptionSource === "github");
    await db.repository.upsert({
      where: { installationRef_githubRepoId: { installationRef: inst.id, githubRepoId } },
      create: {
        workspaceId: inst.workspaceId,
        installationRef: inst.id,
        githubRepoId,
        fullName: r.fullName,
        defaultBranch: r.defaultBranch,
        private: r.private,
        language: r.language ?? null,
        ...(takeGitHub ? { description: ghDescription, descriptionSource: "github" } : {}),
      },
      update: {
        fullName: r.fullName,
        defaultBranch: r.defaultBranch,
        private: r.private,
        enabled: true,
        language: r.language ?? null,
        ...(takeGitHub ? { description: ghDescription, descriptionSource: "github" } : {}),
      },
    });
  }
  const existing = await db.repository.findMany({ where: { installationRef: inst.id }, select: { id: true, githubRepoId: true } });
  const gone = existing.filter((r) => !seen.has(r.githubRepoId)).map((r) => r.id);
  if (gone.length) {
    await db.repository.updateMany({ where: { id: { in: gone } }, data: { enabled: false, isInvestigationHome: false } });
  }
  await autoPickHome(db, inst.workspaceId);
  return repos.length;
}

/** Marks an installation removed, disables its repos and cancels active tasks on them. */
export async function markInstallationRemoved(
  db: Db,
  installationRowId: string,
  actor: { type: "user" | "system"; id?: string },
): Promise<void> {
  const inst = await db.gitHubInstallation.findUniqueOrThrow({ where: { id: installationRowId } });
  await db.$transaction(async (tx) => {
    await tx.gitHubInstallation.update({ where: { id: inst.id }, data: { status: "removed" } });
    const repos = await tx.repository.findMany({ where: { installationRef: inst.id }, select: { id: true } });
    const repoIds = repos.map((r) => r.id);
    await tx.repository.updateMany({ where: { id: { in: repoIds } }, data: { enabled: false, isInvestigationHome: false } });
    await tx.task.updateMany({
      where: { repositoryId: { in: repoIds }, state: { in: [...ACTIVE_TASK_STATES] } },
      data: { state: "cancelled", finishedAt: new Date(), failureCategory: "installation_removed" },
    });
    await tx.taskAttempt.updateMany({
      where: { task: { repositoryId: { in: repoIds } }, state: { in: ["dispatched", "running"] } },
      data: { state: "superseded", jobTokenHash: null, finishedAt: new Date() },
    });
    await audit(tx, {
      workspaceId: inst.workspaceId,
      actorType: actor.type,
      actorId: actor.id,
      action: "integration.github.removed",
      targetType: "github_installation",
      targetId: inst.id,
      metadata: { account: inst.accountLogin },
    });
  });
}
