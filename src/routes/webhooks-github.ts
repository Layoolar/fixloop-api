import { Prisma } from "@prisma/client";
import { Router } from "express";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { unauthorized } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { markInstallationRemoved, syncRepositories, verifyGitHubSignature } from "../integrations/github/service.js";
import { handleTaskGitHubEvent } from "../tasks/github-events.js";

interface InstallationPayload {
  action?: string;
  installation?: { id?: number };
}

export function githubWebhookRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, github, config } = deps;

  r.post("/", async (req, res) => {
    if (!verifyGitHubSignature(config.GITHUB_WEBHOOK_SECRET, req.rawBody, req.get("x-hub-signature-256"))) {
      throw unauthorized("Bad signature");
    }
    const event = req.get("x-github-event") ?? "";
    const deliveryId = req.get("x-github-delivery") ?? "";
    if (!deliveryId) {
      res.status(400).json({ error: { code: "missing_delivery", message: "Missing delivery id" } });
      return;
    }
    try {
      await db.webhookDelivery.create({ data: { source: "github", deliveryId } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        res.json({ ok: true, duplicate: true });
        return;
      }
      throw err;
    }

    const payload = (req.body ?? {}) as InstallationPayload & Record<string, unknown>;
    const installationId = payload.installation?.id;
    // Only installations already linked to a workspace (via the verified callback) are acted on.
    const inst =
      typeof installationId === "number"
        ? await db.gitHubInstallation.findUnique({ where: { installationId: BigInt(installationId) } })
        : null;

    try {
      if (event === "installation" && inst) {
        switch (payload.action) {
          case "deleted":
            if (inst.status !== "removed") await markInstallationRemoved(db, inst.id, { type: "system" });
            break;
          case "suspend":
            await db.gitHubInstallation.update({ where: { id: inst.id }, data: { status: "suspended" } });
            await audit(db, { workspaceId: inst.workspaceId, actorType: "system", action: "integration.github.suspended", targetType: "github_installation", targetId: inst.id });
            break;
          case "unsuspend":
            await db.gitHubInstallation.update({ where: { id: inst.id }, data: { status: "active" } });
            await audit(db, { workspaceId: inst.workspaceId, actorType: "system", action: "integration.github.unsuspended", targetType: "github_installation", targetId: inst.id });
            break;
          default:
            break;
        }
      } else if (event === "installation_repositories" && inst && inst.status === "active") {
        await syncRepositories(db, github, inst.id);
      } else if (inst) {
        await handleTaskGitHubEvent(deps, event, payload, inst);
        await deps.onGitHubEvent?.(event, payload, inst);
      }
    } catch (err) {
      // The delivery is recorded; log and acknowledge so GitHub does not hammer us. Sync can be re-run manually.
      logger.error({ event, err: { message: (err as Error).message } }, "github webhook handling failed");
    }
    res.json({ ok: true });
  });

  return r;
}
