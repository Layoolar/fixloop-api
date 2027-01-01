import { createHmac } from "node:crypto";
import { Prisma, type HelpdeskConnection } from "@prisma/client";
import type { Request } from "express";
import type { AppDeps } from "../../deps.js";
import { ingestInbound, MAX_MESSAGE_CHARS, type IngestResult } from "../../channels/ingest.js";
import { helpdeskConn } from "../../channels/send.js";
import { safeEqual, sha256 } from "../../lib/crypto.js";
import { logger } from "../../lib/logger.js";
import { HELPDESK_LABEL, type HelpdeskCreds } from "./client.js";
import { PRODUCT } from "../../product.js";

type Deps = Pick<AppDeps, "db" | "helpdesk" | "whatsapp">;

/** What the customer sets up in their helpdesk, shown once when they connect. */
export function helpdeskSetup(kind: HelpdeskConnection["kind"], url: string): { steps: string[]; payload: string | null } {
  switch (kind) {
    case "zendesk":
      return {
        steps: [
          `Admin Center, Apps and integrations, Webhooks: create a webhook to ${url}, method POST, JSON, authentication "Bearer token" with the secret below.`,
          'Objects and rules, Triggers: add a trigger "Ticket is created" OR "Comment is public and current user is (end user)", action "Notify webhook" with the body below.',
        ],
        payload: '{ "ticket_id": "{{ticket.id}}" }',
      };
    case "freshdesk":
      return {
        steps: [
          'Admin, Automations, Ticket creation and Ticket updates ("customer replies"): add the action "Trigger webhook".',
          `POST to ${url}, content JSON, custom header x-fixloop-secret with the secret below, and the body below.`,
        ],
        payload: '{ "ticket_id": "{{ticket.id}}" }',
      };
    case "intercom":
      return {
        steps: [
          `Developer Hub, your app, Webhooks: endpoint ${url}, topics conversation.user.created and conversation.user.replied.`,
          `${PRODUCT.name} checks each delivery with your app's client secret (Basic information page), which you gave when connecting.`,
        ],
        payload: null,
      };
    case "hubspot":
      return {
        steps: [
          'Automation, Workflows: a ticket-based workflow, trigger "Ticket created".',
          `Action "Send a webhook": POST to ${url}, authentication "API key" in a header named x-fixloop-secret with the secret below. HubSpot sends the ticket id itself.`,
        ],
        payload: null,
      };
  }
}

/** True when the webhook request comes from this connection. */
export function webhookAuthentic(conn: HelpdeskConnection, req: Request): boolean {
  if (conn.kind === "intercom") {
    const creds = helpdeskConn(conn).creds;
    const sig = req.get("x-hub-signature") ?? "";
    if (!creds.clientSecret || !req.rawBody || !sig.startsWith("sha1=")) return false;
    return safeEqual(sig, `sha1=${createHmac("sha1", creds.clientSecret).update(req.rawBody).digest("hex")}`);
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(req.get("authorization") ?? "")?.[1];
  const given = req.get("x-fixloop-secret") ?? bearer ?? (typeof req.query.secret === "string" ? req.query.secret : "");
  return !!given && safeEqual(sha256(given), conn.webhookSecretHash);
}

/** The ticket a webhook is about, in each helpdesk's own shape. */
export function webhookTicketId(kind: HelpdeskConnection["kind"], body: Record<string, unknown>): string | null {
  const pick = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).slice(0, 64) : null);
  if (kind === "intercom") {
    const data = body.data as { item?: { id?: unknown; type?: unknown } } | undefined;
    return data?.item?.type === "conversation" ? pick(data.item.id) : null;
  }
  if (kind === "hubspot") return pick(body.hs_object_id) ?? pick(body.objectId) ?? pick(body.ticket_id);
  return pick(body.ticket_id);
}

/**
 * Reads the ticket from the helpdesk and stores what's new: the customer's messages as inbound
 * (opening or continuing the issue), the team's public replies as outbound.
 */
export async function ingestTicket(deps: Deps, conn: HelpdeskConnection, ticketId: string): Promise<IngestResult[]> {
  const ticket = await deps.helpdesk.fetchTicket(helpdeskConn(conn), ticketId);
  const results: IngestResult[] = [];
  const recent = ticket.messages.slice(-20);
  let first = true;
  for (const m of recent) {
    if (!m.text) continue;
    if (!m.fromCustomer) {
      await storeTeamReply(deps, conn, ticket.id, m);
      continue;
    }
    // The subject often carries the problem ("Payout 12 stuck"); keep it with the first message.
    const withSubject = first && ticket.subject && !m.text.includes(ticket.subject) ? `${ticket.subject}\n\n${m.text}` : m.text;
    first = false;
    results.push(
      await ingestInbound(deps.db, {
        workspaceId: conn.workspaceId,
        channel: { kind: "helpdesk", helpdeskId: conn.id, source: conn.kind },
        delivery: { source: `${conn.kind}:${conn.id}`, id: `${ticket.id}:${m.id}` },
        chatId: ticket.id,
        isGroup: false,
        title: ticket.subject ? `${HELPDESK_LABEL[conn.kind]} #${ticket.id}: ${ticket.subject}`.slice(0, 200) : `${HELPDESK_LABEL[conn.kind]} #${ticket.id}`,
        senderRef: ticket.requester?.id ?? null,
        senderName: ticket.requester?.name?.slice(0, 200) ?? null,
        replyToExternalId: null,
        externalMessageId: m.id,
        text: withSubject.slice(0, MAX_MESSAGE_CHARS),
        attachments: [],
        sentAt: m.createdAt,
        addressesBot: false,
        idempotencyKey: `hd:${conn.id}:${ticket.id}:${m.id}`,
      }),
    );
  }
  return results;
}

async function storeTeamReply(deps: Deps, conn: HelpdeskConnection, ticketId: string, m: { id: string; text: string; createdAt: Date }) {
  const conversation = await deps.db.conversation.findUnique({ where: { helpdeskId_externalChatId: { helpdeskId: conn.id, externalChatId: ticketId } } });
  if (!conversation) return;
  const issue = await deps.db.issue.findFirst({ where: { conversationId: conversation.id }, orderBy: { createdAt: "desc" } });
  try {
    await deps.db.message.create({
      data: {
        workspaceId: conn.workspaceId,
        conversationId: conversation.id,
        issueId: issue?.id ?? null,
        direction: "outbound",
        externalMessageId: m.id,
        text: m.text.slice(0, MAX_MESSAGE_CHARS),
        sentAt: m.createdAt,
        idempotencyKey: `hd:${conn.id}:${ticketId}:${m.id}`,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return; // already stored
    throw err;
  }
  if (issue) {
    // The team answered from the helpdesk: that's the first reply, and the issue is replied.
    await deps.db.issue.updateMany({ where: { id: issue.id, firstReplyAt: null }, data: { firstReplyAt: m.createdAt } });
    await deps.db.issue.updateMany({ where: { id: issue.id, status: { in: ["open", "investigating", "awaiting_approval"] } }, data: { status: "replied" } });
  }
}

/** Credentials each kind needs; missing ones are a 400 with a plain reason. */
export function credsFor(kind: HelpdeskConnection["kind"], body: { email?: string; apiToken?: string; apiKey?: string; clientSecret?: string; domain?: string }): { creds: HelpdeskCreds; domain: string | null; missing: string | null } {
  switch (kind) {
    case "zendesk": {
      const domain = body.domain?.replace(/^https?:\/\//, "").replace(/\.zendesk\.com.*$/, "") ?? "";
      if (!/^[a-z0-9-]{1,63}$/i.test(domain)) return { creds: {}, domain: null, missing: "Your Zendesk subdomain (the acme in acme.zendesk.com)" };
      if (!body.email || !body.apiToken) return { creds: {}, domain, missing: "An agent email and a Zendesk API token" };
      return { creds: { email: body.email, apiToken: body.apiToken }, domain, missing: null };
    }
    case "freshdesk": {
      const domain = body.domain?.replace(/^https?:\/\//, "").replace(/\/.*$/, "") ?? "";
      if (!/^[a-z0-9-]{1,63}\.freshdesk\.com$/i.test(domain)) return { creds: {}, domain: null, missing: "Your Freshdesk address (acme.freshdesk.com)" };
      if (!body.apiKey) return { creds: {}, domain, missing: "A Freshdesk API key" };
      return { creds: { apiKey: body.apiKey }, domain, missing: null };
    }
    case "intercom":
      if (!body.apiToken || !body.clientSecret) return { creds: {}, domain: null, missing: "An Intercom access token and your app's client secret" };
      return { creds: { apiToken: body.apiToken, clientSecret: body.clientSecret }, domain: null, missing: null };
    case "hubspot":
      if (!body.apiToken) return { creds: {}, domain: null, missing: "A HubSpot private app token (scopes: tickets, crm.objects.contacts.read)" };
      return { creds: { apiToken: body.apiToken }, domain: null, missing: null };
  }
}

/** Logs and swallows: webhooks must answer quickly even when the helpdesk is slow or down. */
export async function ingestTicketSafe(deps: Deps, conn: HelpdeskConnection, ticketId: string): Promise<IngestResult[]> {
  try {
    return await ingestTicket(deps, conn, ticketId);
  } catch (err) {
    logger.warn({ connectionId: conn.id, err: { message: (err as Error).message } }, "helpdesk ticket read failed");
    return [];
  }
}
