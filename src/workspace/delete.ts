import type { AppDeps } from "../deps.js";
import { decrypt } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { disconnectShop } from "../shops/service.js";

/**
 * Deletes a workspace and everything in it, on the owner's request (Plan §15 retention).
 * Outside services first (best effort, so a dead bot token can't block deletion):
 * the Telegram webhook is removed and the GitHub App is uninstalled. Then the rows:
 * conversations, messages, issues, tasks, results, drafts, audit events, invites, and the
 * accounts of users who belong to no other workspace. Nothing is kept afterwards.
 */
export async function deleteWorkspace(deps: Pick<AppDeps, "db" | "telegram" | "github" | "shopTransport">, workspaceId: string): Promise<{ usersDeleted: number }> {
  const { db, telegram, github } = deps;

  const bots = await db.telegramIntegration.findMany({ where: { workspaceId, status: { not: "removed" } } });
  for (const bot of bots) {
    if (!bot.botTokenEnc) continue;
    await telegram.deleteWebhook(decrypt(bot.botTokenEnc)).catch((err: Error) => logger.warn({ err: { message: err.message } }, "workspace delete: telegram deleteWebhook failed"));
  }
  const installs = await db.gitHubInstallation.findMany({ where: { workspaceId, status: { not: "removed" } } });
  for (const inst of installs) {
    await github.deleteInstallation(Number(inst.installationId)).catch((err: Error) => logger.warn({ err: { message: err.message } }, "workspace delete: github deleteInstallation failed"));
  }

  const shop = await db.shopConnection.findFirst({ where: { workspaceId, status: { not: "removed" } } });
  if (shop) await disconnectShop(deps, shop, { kind: "user", userId: "" }).catch((err: Error) => logger.warn({ err: { message: err.message } }, "workspace delete: shop disconnect failed"));

  const members = await db.membership.findMany({ where: { workspaceId }, select: { userId: true } });
  const userIds = members.map((m) => m.userId);
  const usersDeleted = await db.$transaction(async (tx) => {
    // Running jobs: their job tokens stop working once the rows are gone.
    await tx.workspace.delete({ where: { id: workspaceId } });
    const orphans = await tx.user.findMany({ where: { id: { in: userIds }, memberships: { none: {} } }, select: { id: true } });
    const { count } = await tx.user.deleteMany({ where: { id: { in: orphans.map((u) => u.id) } } });
    return count;
  });
  logger.info({ workspaceId, usersDeleted }, "workspace deleted on request");
  return { usersDeleted };
}
