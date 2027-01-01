import type { SlackIntegration } from "@prisma/client";
import { z } from "zod";
import type { AppDeps } from "../../deps.js";
import { can, ROLE_LABEL } from "../../auth/roles.js";
import { ingestInbound, MAX_MESSAGE_CHARS, type IngestResult } from "../../channels/ingest.js";
import { slackToken } from "../../channels/send.js";
import { HttpError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { approveAndSend, discardDraft, editDraft, MAX_REPLY_CHARS } from "../../replies/service.js";
import { syncDraftCards } from "../telegram/team.js";
import { decrypt } from "../../lib/crypto.js";
import { PRODUCT } from "../../product.js";

// Slack Connect (Brainstorm §8, step 8): the customer's own Slack app, made from Fixloop's
// manifest. Client channels (often shared with the client's Slack) work like Telegram client
// groups; a team channel gets the same alerts with Approve / Edit / Discard buttons.

type Deps = Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">;

export const SLACK_SCOPES = [
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "channels:read",
  "groups:read",
  "chat:write",
  "users:read",
  "users:read.email",
];

/** The app manifest the customer pastes into api.slack.com/apps ("From a manifest"). */
export function slackManifest(config: AppDeps["config"], name: string = PRODUCT.name) {
  const url = `${config.PUBLIC_API_URL}/api/webhooks/slack`;
  return {
    display_information: { name, description: "Support issues, findings and draft replies" },
    features: { bot_user: { display_name: name, always_online: true } },
    oauth_config: { scopes: { bot: SLACK_SCOPES } },
    settings: {
      event_subscriptions: { request_url: url, bot_events: ["message.channels", "message.groups", "message.im", "message.mpim"] },
      interactivity: { is_enabled: true, request_url: url },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

/** Where Slack sends people back after "Add to Slack". */
export const slackRedirectUri = (config: AppDeps["config"]) => `${config.PUBLIC_API_URL}/api/connections/slack/callback`;

/** Manifest for Chattaloop's own, distributed Slack app (the founder creates it once; see docs/Slack-App.md). */
export function sharedSlackManifest(config: AppDeps["config"], name = PRODUCT.name) {
  const m = slackManifest(config, name);
  return { ...m, oauth_config: { ...m.oauth_config, redirect_urls: [slackRedirectUri(config)] } };
}

/** The "Add to Slack" link for one workspace and user; the state is signed and expires. */
export function slackInstallUrl(config: AppDeps["config"], state: string) {
  const q = new URLSearchParams({ client_id: config.SLACK_CLIENT_ID, scope: SLACK_SCOPES.join(","), redirect_uri: slackRedirectUri(config), state });
  return `https://slack.com/oauth/v2/authorize?${q.toString()}`;
}

/** The secret that proves a Slack request: the server's for the shared app, the customer's for their own. */
export const slackSigningSecret = (config: AppDeps["config"], row: Pick<SlackIntegration, "shared" | "signingSecretEnc">) =>
  row.shared ? config.SLACK_SIGNING_SECRET : decrypt(row.signingSecretEnc);

const messageEvent = z.object({
  type: z.literal("message"),
  subtype: z.string().optional(),
  channel: z.string().max(40),
  channel_type: z.string().max(20).optional(),
  user: z.string().max(40).optional(),
  bot_id: z.string().optional(),
  text: z.string().optional(),
  ts: z.string().max(40),
  thread_ts: z.string().max(40).optional(),
  files: z.array(z.object({ id: z.string().max(40) })).optional(),
});

export const eventEnvelope = z.object({
  type: z.string(),
  team_id: z.string().max(40).optional(),
  event_id: z.string().max(60).optional(),
  challenge: z.string().max(200).optional(),
  event: z.record(z.string(), z.unknown()).optional(),
});

/** Slack's markup to plain text: the bot's mention removed, links shown as their label. */
export function slackText(text: string, botUserId: string): string {
  return text
    .replaceAll(`<@${botUserId}>`, "")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/<@([A-Z0-9]+)>/g, "@someone")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

export async function ingestSlackEvent(deps: Deps, integration: SlackIntegration, body: z.infer<typeof eventEnvelope>): Promise<IngestResult> {
  const parsed = messageEvent.safeParse(body.event);
  if (!parsed.success) return { status: "ignored", reason: "not_a_message" };
  const ev = parsed.data;
  if (ev.bot_id || !ev.user || ev.user === integration.botUserId) return { status: "ignored", reason: "from_bot" };
  if (ev.subtype && !["file_share", "thread_broadcast"].includes(ev.subtype)) return { status: "ignored", reason: "subtype" };
  const raw = ev.text ?? "";
  const text = slackText(raw, integration.botUserId).slice(0, MAX_MESSAGE_CHARS);
  const attachments = (ev.files ?? []).map((f) => ({ type: "file", fileId: f.id }));
  const isGroup = ev.channel_type !== "im";
  const user = await deps.slack.userInfo(slackToken(integration), ev.user).catch(() => null);
  if (user?.isBot) return { status: "ignored", reason: "from_bot" };
  return ingestInbound(deps.db, {
    workspaceId: integration.workspaceId,
    channel: { kind: "slack", slackIntegrationId: integration.id },
    delivery: { source: `slack:${integration.id}`, id: body.event_id ?? `${ev.channel}:${ev.ts}` },
    chatId: ev.channel,
    isGroup,
    title: null,
    senderRef: ev.user,
    senderName: user?.name?.slice(0, 200) ?? null,
    replyToExternalId: ev.thread_ts && ev.thread_ts !== ev.ts ? ev.thread_ts : null,
    externalMessageId: ev.ts,
    text,
    attachments,
    sentAt: new Date(Number(ev.ts) * 1000),
    addressesBot: raw.includes(`<@${integration.botUserId}>`),
    idempotencyKey: `sl:${integration.id}:${ev.channel}:${ev.ts}`,
  });
}

// ---------------------------------------------------------------------------------------------
// Buttons and the edit dialog in the team channel

/** The Fixloop member behind a Slack user: same email, member of this workspace. */
async function teammate(deps: Deps, integration: SlackIntegration, slackUserId: string) {
  const info = await deps.slack.userInfo(slackToken(integration), slackUserId).catch(() => null);
  if (!info?.email) return null;
  const user = await deps.db.user.findFirst({
    where: { email: { equals: info.email, mode: "insensitive" }, memberships: { some: { workspaceId: integration.workspaceId } } },
    include: { memberships: { where: { workspaceId: integration.workspaceId } } },
  });
  const m = user?.memberships[0];
  return user && m ? { userId: user.id, role: m.role, name: user.name ?? info.name ?? "a teammate" } : null;
}

const NOT_MEMBER = `Only ${PRODUCT.name} members can do this. Your Slack email must match your ${PRODUCT.name} login.`;

const interactionSchema = z.object({
  type: z.string(),
  trigger_id: z.string().max(200).optional(),
  user: z.object({ id: z.string().max(40) }),
  channel: z.object({ id: z.string().max(40) }).optional(),
  actions: z.array(z.object({ value: z.string().max(80).optional() })).optional(),
  view: z
    .object({
      callback_id: z.string().max(40).optional(),
      private_metadata: z.string().max(80).optional(),
      state: z.object({ values: z.record(z.string(), z.record(z.string(), z.object({ value: z.string().nullable().optional() }))) }).optional(),
    })
    .optional(),
});

/** Returns the JSON body Slack expects (empty for buttons; errors keep the dialog open). */
export async function handleSlackInteraction(deps: Deps, integration: SlackIntegration, payload: unknown): Promise<Record<string, unknown>> {
  const parsed = interactionSchema.safeParse(payload);
  if (!parsed.success) return {};
  const p = parsed.data;
  const token = slackToken(integration);
  const tell = (text: string) =>
    p.channel ? deps.slack.postEphemeral(token, { channel: p.channel.id, user: p.user.id, text }).catch((err: Error) => logger.warn({ err: { message: err.message } }, "slack notice failed")) : undefined;

  if (p.type === "view_submission" && p.view?.callback_id === "fx_edit") {
    const draftId = p.view.private_metadata ?? "";
    const text = p.view.state?.values.body?.text?.value?.trim() ?? "";
    const who = await teammate(deps, integration, p.user.id);
    if (!who) return { response_action: "errors", errors: { body: NOT_MEMBER } };
    if (!can(who.role, "reply")) return { response_action: "errors", errors: { body: `A ${ROLE_LABEL[who.role]} can't change replies.` } };
    if (!text) return { response_action: "errors", errors: { body: "The reply is empty." } };
    try {
      await editDraft(deps.db, integration.workspaceId, draftId, text.slice(0, MAX_REPLY_CHARS), who.userId);
    } catch (err) {
      if (err instanceof HttpError) return { response_action: "errors", errors: { body: err.message } };
      throw err;
    }
    await syncDraftCards(deps, draftId);
    return {};
  }

  if (p.type !== "block_actions") return {};
  const m = /^fx:([ade]):([a-z0-9]{10,40})$/.exec(p.actions?.[0]?.value ?? "");
  if (!m || !p.channel) return {};
  const [, action, draftId] = m as unknown as [string, "a" | "d" | "e", string];
  const conversation = await deps.db.conversation.findUnique({
    where: { slackIntegrationId_externalChatId: { slackIntegrationId: integration.id, externalChatId: p.channel.id } },
  });
  if (!conversation || conversation.audience !== "internal") {
    await tell("These buttons only work in your team channel.");
    return {};
  }
  const who = await teammate(deps, integration, p.user.id);
  if (!who) {
    await tell(NOT_MEMBER);
    return {};
  }
  if (!can(who.role, "reply")) {
    await tell(`A ${ROLE_LABEL[who.role]} can't send or change replies. Ask an owner or admin.`);
    return {};
  }
  const draft = await deps.db.draftReply.findFirst({ where: { id: draftId, workspaceId: integration.workspaceId } });
  if (!draft) {
    await tell("That draft no longer exists.");
    return {};
  }
  try {
    if (action === "a") {
      const out = await approveAndSend(deps, integration.workspaceId, draftId, who.userId);
      if (out.status === "sent") await syncDraftCards(deps, draftId, `Sent by ${who.name}.`);
      else await tell(`Could not send: ${out.sendError ?? "unknown error"}. Try again or open ${PRODUCT.name}.`);
    } else if (action === "d") {
      await discardDraft(deps.db, integration.workspaceId, draftId, who.userId);
      await syncDraftCards(deps, draftId, `Discarded by ${who.name}.`);
    } else {
      if (!["draft", "send_failed"].includes(draft.status)) {
        await tell(`This draft is already ${draft.status}.`);
        return {};
      }
      if (!p.trigger_id) return {};
      await deps.slack.openView(token, p.trigger_id, {
        type: "modal",
        callback_id: "fx_edit",
        private_metadata: draftId,
        title: { type: "plain_text", text: "Edit reply" },
        submit: { type: "plain_text", text: "Save" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: [
          {
            type: "input",
            block_id: "body",
            label: { type: "plain_text", text: "Reply" },
            element: { type: "plain_text_input", action_id: "text", multiline: true, initial_value: draft.body.slice(0, 3000), max_length: 3000 },
          },
        ],
      });
    }
  } catch (err) {
    if (err instanceof HttpError) {
      await tell(err.message);
      return {};
    }
    throw err;
  }
  return {};
}
