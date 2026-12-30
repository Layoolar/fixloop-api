import { Router } from "express";
import type { AppDeps } from "../deps.js";
import { decrypt } from "../lib/crypto.js";
import { notFound, unauthorized } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { verifySlackSignature } from "../integrations/slack/client.js";
import { eventEnvelope, handleSlackInteraction, ingestSlackEvent } from "../integrations/slack/service.js";
import { ingestTicketSafe, webhookAuthentic, webhookTicketId } from "../integrations/helpdesk/service.js";
import { afterIngest } from "../integrations/telegram/team.js";
import { verifyWhatsAppSignature } from "../integrations/whatsapp/client.js";
import { handleWhatsAppWebhook } from "../integrations/whatsapp/service.js";
import { safeEqual } from "../lib/crypto.js";
import { whatsappEnabled } from "../config.js";

/** Slack events and button presses, helpdesk ticket webhooks, and WhatsApp messages. */
export function channelWebhookRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;

  // One URL for every customer's Slack app (it's in the manifest). The team id finds the app;
  // the app's own signing secret proves the request.
  r.post("/slack", async (req, res) => {
    const isInteraction = typeof req.body?.payload === "string";
    let body: Record<string, unknown>;
    try {
      body = isInteraction ? (JSON.parse(req.body.payload as string) as Record<string, unknown>) : (req.body as Record<string, unknown>);
    } catch {
      res.status(400).json({ ok: false });
      return;
    }
    // Slack checks the URL once when the app is created, before Fixloop knows the app. Echoing the
    // challenge changes nothing and reveals nothing.
    if (!isInteraction && body.type === "url_verification" && typeof body.challenge === "string") {
      res.json({ challenge: body.challenge.slice(0, 200) });
      return;
    }
    const teamId = isInteraction ? (body.team as { id?: string } | undefined)?.id : (body.team_id as string | undefined);
    if (!teamId) throw notFound();
    const candidates = await db.slackIntegration.findMany({ where: { teamId: String(teamId).slice(0, 40), status: "active" } });
    const integration = candidates.find((c) => verifySlackSignature(decrypt(c.signingSecretEnc), req.rawBody, req.get("x-slack-request-timestamp"), req.get("x-slack-signature")));
    if (!integration) throw unauthorized("Bad signature");

    if (isInteraction) {
      res.json(await handleSlackInteraction(deps, integration, body));
      return;
    }
    const parsed = eventEnvelope.safeParse(body);
    if (!parsed.success || parsed.data.type !== "event_callback") {
      res.json({ ok: true, ignored: true });
      return;
    }
    const result = await ingestSlackEvent(deps, integration, parsed.data);
    if (result.status === "stored") logger.info({ issueId: result.issueId, created: result.issueCreated }, "slack message stored");
    await afterIngest(deps, result);
    res.json({ ok: true, status: result.status });
  });

  r.post("/helpdesk/:id", async (req, res) => {
    const conn = await db.helpdeskConnection.findFirst({ where: { id: String(req.params.id), status: "active" } });
    if (!conn) throw notFound();
    if (!webhookAuthentic(conn, req)) throw unauthorized("Bad secret");
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (conn.kind === "intercom" && body.topic === "ping") {
      res.json({ ok: true, status: "pong" });
      return;
    }
    const ticketId = webhookTicketId(conn.kind, body);
    if (!ticketId) {
      res.json({ ok: true, ignored: "no_ticket" });
      return;
    }
    const results = await ingestTicketSafe(deps, conn, ticketId);
    for (const result of results) await afterIngest(deps, result);
    res.json({ ok: true, stored: results.filter((x) => x.status === "stored").length });
  });

  // Fixloop's own WhatsApp number. Meta checks the URL once with the verify token (GET), then
  // signs every delivery with the app secret (POST).
  r.get("/whatsapp", (req, res) => {
    const { config } = deps;
    const token = typeof req.query["hub.verify_token"] === "string" ? req.query["hub.verify_token"] : "";
    const challenge = typeof req.query["hub.challenge"] === "string" ? req.query["hub.challenge"] : "";
    if (!whatsappEnabled(config) || req.query["hub.mode"] !== "subscribe" || !token || !safeEqual(token, config.WHATSAPP_VERIFY_TOKEN)) {
      res.status(403).json({ ok: false });
      return;
    }
    res.type("text/plain").send(challenge.slice(0, 200));
  });

  r.post("/whatsapp", async (req, res) => {
    const { config } = deps;
    if (!whatsappEnabled(config)) throw notFound();
    if (!verifyWhatsAppSignature(config.WHATSAPP_APP_SECRET, req.rawBody, req.get("x-hub-signature-256"))) throw unauthorized("Bad signature");
    const results = await handleWhatsAppWebhook(deps, req.body);
    // Always 200 once verified: Meta retries anything else, and duplicates are dropped anyway.
    res.json({ ok: true, stored: results.filter((x) => x.status === "stored").length });
  });

  return r;
}
