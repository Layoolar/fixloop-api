import type { HelpdeskKind } from "@prisma/client";

// Helpdesks the customer already uses (Brainstorm §8, step 8): Zendesk, Intercom, Freshdesk,
// HubSpot. A webhook only tells Fixloop which ticket changed; the ticket is then read through the
// helpdesk's API, so a forged webhook can't inject text. Findings go back as a private note.

export interface HelpdeskCreds {
  /** zendesk: agent email (with apiToken); others: unused. */
  email?: string;
  /** zendesk API token, intercom access token, hubspot private app token. */
  apiToken?: string;
  /** freshdesk API key. */
  apiKey?: string;
  /** intercom: the app's client secret, to check webhook signatures. */
  clientSecret?: string;
  /** intercom: the admin notes are posted as (from /me at connect time). */
  adminId?: string;
}

export interface HelpdeskConn {
  kind: HelpdeskKind;
  domain: string | null;
  creds: HelpdeskCreds;
}

export interface TicketMessage {
  id: string;
  text: string;
  fromCustomer: boolean;
  createdAt: Date;
}

export interface Ticket {
  id: string;
  subject: string | null;
  requester: { id: string; name: string | null; email: string | null } | null;
  /** Oldest first. */
  messages: TicketMessage[];
  url: string | null;
}

export interface HelpdeskApi {
  /** Checks the credentials; returns who they belong to, and for Intercom the admin id. */
  verify(conn: HelpdeskConn): Promise<{ name: string | null; adminId?: string }>;
  fetchTicket(conn: HelpdeskConn, ticketId: string): Promise<Ticket>;
  postNote(conn: HelpdeskConn, ticketId: string, body: string): Promise<{ noteId: string }>;
}

export class HelpdeskError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

export const HELPDESK_LABEL: Record<HelpdeskKind, string> = { zendesk: "Zendesk", intercom: "Intercom", freshdesk: "Freshdesk", hubspot: "HubSpot" };

/** Very small HTML to text, enough for ticket bodies (no markup reaches the AI or the UI). */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const asHtml = (s: string) => escapeHtml(s).replace(/\n/g, "<br>");

function baseUrl(conn: HelpdeskConn): string {
  switch (conn.kind) {
    case "zendesk":
      return `https://${conn.domain}.zendesk.com`;
    case "freshdesk":
      return `https://${conn.domain}`;
    case "intercom":
      return "https://api.intercom.io";
    case "hubspot":
      return "https://api.hubapi.com";
  }
}

function authHeaders(conn: HelpdeskConn): Record<string, string> {
  const c = conn.creds;
  switch (conn.kind) {
    case "zendesk":
      return { authorization: `Basic ${Buffer.from(`${c.email}/token:${c.apiToken}`).toString("base64")}` };
    case "freshdesk":
      return { authorization: `Basic ${Buffer.from(`${c.apiKey}:X`).toString("base64")}` };
    case "intercom":
      return { authorization: `Bearer ${c.apiToken}`, "intercom-version": "2.11" };
    case "hubspot":
      return { authorization: `Bearer ${c.apiToken}` };
  }
}

export function createHelpdeskClient(): HelpdeskApi {
  async function call<T>(conn: HelpdeskConn, method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${baseUrl(conn)}${path}`, {
        method,
        headers: { accept: "application/json", "content-type": "application/json", ...authHeaders(conn) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new HelpdeskError(`Could not reach ${HELPDESK_LABEL[conn.kind]}`);
    }
    if (res.status === 401 || res.status === 403) throw new HelpdeskError(`${HELPDESK_LABEL[conn.kind]} refused the credentials`, res.status);
    if (!res.ok) throw new HelpdeskError(`${HELPDESK_LABEL[conn.kind]} answered ${res.status}`, res.status);
    return (await res.json().catch(() => ({}))) as T;
  }

  return {
    async verify(conn) {
      switch (conn.kind) {
        case "zendesk": {
          const r = await call<{ user: { id: number | null; name: string; role: string } }>(conn, "GET", "/api/v2/users/me.json");
          if (!r.user?.id || r.user.role === "end-user") throw new HelpdeskError("Use an agent or admin email with an API token");
          return { name: r.user.name };
        }
        case "freshdesk": {
          const r = await call<{ contact?: { name?: string } }>(conn, "GET", "/api/v2/agents/me");
          return { name: r.contact?.name ?? null };
        }
        case "intercom": {
          const r = await call<{ id: string; name?: string; type: string }>(conn, "GET", "/me");
          return { name: r.name ?? null, adminId: String(r.id) };
        }
        case "hubspot": {
          await call(conn, "GET", "/crm/v3/objects/tickets?limit=1");
          return { name: null };
        }
      }
    },

    async fetchTicket(conn, ticketId) {
      const id = encodeURIComponent(ticketId);
      switch (conn.kind) {
        case "zendesk": {
          const t = await call<{ ticket: { id: number; subject: string | null; requester_id: number } }>(conn, "GET", `/api/v2/tickets/${id}.json`);
          const [comments, user] = await Promise.all([
            call<{ comments: Array<{ id: number; author_id: number; plain_body?: string; body?: string; public: boolean; created_at: string }> }>(conn, "GET", `/api/v2/tickets/${id}/comments.json?sort_order=desc&per_page=20`),
            call<{ user: { id: number; name: string; email: string | null } }>(conn, "GET", `/api/v2/users/${t.ticket.requester_id}.json`).catch(() => null),
          ]);
          return {
            id: String(t.ticket.id),
            subject: t.ticket.subject,
            requester: user ? { id: String(user.user.id), name: user.user.name, email: user.user.email } : { id: String(t.ticket.requester_id), name: null, email: null },
            messages: comments.comments
              .filter((c) => c.public)
              .reverse()
              .map((c) => ({ id: String(c.id), text: (c.plain_body ?? c.body ?? "").trim(), fromCustomer: c.author_id === t.ticket.requester_id, createdAt: new Date(c.created_at) })),
            url: `${baseUrl(conn)}/agent/tickets/${t.ticket.id}`,
          };
        }
        case "freshdesk": {
          const [t, conv] = await Promise.all([
            call<{ id: number; subject: string | null; description_text?: string; created_at: string; requester?: { id: number; name: string; email: string | null } }>(conn, "GET", `/api/v2/tickets/${id}?include=requester`),
            call<Array<{ id: number; body_text?: string; incoming: boolean; private: boolean; created_at: string }>>(conn, "GET", `/api/v2/tickets/${id}/conversations`),
          ]);
          return {
            id: String(t.id),
            subject: t.subject,
            requester: t.requester ? { id: String(t.requester.id), name: t.requester.name, email: t.requester.email } : null,
            messages: [
              { id: `t${t.id}`, text: (t.description_text ?? "").trim(), fromCustomer: true, createdAt: new Date(t.created_at) },
              ...conv.filter((c) => !c.private).map((c) => ({ id: String(c.id), text: (c.body_text ?? "").trim(), fromCustomer: c.incoming, createdAt: new Date(c.created_at) })),
            ],
            url: `${baseUrl(conn)}/a/tickets/${t.id}`,
          };
        }
        case "intercom": {
          type Author = { type: string; id: string; name?: string; email?: string };
          const c = await call<{
            id: string;
            created_at: number;
            source: { id: string; subject?: string; body?: string; author: Author };
            conversation_parts?: { conversation_parts: Array<{ id: string; part_type: string; body: string | null; author: Author; created_at: number }> };
          }>(conn, "GET", `/conversations/${id}?display_as=plaintext`);
          const a = c.source.author;
          return {
            id: String(c.id),
            subject: c.source.subject ? htmlToText(c.source.subject) : null,
            requester: a.type === "user" || a.type === "lead" || a.type === "contact" ? { id: String(a.id), name: a.name ?? null, email: a.email ?? null } : null,
            messages: [
              { id: `s${c.source.id}`, text: htmlToText(c.source.body ?? ""), fromCustomer: a.type !== "admin" && a.type !== "bot", createdAt: new Date(c.created_at * 1000) },
              ...(c.conversation_parts?.conversation_parts ?? [])
                .filter((p) => p.part_type === "comment" && p.body)
                .map((p) => ({ id: String(p.id), text: htmlToText(p.body ?? ""), fromCustomer: p.author.type !== "admin" && p.author.type !== "bot", createdAt: new Date(p.created_at * 1000) })),
            ],
            url: null,
          };
        }
        case "hubspot": {
          const t = await call<{ id: string; createdAt: string; properties: { subject?: string; content?: string }; associations?: { contacts?: { results: Array<{ id: string }> } } }>(
            conn,
            "GET",
            `/crm/v3/objects/tickets/${id}?properties=subject,content&associations=contacts`,
          );
          const contactId = t.associations?.contacts?.results[0]?.id;
          const contact = contactId
            ? await call<{ id: string; properties: { email?: string; firstname?: string; lastname?: string } }>(conn, "GET", `/crm/v3/objects/contacts/${contactId}?properties=email,firstname,lastname`).catch(() => null)
            : null;
          const name = contact ? [contact.properties.firstname, contact.properties.lastname].filter(Boolean).join(" ") || null : null;
          return {
            id: String(t.id),
            subject: t.properties.subject ?? null,
            requester: contact ? { id: contact.id, name, email: contact.properties.email ?? null } : null,
            messages: [{ id: `t${t.id}`, text: htmlToText(t.properties.content ?? t.properties.subject ?? ""), fromCustomer: true, createdAt: new Date(t.createdAt) }],
            url: null,
          };
        }
      }
    },

    async postNote(conn, ticketId, body) {
      const id = encodeURIComponent(ticketId);
      switch (conn.kind) {
        case "zendesk": {
          const r = await call<{ audit?: { id: number } }>(conn, "PUT", `/api/v2/tickets/${id}.json`, { ticket: { comment: { body, public: false } } });
          return { noteId: String(r.audit?.id ?? ticketId) };
        }
        case "freshdesk": {
          const r = await call<{ id: number }>(conn, "POST", `/api/v2/tickets/${id}/notes`, { body: asHtml(body), private: true });
          return { noteId: String(r.id) };
        }
        case "intercom": {
          const r = await call<{ conversation_parts?: { conversation_parts: Array<{ id: string }> } }>(conn, "POST", `/conversations/${id}/reply`, {
            message_type: "note",
            type: "admin",
            admin_id: conn.creds.adminId,
            body: asHtml(body),
          });
          return { noteId: String(r.conversation_parts?.conversation_parts.at(-1)?.id ?? ticketId) };
        }
        case "hubspot": {
          const r = await call<{ id: string }>(conn, "POST", "/crm/v3/objects/notes", {
            properties: { hs_note_body: asHtml(body), hs_timestamp: new Date().toISOString() },
            // 228 = note to ticket (HubSpot-defined association).
            associations: [{ to: { id: ticketId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 228 }] }],
          });
          return { noteId: String(r.id) };
        }
      }
    },
  };
}
