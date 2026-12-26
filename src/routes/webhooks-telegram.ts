import { Router } from "express";
import type { AppDeps } from "../deps.js";
import { safeEqual, sha256 } from "../lib/crypto.js";
import { notFound, unauthorized } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { ingestTelegramUpdate, updateSchema } from "../integrations/telegram/ingest.js";

export function telegramWebhookRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;

  r.post("/:integrationId", async (req, res) => {
    const integration = await db.telegramIntegration.findFirst({
      where: { id: String(req.params.integrationId), status: "active" },
      select: { id: true, workspaceId: true, webhookSecretHash: true, botUsername: true },
    });
    if (!integration) throw notFound();

    const header = req.get("x-telegram-bot-api-secret-token") ?? "";
    if (!header || !safeEqual(sha256(header), integration.webhookSecretHash)) throw unauthorized("Bad secret");

    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      // Acknowledge so Telegram does not retry forever; nothing is stored.
      res.json({ ok: true, ignored: "unrecognized_update" });
      return;
    }
    const result = await ingestTelegramUpdate(db, integration, parsed.data);
    if (result.status === "stored") {
      logger.info({ issueId: result.issueId, created: result.issueCreated }, "telegram message stored");
      if (result.issueId && result.needsTriage) deps.onInboundMessage?.(result.issueId);
    }
    res.json({ ok: true, status: result.status });
  });

  return r;
}
