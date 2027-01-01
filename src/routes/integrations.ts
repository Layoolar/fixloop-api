import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { decrypt, encrypt, randomToken, sha256 } from "../lib/crypto.js";
import { badRequest, conflict, HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { looksLikeBotToken, TelegramError } from "../integrations/telegram/client.js";
import { groupLink, LINK_CODE_TTL_MS, newLinkCode, newStartCode, OWN_ALLOWED_UPDATES, OWN_WEBHOOK_VERSION, sharedBotInfo, startLink } from "../integrations/telegram/shared.js";
import { newUserCode, USER_CODE_TTL_MS } from "../integrations/telegram/team.js";
import { PRODUCT } from "../product.js";

const connectBody = z.object({ botToken: z.string().trim().min(1).max(200) }).strict();
const groupLinkBody = z
  .object({ clientId: z.string().min(1).max(64).nullable().optional(), audience: z.enum(["customer", "internal"]).optional() })
  .strict();

type TgRow = { id: string; kind: "own" | "shared"; botUsername: string; status: string; startCode: string | null; createdAt: Date };
const tgView = (t: TgRow) => ({
  id: t.id,
  kind: t.kind,
  botUsername: t.botUsername,
  status: t.status,
  createdAt: t.createdAt,
  // Shared bot: the link a company gives its customers for private chats.
  startLink: t.kind === "shared" && t.startCode ? startLink(t.botUsername, t.startCode) : null,
});

export function integrationRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, telegram, config } = deps;
  r.use(requireAuth(db));

  r.get("/", async (req, res) => {
    const a = auth(req);
    const tg = await db.telegramIntegration.findMany({
      where: { workspaceId: a.workspaceId, status: { not: "removed" } },
      select: { id: true, kind: true, botUsername: true, status: true, startCode: true, createdAt: true },
    });
    const shared = await sharedBotInfo(telegram, config).catch(() => null);
    const installations = await db.gitHubInstallation.findMany({
      where: { workspaceId: a.workspaceId, status: { not: "removed" } },
      select: { id: true, accountLogin: true, accountType: true, status: true, createdAt: true },
    });
    const me = await db.telegramUserLink.findUnique({ where: { workspaceId_userId: { workspaceId: a.workspaceId, userId: a.userId } } });
    res.json({
      telegram: tg.map(tgView),
      github: installations,
      sharedBot: shared ? { username: shared.username } : null,
      // Your own Telegram account, linked so you can approve from the team group.
      me: me ? { linked: true, username: me.username, displayName: me.displayName } : { linked: false },
    });
  });

  r.post("/telegram", async (req, res) => {
    const a = requireCan(req, "integrations");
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
    const shared = await sharedBotInfo(telegram, config).catch(() => null);
    if (shared && shared.id === bot.id) throw badRequest(`That's the ${PRODUCT.name} bot. Choose "Use the ${PRODUCT.name} bot" instead.`, "is_shared_bot");

    const secret = randomToken(32);
    const integration = await db.telegramIntegration.create({
      data: {
        workspaceId: a.workspaceId,
        botId: String(bot.id),
        botUsername: bot.username,
        botTokenEnc: encrypt(botToken),
        webhookSecretHash: sha256(secret),
        webhookVersion: OWN_WEBHOOK_VERSION,
      },
    });
    try {
      await telegram.setWebhook(botToken, {
        url: `${config.PUBLIC_API_URL}/api/webhooks/telegram/${integration.id}`,
        secretToken: secret,
        allowedUpdates: OWN_ALLOWED_UPDATES,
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
    res.status(201).json({ telegram: tgView(integration) });
  });

  // Use Fixloop's shared bot: nothing to create in BotFather.
  r.post("/telegram/shared", async (req, res) => {
    const a = requireCan(req, "integrations");
    const bot = await sharedBotInfo(telegram, config).catch(() => null);
    if (!bot) throw badRequest(`The ${PRODUCT.name} bot isn't available on this server. Connect your own bot instead.`, "shared_bot_unavailable");
    const existing = await db.telegramIntegration.findFirst({ where: { workspaceId: a.workspaceId, status: "active" } });
    if (existing) throw conflict("A Telegram bot is already connected. Disconnect it first.", "already_connected");
    const integration = await db.telegramIntegration.create({
      data: {
        workspaceId: a.workspaceId,
        kind: "shared",
        botId: String(bot.id),
        botUsername: bot.username,
        botTokenEnc: "",
        // Unused: the shared bot's webhook has its own secret. Random so it matches nothing.
        webhookSecretHash: sha256(randomToken()),
        startCode: newStartCode(),
      },
    });
    await audit(db, {
      workspaceId: a.workspaceId,
      actorType: "user",
      actorId: a.userId,
      action: "integration.telegram.connected",
      targetType: "telegram_integration",
      targetId: integration.id,
      metadata: { botUsername: bot.username, shared: true },
    });
    res.status(201).json({ telegram: tgView(integration) });
  });

  // A one-time link (or "/link <code>" message) that ties a group to this workspace, and optionally a client.
  r.post("/telegram/:id/group-links", async (req, res) => {
    const a = requireCan(req, "integrations");
    const body = groupLinkBody.parse(req.body ?? {});
    const integration = await db.telegramIntegration.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId, status: "active" } });
    if (!integration) throw notFound();
    if (body.clientId) {
      const client = await db.client.findFirst({ where: { id: body.clientId, workspaceId: a.workspaceId } });
      if (!client) throw notFound("Client not found");
    }
    const code = newLinkCode();
    const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS);
    await db.telegramLinkCode.create({
      data: {
        workspaceId: a.workspaceId,
        integrationId: integration.id,
        codeHash: sha256(code),
        clientId: body.clientId ?? null,
        audience: body.audience ?? "customer",
        createdByUserId: a.userId,
        expiresAt,
      },
    });
    res.status(201).json({ url: groupLink(integration.botUsername, code), command: `/link ${code}`, expiresAt });
  });

  // New private-chat link; the old one stops working. Chats already started keep working.
  // A one-time code that links your own Telegram account: open the link, or send "/me <code>" to the bot.
  r.post("/telegram/me-link", async (req, res) => {
    const a = auth(req);
    const integration = await db.telegramIntegration.findFirst({ where: { workspaceId: a.workspaceId, status: "active" } });
    if (!integration) throw conflict("Connect a Telegram bot first.", "no_telegram");
    const code = newUserCode();
    const expiresAt = new Date(Date.now() + USER_CODE_TTL_MS);
    await db.telegramUserCode.create({ data: { workspaceId: a.workspaceId, userId: a.userId, codeHash: sha256(code), expiresAt } });
    res.status(201).json({ link: startLink(integration.botUsername, code), command: `/me ${code}`, botUsername: integration.botUsername, expiresAt });
  });

  r.delete("/telegram/me-link", async (req, res) => {
    const a = auth(req);
    const out = await db.telegramUserLink.deleteMany({ where: { workspaceId: a.workspaceId, userId: a.userId } });
    if (out.count) await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "telegram.user_unlinked" });
    res.json({ ok: true });
  });

  r.post("/telegram/:id/start-link", async (req, res) => {
    const a = requireCan(req, "integrations");
    const integration = await db.telegramIntegration.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId, status: "active", kind: "shared" } });
    if (!integration) throw notFound();
    const updated = await db.telegramIntegration.update({ where: { id: integration.id }, data: { startCode: newStartCode() } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "integration.telegram.start_link_changed", targetType: "telegram_integration", targetId: integration.id });
    res.json({ telegram: tgView(updated) });
  });

  r.delete("/telegram/:id", async (req, res) => {
    const a = requireCan(req, "integrations");
    const integration = await db.telegramIntegration.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId, status: { not: "removed" } },
    });
    if (!integration) throw notFound();
    if (integration.kind === "own") {
      try {
        await telegram.deleteWebhook(decrypt(integration.botTokenEnc));
      } catch (err) {
        // Still disconnect on our side; the webhook secret no longer matches anything active.
        logger.warn({ err: { message: (err as Error).message } }, "telegram deleteWebhook failed");
      }
    }
    // The shared bot keeps running for other workspaces; this workspace's chats just stop routing here.
    await db.$transaction([
      db.telegramChatRoute.deleteMany({ where: { integrationId: integration.id } }),
      db.telegramLinkCode.deleteMany({ where: { integrationId: integration.id, usedAt: null } }),
      db.telegramIntegration.update({
        where: { id: integration.id },
        data: { status: "removed", botTokenEnc: "", startCode: null, webhookSecretHash: sha256(randomToken()) },
      }),
    ]);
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
