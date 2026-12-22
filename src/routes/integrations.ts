import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { decrypt, encrypt, randomToken, sha256 } from "../lib/crypto.js";
import { badRequest, conflict, HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { looksLikeBotToken, TelegramError } from "../integrations/telegram/client.js";

const connectBody = z.object({ botToken: z.string().trim().min(1).max(200) }).strict();

export function integrationRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, telegram, config } = deps;
  r.use(requireAuth(db));

  r.get("/", async (req, res) => {
    const a = auth(req);
    const tg = await db.telegramIntegration.findMany({
      where: { workspaceId: a.workspaceId, status: { not: "removed" } },
      select: { id: true, botUsername: true, status: true, createdAt: true },
    });
    const installations = await db.gitHubInstallation.findMany({
      where: { workspaceId: a.workspaceId, status: { not: "removed" } },
      select: { id: true, accountLogin: true, accountType: true, status: true, createdAt: true },
    });
    res.json({ telegram: tg, github: installations });
  });

  r.post("/telegram", async (req, res) => {
    const a = auth(req);
    const { botToken } = connectBody.parse(req.body);
    if (!looksLikeBotToken(botToken)) throw badRequest("That does not look like a Telegram bot token", "invalid_bot_token");

    const existing = await db.telegramIntegration.findFirst({
      where: { workspaceId: a.workspaceId, status: "active" },
    });
    if (existing) throw conflict("A Telegram bot is already connected. Disconnect it first.", "already_connected");

    let bot;
    try {
      bot = await telegram.getMe(botToken);
    } catch (err) {
      if (err instanceof TelegramError) throw badRequest("Telegram rejected this token", "telegram_rejected");
      throw err;
    }

    const secret = randomToken(32);
    const integration = await db.telegramIntegration.create({
      data: {
        workspaceId: a.workspaceId,
        botId: String(bot.id),
        botUsername: bot.username,
        botTokenEnc: encrypt(botToken),
        webhookSecretHash: sha256(secret),
      },
    });
    try {
      await telegram.setWebhook(botToken, {
        url: `${config.PUBLIC_API_URL}/api/webhooks/telegram/${integration.id}`,
        secretToken: secret,
        allowedUpdates: ["message"],
      });
    } catch (err) {
      await db.telegramIntegration.delete({ where: { id: integration.id } });
      logger.warn({ err: { message: (err as Error).message } }, "telegram setWebhook failed");
      throw new HttpError(502, "telegram_webhook_failed", "Could not register the Telegram webhook. Check that PUBLIC_API_URL is reachable over HTTPS.");
    }
    await audit(db, {
      workspaceId: a.workspaceId,
      actorType: "user",
      actorId: a.userId,
      action: "integration.telegram.connected",
      targetType: "telegram_integration",
      targetId: integration.id,
      metadata: { botUsername: bot.username },
    });
    res.status(201).json({ telegram: { id: integration.id, botUsername: bot.username, status: integration.status } });
  });

  r.delete("/telegram/:id", async (req, res) => {
    const a = auth(req);
    const integration = await db.telegramIntegration.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId, status: { not: "removed" } },
    });
    if (!integration) throw notFound();
    try {
      await telegram.deleteWebhook(decrypt(integration.botTokenEnc));
    } catch (err) {
      // Still disconnect on our side; the webhook secret no longer matches anything active.
      logger.warn({ err: { message: (err as Error).message } }, "telegram deleteWebhook failed");
    }
    await db.telegramIntegration.update({
      where: { id: integration.id },
      data: { status: "removed", botTokenEnc: "", webhookSecretHash: sha256(randomToken()) },
    });
    await audit(db, {
      workspaceId: a.workspaceId,
      actorType: "user",
      actorId: a.userId,
      action: "integration.telegram.disconnected",
      targetType: "telegram_integration",
      targetId: integration.id,
    });
    res.json({ ok: true });
  });

  return r;
}
