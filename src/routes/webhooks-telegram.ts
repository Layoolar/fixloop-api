import { Router } from "express";
import type { AppDeps } from "../deps.js";
import { safeEqual, sha256 } from "../lib/crypto.js";
import { notFound, unauthorized } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { ingestTelegramUpdate, updateSchema } from "../integrations/telegram/ingest.js";
import { handleOwnBotLink, handleSharedUpdate, sharedWebhookSecret } from "../integrations/telegram/shared.js";
import { afterIngest, handleCallback, handleTeamReply } from "../integrations/telegram/team.js";

export function telegramWebhookRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;

  // Fixloop's shared bot: one webhook for every workspace that uses it.
  r.post("/shared", async (req, res) => {
    if (!deps.config.TELEGRAM_SHARED_BOT_TOKEN) throw notFound();
    const header = req.get("x-telegram-bot-api-secret-token") ?? "";
    if (!header || !safeEqual(sha256(header), sha256(sharedWebhookSecret(deps.config)))) throw unauthorized("Bad secret");
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.json({ ok: true, ignored: "unrecognized_update" });
      return;
    }
    const result = await handleSharedUpdate(deps, parsed.data);
    if (result.status === "stored") logger.info({ issueId: result.issueId, created: result.issueCreated }, "telegram message stored (shared bot)");
    res.json({ ok: true, status: result.status });
  });

  r.post("/:integrationId", async (req, res) => {
    const integration = await db.telegramIntegration.findFirst({
      where: { id: String(req.params.integrationId), status: "active", kind: "own" },
      select: { id: true, workspaceId: true, webhookSecretHash: true, botUsername: true, kind: true, botTokenEnc: true },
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
    if (parsed.data.callback_query) {
      await handleCallback(deps, integration, parsed.data.callback_query);
      res.json({ ok: true, status: "callback" });
      return;
    }
    if (await handleOwnBotLink(deps, integration, parsed.data)) {
      res.json({ ok: true, status: "linked" });
      return;
    }
    if (parsed.data.message && (await handleTeamReply(deps, integration, parsed.data.message))) {
      res.json({ ok: true, status: "edited" });
      return;
    }
    const result = await ingestTelegramUpdate(db, integration, parsed.data);
    if (result.status === "stored") logger.info({ issueId: result.issueId, created: result.issueCreated }, "telegram message stored");
    await afterIngest(deps, result);
    res.json({ ok: true, status: result.status });
  });

  return r;
}
