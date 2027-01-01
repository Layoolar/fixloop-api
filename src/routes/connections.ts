import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { can, requireCan } from "../auth/roles.js";
import { audit } from "../lib/audit.js";
import { encrypt, randomToken, sha256, signState, verifyState } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { slackToken } from "../channels/send.js";
import { SlackError } from "../integrations/slack/client.js";
import { SLACK_SCOPES, slackInstallUrl, slackManifest, slackRedirectUri } from "../integrations/slack/service.js";
import { HELPDESK_LABEL, HelpdeskError } from "../integrations/helpdesk/client.js";
import { credsFor, helpdeskSetup } from "../integrations/helpdesk/service.js";
import { TRACKER_LABEL, TrackerError } from "../integrations/trackers/client.js";
import { enableWhatsApp, sharedNumber, supportLink } from "../integrations/whatsapp/service.js";
import { slackOneClickEnabled, whatsappEnabled } from "../config.js";

// Step 8 channels and tools (Brainstorm §8): Slack, helpdesks, issue trackers, and WhatsApp on
// Fixloop's own number (Roadmap §1). Secrets are stored encrypted and never returned.

const slackBody = z.object({ botToken: z.string().trim().min(10).max(300), signingSecret: z.string().trim().min(10).max(200) }).strict();
const channelBody = z.object({ audience: z.enum(["customer", "internal"]), clientId: z.string().max(64).nullable().optional() }).strict();
const helpdeskBody = z
  .object({
    kind: z.enum(["zendesk", "intercom", "freshdesk", "hubspot"]),
    domain: z.string().trim().max(200).optional(),
    email: z.string().trim().email().max(254).optional(),
    apiToken: z.string().trim().min(8).max(500).optional(),
    apiKey: z.string().trim().min(8).max(500).optional(),
    clientSecret: z.string().trim().min(8).max(500).optional(),
    autoNote: z.boolean().optional(),
  })
  .strict();
const trackerBody = z
  .object({
    kind: z.enum(["linear", "jira", "github"]),
    apiKey: z.string().trim().min(8).max(500).optional(),
    email: z.string().trim().email().max(254).optional(),
    teamId: z.string().trim().min(1).max(100).optional(),
    site: z.string().trim().max(200).optional(),
    projectKey: z.string().trim().min(1).max(20).optional(),
    issueType: z.string().trim().min(1).max(60).optional(),
    repositoryId: z.string().min(1).max(64).optional(),
  })
  .strict();

export function connectionRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, config } = deps;

  // "Add to Slack" comes back here in the browser. The signed state (workspace + user, 10 minutes)
  // says who started it; the person must still be a member allowed to manage integrations.
  r.get("/slack/callback", async (req, res) => {
    const back = (params: Record<string, string>) => res.redirect(`${config.PUBLIC_APP_URL}/setup?${new URLSearchParams(params).toString()}`);
    const q = z.object({ code: z.string().min(1).max(500).optional(), state: z.string().min(1).max(1000).optional(), error: z.string().max(100).optional() }).safeParse(req.query);
    if (!q.success || !q.data.state) return back({ slack: "error", reason: "bad_request" });
    if (q.data.error) return back({ slack: "error", reason: q.data.error === "access_denied" ? "cancelled" : "slack_error" });
    const state = verifyState<{ w: string; u: string; k: string }>(q.data.state);
    if (!state || state.k !== "slack" || !q.data.code || !slackOneClickEnabled(config)) return back({ slack: "error", reason: "state_invalid" });
    const member = await db.membership.findFirst({ where: { workspaceId: state.w, userId: state.u } });
    if (!member || !can(member.role, "integrations")) return back({ slack: "error", reason: "not_allowed" });
    try {
      const got = await deps.slack.oauthAccess({ clientId: config.SLACK_CLIENT_ID, clientSecret: config.SLACK_CLIENT_SECRET, code: q.data.code, redirectUri: slackRedirectUri(config) });
      const data = { teamName: got.teamName, botUserId: got.botUserId, botTokenEnc: encrypt(got.botToken), signingSecretEnc: "", shared: true, status: "active" as const };
      const row = await db.slackIntegration.upsert({
        where: { workspaceId_teamId: { workspaceId: state.w, teamId: got.teamId } },
        create: { workspaceId: state.w, teamId: got.teamId, ...data },
        update: data,
      });
      await audit(db, { workspaceId: state.w, actorType: "user", actorId: state.u, action: "slack.connected", targetType: "slack", targetId: row.id, metadata: { team: got.teamName, oneClick: true } });
      return back({ slack: "connected" });
    } catch (err) {
      logger.warn({ err: { message: (err as Error).message } }, "slack oauth failed");
      return back({ slack: "error", reason: "slack_error" });
    }
  });

  r.use(requireAuth(db));

  // The "Add to Slack" link (Chattaloop's own Slack app), when this server has one.
  r.post("/slack/install", async (req, res) => {
    const a = requireCan(req, "integrations");
    if (!slackOneClickEnabled(config)) throw new HttpError(409, "slack_one_click_unavailable", "One-click Slack isn't set up on this server. Connect your own Slack app instead.");
    res.json({ url: slackInstallUrl(config, signState({ w: a.workspaceId, u: a.userId, k: "slack" }, 600)) });
  });

  r.get("/", async (req, res) => {
    const a = auth(req);
    const [slack, helpdesks, trackers, whatsapp] = await Promise.all([
      db.slackIntegration.findMany({ where: { workspaceId: a.workspaceId, status: { not: "removed" } }, orderBy: { createdAt: "asc" } }),
      db.helpdeskConnection.findMany({ where: { workspaceId: a.workspaceId, status: { not: "removed" } }, orderBy: { createdAt: "asc" } }),
      db.trackerConnection.findMany({ where: { workspaceId: a.workspaceId, status: { not: "removed" } }, orderBy: { createdAt: "asc" } }),
      whatsappView(a.workspaceId),
    ]);
    res.json({
      slack: slack.map((s) => ({ id: s.id, teamId: s.teamId, teamName: s.teamName, status: s.status, shared: s.shared, createdAt: s.createdAt })),
      slackManifest: slackManifest(config),
      slackOneClick: slackOneClickEnabled(config),
      slackScopes: SLACK_SCOPES,
      helpdesks: helpdesks.map((h) => ({
        id: h.id,
        kind: h.kind,
        label: HELPDESK_LABEL[h.kind],
        domain: h.domain,
        autoNote: h.autoNote,
        status: h.status,
        webhookUrl: `${config.PUBLIC_API_URL}/api/webhooks/helpdesk/${h.id}`,
        setup: helpdeskSetup(h.kind, `${config.PUBLIC_API_URL}/api/webhooks/helpdesk/${h.id}`),
        createdAt: h.createdAt,
      })),
      trackers: trackers.map((t) => ({ id: t.id, kind: t.kind, label: TRACKER_LABEL[t.kind], settings: t.settings, status: t.status, createdAt: t.createdAt })),
      whatsapp,
    });
  });

  // ---- WhatsApp (Fixloop's own number) ----

  async function whatsappView(workspaceId: string) {
    const available = whatsappEnabled(config);
    const row = await db.whatsAppIntegration.findFirst({ where: { workspaceId, status: "active" }, include: { workspace: { select: { name: true } } } });
    const number = available ? await sharedNumber(deps.whatsapp, config) : null;
    return {
      available,
      number,
      connected: row
        ? { id: row.id, listenOnly: row.listenOnly, startCode: row.startCode, link: number ? supportLink(number, row.startCode, row.workspace.name) : null, createdAt: row.createdAt }
        : null,
    };
  }

  r.post("/whatsapp", async (req, res) => {
    const a = requireCan(req, "integrations");
    if (!whatsappEnabled(config)) throw new HttpError(409, "whatsapp_unavailable", "WhatsApp isn't set up on this server");
    await enableWhatsApp(db, a.workspaceId, a.userId);
    res.status(201).json({ whatsapp: await whatsappView(a.workspaceId) });
  });

  r.patch("/whatsapp", async (req, res) => {
    const a = requireCan(req, "integrations");
    const { listenOnly } = z.object({ listenOnly: z.boolean() }).strict().parse(req.body);
    const row = await db.whatsAppIntegration.findFirst({ where: { workspaceId: a.workspaceId, status: "active" } });
    if (!row) throw notFound("WhatsApp is not turned on");
    await db.whatsAppIntegration.update({ where: { id: row.id }, data: { listenOnly } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "whatsapp.updated", targetType: "whatsapp", targetId: row.id, metadata: { listenOnly } });
    res.json({ whatsapp: await whatsappView(a.workspaceId) });
  });

  r.delete("/whatsapp", async (req, res) => {
    const a = requireCan(req, "integrations");
    const row = await db.whatsAppIntegration.findFirst({ where: { workspaceId: a.workspaceId, status: "active" } });
    if (!row) throw notFound("WhatsApp is not turned on");
    // People who used the link stop reaching this workspace; past conversations stay.
    await db.$transaction([
      db.whatsAppRoute.deleteMany({ where: { integrationId: row.id } }),
      db.whatsAppIntegration.update({ where: { id: row.id }, data: { status: "removed" } }),
    ]);
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "whatsapp.disconnected", targetType: "whatsapp", targetId: row.id });
    res.status(204).end();
  });

  // ---- Slack ----

  r.post("/slack", async (req, res) => {
    const a = requireCan(req, "integrations");
    const body = slackBody.parse(req.body);
    if (!body.botToken.startsWith("xoxb-")) throw badRequest("Use the Bot User OAuth Token (it starts with xoxb-)", "invalid_slack_token");
    let info;
    try {
      info = await deps.slack.authTest(body.botToken);
    } catch (err) {
      if (err instanceof SlackError) throw new HttpError(400, "slack_rejected", err.message);
      throw err;
    }
    const data = { teamName: info.teamName, botUserId: info.botUserId, botTokenEnc: encrypt(body.botToken), signingSecretEnc: encrypt(body.signingSecret), shared: false, status: "active" as const };
    const row = await db.slackIntegration.upsert({
      where: { workspaceId_teamId: { workspaceId: a.workspaceId, teamId: info.teamId } },
      create: { workspaceId: a.workspaceId, teamId: info.teamId, ...data },
      update: data,
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "slack.connected", targetType: "slack", targetId: row.id, metadata: { team: info.teamName } });
    res.status(201).json({ slack: { id: row.id, teamId: row.teamId, teamName: row.teamName, status: row.status } });
  });

  async function slackRow(workspaceId: string, id: string) {
    const row = await db.slackIntegration.findFirst({ where: { id, workspaceId, status: "active" } });
    if (!row) throw notFound("Slack is not connected");
    return row;
  }

  /** Channels the app is in, with how each is set up in Fixloop. */
  r.get("/slack/:id/channels", async (req, res) => {
    const a = auth(req);
    const row = await slackRow(a.workspaceId, String(req.params.id));
    let channels;
    try {
      channels = await deps.slack.listChannels(slackToken(row));
    } catch (err) {
      if (err instanceof SlackError) throw new HttpError(502, "slack_failed", err.message);
      throw err;
    }
    const known = await db.conversation.findMany({ where: { slackIntegrationId: row.id, externalChatId: { in: channels.map((c) => c.id) } }, include: { client: true } });
    const byId = new Map(known.map((c) => [c.externalChatId, c]));
    res.json({
      channels: channels.map((c) => {
        const k = byId.get(c.id);
        return { ...c, conversationId: k?.id ?? null, audience: k?.audience ?? null, client: k?.client ? { id: k.client.id, name: k.client.name } : null };
      }),
    });
  });

  /** Mark a channel as a client's channel, a customer channel or the team channel. */
  r.put("/slack/:id/channels/:channelId", async (req, res) => {
    const a = requireCan(req, "integrations");
    const row = await slackRow(a.workspaceId, String(req.params.id));
    const body = channelBody.parse(req.body);
    const channelId = String(req.params.channelId);
    if (!/^[CG][A-Z0-9]{4,30}$/.test(channelId)) throw badRequest("Not a Slack channel id");
    if (body.clientId) {
      const client = await db.client.findFirst({ where: { id: body.clientId, workspaceId: a.workspaceId } });
      if (!client) throw notFound("Client not found");
    }
    const name = (await deps.slack.listChannels(slackToken(row)).catch(() => [])).find((c) => c.id === channelId)?.name ?? null;
    const data = { audience: body.audience, clientId: body.audience === "internal" ? null : (body.clientId ?? null), chatType: "group" as const, ...(name ? { title: `#${name}` } : {}) };
    const conversation = await db.conversation.upsert({
      where: { slackIntegrationId_externalChatId: { slackIntegrationId: row.id, externalChatId: channelId } },
      create: { workspaceId: a.workspaceId, source: "slack", slackIntegrationId: row.id, externalChatId: channelId, ...data },
      update: data,
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "slack.channel_linked", targetType: "conversation", targetId: conversation.id, metadata: { audience: body.audience, clientId: data.clientId } });
    res.json({ conversation: { id: conversation.id, audience: conversation.audience, clientId: conversation.clientId, title: conversation.title } });
  });

  r.delete("/slack/:id", async (req, res) => {
    const a = requireCan(req, "integrations");
    const row = await slackRow(a.workspaceId, String(req.params.id));
    await db.slackIntegration.update({ where: { id: row.id }, data: { status: "removed", botTokenEnc: "", signingSecretEnc: "" } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "slack.disconnected", targetType: "slack", targetId: row.id });
    res.json({ ok: true });
  });

  // ---- Helpdesks ----

  r.post("/helpdesks", async (req, res) => {
    const a = requireCan(req, "integrations");
    const body = helpdeskBody.parse(req.body);
    const { creds, domain, missing } = credsFor(body.kind, body);
    if (missing) throw badRequest(`${HELPDESK_LABEL[body.kind]} needs: ${missing}`, "missing_credentials");
    let who;
    try {
      who = await deps.helpdesk.verify({ kind: body.kind, domain, creds });
    } catch (err) {
      if (err instanceof HelpdeskError) throw new HttpError(400, "helpdesk_rejected", err.message);
      throw err;
    }
    if (who.adminId) creds.adminId = who.adminId;
    const secret = `flhd_${randomToken(24)}`;
    const data = { domain, credentialsEnc: encrypt(JSON.stringify(creds)), webhookSecretHash: sha256(secret), autoNote: body.autoNote ?? true, status: "active" as const };
    const row = await db.helpdeskConnection.upsert({
      where: { workspaceId_kind: { workspaceId: a.workspaceId, kind: body.kind } },
      create: { workspaceId: a.workspaceId, kind: body.kind, ...data },
      update: data,
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "helpdesk.connected", targetType: "helpdesk", targetId: row.id, metadata: { kind: body.kind } });
    const url = `${config.PUBLIC_API_URL}/api/webhooks/helpdesk/${row.id}`;
    // The webhook secret is shown once; only its hash is kept.
    res.status(201).json({ helpdesk: { id: row.id, kind: row.kind, label: HELPDESK_LABEL[row.kind], autoNote: row.autoNote }, connectedAs: who.name, webhookUrl: url, webhookSecret: body.kind === "intercom" ? null : secret, setup: helpdeskSetup(row.kind, url) });
  });

  r.patch("/helpdesks/:id", async (req, res) => {
    const a = requireCan(req, "integrations");
    const { autoNote } = z.object({ autoNote: z.boolean() }).strict().parse(req.body);
    const { count } = await db.helpdeskConnection.updateMany({ where: { id: String(req.params.id), workspaceId: a.workspaceId, status: "active" }, data: { autoNote } });
    if (!count) throw notFound("Helpdesk not connected");
    res.json({ ok: true, autoNote });
  });

  r.delete("/helpdesks/:id", async (req, res) => {
    const a = requireCan(req, "integrations");
    const { count } = await db.helpdeskConnection.updateMany({
      where: { id: String(req.params.id), workspaceId: a.workspaceId, status: "active" },
      data: { status: "removed", credentialsEnc: "", webhookSecretHash: sha256(randomToken()) },
    });
    if (!count) throw notFound("Helpdesk not connected");
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "helpdesk.disconnected", targetType: "helpdesk", targetId: String(req.params.id) });
    res.json({ ok: true });
  });

  // ---- Issue trackers ----

  r.post("/trackers", async (req, res) => {
    const a = requireCan(req, "integrations");
    const body = trackerBody.parse(req.body);
    let settings: Prisma.InputJsonObject;
    let credentialsEnc: string | null = null;
    let target: string;
    if (body.kind === "github") {
      const repo = await db.repository.findFirst({ where: { id: body.repositoryId, workspaceId: a.workspaceId } });
      if (!repo) throw badRequest("Pick a connected repository for GitHub Issues", "missing_repository");
      settings = { repositoryId: repo.id, fullName: repo.fullName };
      target = repo.fullName;
    } else {
      if (!body.apiKey) throw badRequest(`${TRACKER_LABEL[body.kind]} needs an API key`, "missing_credentials");
      if (body.kind === "linear" && !body.teamId) throw badRequest("Linear needs the team id (Settings, Teams, the team, copy the id)", "missing_settings");
      const site = body.site?.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      if (body.kind === "jira" && (!site || !/^[a-z0-9-]+\.atlassian\.net$/i.test(site) || !body.email || !body.projectKey)) {
        throw badRequest("Jira needs your site (acme.atlassian.net), the account email and the project key", "missing_settings");
      }
      const creds = body.kind === "jira" ? { apiKey: body.apiKey, email: body.email } : { apiKey: body.apiKey };
      settings = body.kind === "linear" ? { teamId: body.teamId! } : { site: site!, projectKey: body.projectKey!, issueType: body.issueType ?? "Bug" };
      try {
        target = (await deps.trackers.verify(body.kind, creds, settings as Record<string, string>)).target;
      } catch (err) {
        if (err instanceof TrackerError) throw new HttpError(400, "tracker_rejected", err.message);
        throw err;
      }
      credentialsEnc = encrypt(JSON.stringify(creds));
      settings = { ...settings, target };
    }
    const row = await db.trackerConnection.upsert({
      where: { workspaceId_kind: { workspaceId: a.workspaceId, kind: body.kind } },
      create: { workspaceId: a.workspaceId, kind: body.kind, credentialsEnc, settings, status: "active" },
      update: { credentialsEnc, settings, status: "active" },
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "tracker.connected", targetType: "tracker", targetId: row.id, metadata: { kind: body.kind, target } });
    res.status(201).json({ tracker: { id: row.id, kind: row.kind, label: TRACKER_LABEL[row.kind], settings: row.settings } });
  });

  r.delete("/trackers/:id", async (req, res) => {
    const a = requireCan(req, "integrations");
    const { count } = await db.trackerConnection.updateMany({ where: { id: String(req.params.id), workspaceId: a.workspaceId, status: "active" }, data: { status: "removed", credentialsEnc: null } });
    if (!count) throw notFound("Tracker not connected");
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "tracker.disconnected", targetType: "tracker", targetId: String(req.params.id) });
    res.json({ ok: true });
  });

  return r;
}
