import type { Client, Contact, Conversation, Workspace } from "@prisma/client";
import type { Db } from "../db.js";

// What the investigation may reveal, decided from the chat and the people directory. It is set by
// the customer's support team (trusted), never by what the reporter says about themselves.
//
// In a group, the reply is seen by everyone in it, so the group decides: a group linked to a
// client is client staff; an internal group is the customer's own team; any other group is
// unverified, even if one member was verified in private. In a private chat, the person decides.

export type TrustLevel = "internal" | "client_staff" | "verified_customer" | "unverified";

type ConversationWithClient = Pick<Conversation, "chatType" | "audience" | "title"> & { client: Pick<Client, "name" | "externalRef"> | null };
type ContactWithClient = Pick<Contact, "role" | "customerRef" | "verifiedAt"> & { client: Pick<Client, "name" | "externalRef"> | null };

export interface TrustDecision {
  trust: TrustLevel;
  client: { name: string; ref: string | null } | null;
  customerRef: string | null;
}

export function decideTrust(conversation: ConversationWithClient, contact: ContactWithClient | null): TrustDecision {
  const asClient = (c: Pick<Client, "name" | "externalRef"> | null) => (c ? { name: c.name, ref: c.externalRef } : null);
  if (conversation.chatType === "group") {
    if (conversation.audience === "internal") return { trust: "internal", client: null, customerRef: null };
    if (conversation.client) return { trust: "client_staff", client: asClient(conversation.client), customerRef: null };
    return { trust: "unverified", client: null, customerRef: null };
  }
  if (conversation.audience === "internal" || contact?.role === "internal") return { trust: "internal", client: null, customerRef: null };
  if (contact?.verifiedAt && contact.customerRef && contact.role !== "client_staff") {
    return { trust: "verified_customer", client: asClient(contact.client), customerRef: contact.customerRef };
  }
  const client = contact?.role === "client_staff" ? (contact.client ?? conversation.client) : conversation.client;
  if (client && contact?.role !== "end_customer") return { trust: "client_staff", client: asClient(client), customerRef: null };
  return { trust: "unverified", client: null, customerRef: null };
}

export function sharingRule(d: TrustDecision, scopeHint: string | null): string {
  switch (d.trust) {
    case "internal":
      return "The reporter is on the customer's own team. You may share technical details (ids, statuses, code paths). Write the draft to a teammate.";
    case "client_staff": {
      const c = d.client!;
      const scope = scopeHint ? ` This client's rows are found via: ${scopeHint}.` : "";
      return (
        `The reporter is staff at the client "${c.name}"${c.ref ? ` (its id in the database: ${c.ref})` : ""}. Share only data that belongs to this client.${scope} ` +
        "Check that each record belongs to this client before mentioning it, and never reveal another client's data. " +
        "Set identity_verified=true when every record you discuss belongs to this client."
      );
    }
    case "verified_customer":
      return (
        `A support agent verified the reporter as the customer "${d.customerRef}" in the database. Share only this customer's own records. ` +
        "Set identity_verified=true when the records you discuss belong to this customer."
      );
    default:
      return (
        "The reporter is not verified. Only discuss data you can tie to them with confidence (they gave an email, order id or similar that matches their records); " +
        "otherwise set identity_verified=false and reveal no account details. If the evidence suggests who they are, fill identity so a support agent can confirm it."
      );
  }
}

export interface ReporterContext {
  chat: { type: "private" | "group"; title: string | null; audience: "customer" | "internal" };
  trust: TrustLevel;
  client: { name: string; ref: string | null } | null;
  customer_ref: string | null;
  sharing: string;
  /** The person who opened the issue. */
  reporter: { name: string | null; telegram_id: string | null; username: string | null };
  /** How the customer's database records chat users, if the customer said. */
  identity_lookup: string | null;
  people: Array<{ name: string | null; ref: string; username: string | null; role: string; client: string | null; verified: boolean }>;
}

/** The reporter context for an issue, read fresh each time (a support agent may have linked someone since). */
export async function reporterContext(
  db: Db,
  issue: { id: string; workspaceId: string; conversationId: string },
): Promise<ReporterContext> {
  const [conversation, workspace, senders] = await Promise.all([
    db.conversation.findUniqueOrThrow({ where: { id: issue.conversationId }, include: { client: true } }),
    db.workspace.findUniqueOrThrow({ where: { id: issue.workspaceId }, select: { clientScopeHint: true, identityLookupHint: true } }) as Promise<Pick<Workspace, "clientScopeHint" | "identityLookupHint">>,
    db.message.findMany({
      where: { issueId: issue.id, workspaceId: issue.workspaceId, direction: "inbound", senderRef: { not: null } },
      orderBy: { sentAt: "asc" },
      select: { senderRef: true },
    }),
  ]);
  const refs = [...new Set(senders.map((s) => s.senderRef!))];
  const contacts = refs.length
    ? await db.contact.findMany({ where: { workspaceId: issue.workspaceId, source: conversation.source, externalRef: { in: refs } }, include: { client: true } })
    : [];
  const byRef = new Map(contacts.map((c) => [c.externalRef, c]));
  // The person who opened the issue decides in a private chat; in a group the chat decides.
  const decision = decideTrust(conversation, byRef.get(refs[0] ?? "") ?? null);
  return {
    chat: { type: conversation.chatType, title: conversation.title, audience: conversation.audience },
    trust: decision.trust,
    client: decision.client,
    customer_ref: decision.customerRef,
    sharing: sharingRule(decision, workspace.clientScopeHint),
    reporter: { name: byRef.get(refs[0] ?? "")?.displayName ?? null, telegram_id: refs[0] ?? null, username: byRef.get(refs[0] ?? "")?.username ?? null },
    identity_lookup: workspace.identityLookupHint,
    people: refs.map((ref) => {
      const c = byRef.get(ref);
      return {
        name: c?.displayName ?? null,
        ref,
        username: c?.username ?? null,
        role: c?.role ?? "unknown",
        client: c?.client?.name ?? null,
        verified: !!c?.verifiedAt,
      };
    }),
  };
}
