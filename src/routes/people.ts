import type { Client, Contact } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { audit } from "../lib/audit.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import type { Db } from "../db.js";
import { sha256 } from "../lib/crypto.js";
import { CLIENT_INVITE_TTL_MS, newInviteCode } from "../integrations/telegram/shared.js";

// Clients (companies the customer supports), chats (which group belongs to which client) and the
// people directory. Any member can change them: they are everyday support work, and every change
// is in the audit log.

const clientBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    externalRef: z.string().trim().max(200).nullable().optional(),
    /** Instant acknowledgement in this client's chats: true/false, or null to follow the workspace. */
    ackEnabled: z.boolean().nullable().optional(),
  })
  .strict();

const conversationPatch = z
  .object({
    clientId: z.string().max(100).nullable().optional(),
    audience: z.enum(["customer", "internal"]).optional(),
  })
  .strict();

const contactPatch = z
  .object({
    role: z.enum(["unknown", "end_customer", "client_staff", "internal"]).optional(),
    clientId: z.string().max(100).nullable().optional(),
    customerRef: z.string().trim().max(200).nullable().optional(),
    verified: z.boolean().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

export function serializeClient(c: Client & { _count?: { conversations: number; contacts: number } }) {
  return {
    id: c.id,
    name: c.name,
    externalRef: c.externalRef,
    ackEnabled: c.ackEnabled,
    chats: c._count?.conversations ?? undefined,
    people: c._count?.contacts ?? undefined,
    createdAt: c.createdAt,
  };
}

export function serializeContact(c: Contact & { client: Client | null }) {
  return {
    id: c.id,
    source: c.source,
    ref: c.externalRef,
    name: c.displayName,
    username: c.username,
    role: c.role,
    client: c.client ? { id: c.client.id, name: c.client.name } : null,
    customerRef: c.customerRef,
    verified: !!c.verifiedAt,
    verifiedAt: c.verifiedAt,
    notes: c.notes,
    updatedAt: c.updatedAt,
  };
}

async function requireClient(db: Db, workspaceId: string, clientId: string | null | undefined) {
  if (!clientId) return;
  const c = await db.client.findFirst({ where: { id: clientId, workspaceId } });
  if (!c) throw badRequest("Unknown client");
}

export function peopleRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;
  r.use(requireAuth(db));

  // ---- Clients ----
  r.get("/clients", async (req, res) => {
    const a = auth(req);
    const clients = await db.client.findMany({
      where: { workspaceId: a.workspaceId },
      orderBy: { name: "asc" },
      include: { _count: { select: { conversations: true, contacts: true } } },
    });
    res.json({ clients: clients.map(serializeClient) });
  });

  r.post("/clients", async (req, res) => {
    const a = requireCan(req, "directory");
    const body = clientBody.parse(req.body);
    try {
      const c = await db.client.create({ data: { workspaceId: a.workspaceId, name: body.name, externalRef: body.externalRef || null } });
      await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "client.created", targetType: "client", targetId: c.id });
      res.status(201).json({ client: serializeClient(c) });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("A client with this name already exists", "duplicate");
      throw err;
    }
  });

  r.patch("/clients/:id", async (req, res) => {
    const a = requireCan(req, "directory");
    const body = clientBody.partial().strict().parse(req.body);
    const c = await db.client.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!c) throw notFound("Client not found");
    const updated = await db.client.update({
      where: { id: c.id },
      data: {
        ...(body.name ? { name: body.name } : {}),
        ...(body.externalRef !== undefined ? { externalRef: body.externalRef || null } : {}),
        ...(body.ackEnabled !== undefined ? { ackEnabled: body.ackEnabled } : {}),
      },
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "client.updated", targetType: "client", targetId: c.id, metadata: { fields: Object.keys(body) } });
    res.json({ client: serializeClient(updated) });
  });

  r.delete("/clients/:id", async (req, res) => {
    const a = requireCan(req, "directory");
    const c = await db.client.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!c) throw notFound("Client not found");
    // Linked chats and people are unlinked (SetNull), not deleted.
    await db.client.delete({ where: { id: c.id } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "client.deleted", targetType: "client", targetId: c.id, metadata: { name: c.name } });
    res.json({ ok: true });
  });

  // ---- Chats ----
  // A link the client's owner shares with their team. Anyone who opens it within 7 days counts as this client's staff.
  r.post("/clients/:id/invite-link", async (req, res) => {
    const a = requireCan(req, "directory");
    const client = await db.client.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!client) throw notFound("Client not found");
    const bot = await db.telegramIntegration.findFirst({ where: { workspaceId: a.workspaceId, status: "active" } });
    if (!bot) throw conflict("Connect Telegram first", "no_bot");
    const code = newInviteCode();
    const expiresAt = new Date(Date.now() + CLIENT_INVITE_TTL_MS);
    await db.clientInvite.create({ data: { workspaceId: a.workspaceId, clientId: client.id, integrationId: bot.id, codeHash: sha256(code), createdByUserId: a.userId, expiresAt } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "client.invite_created", targetType: "client", targetId: client.id });
    res.status(201).json({ url: `https://t.me/${bot.botUsername}?start=${code}`, expiresAt });
  });

  // Turn off every invite link of this client (people already linked stay linked).
  r.delete("/clients/:id/invite-links", async (req, res) => {
    const a = requireCan(req, "directory");
    const client = await db.client.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!client) throw notFound("Client not found");
    const { count } = await db.clientInvite.updateMany({ where: { clientId: client.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "client.invites_revoked", targetType: "client", targetId: client.id, metadata: { count } });
    res.json({ revoked: count });
  });

  r.get("/conversations", async (req, res) => {
    const a = auth(req);
    const type = z.enum(["group", "private"]).optional().parse(req.query.type);
    const chats = await db.conversation.findMany({
      // Chats of a disconnected bot are history (their issues stay); only live chats can be linked.
      where: {
        workspaceId: a.workspaceId,
        OR: [{ integration: { status: { not: "removed" } } }, { slack: { status: { not: "removed" } } }, { helpdesk: { status: { not: "removed" } } }],
        ...(type ? { chatType: type } : {}),
      },
      orderBy: { lastMessageAt: "desc" },
      take: 200,
      include: { client: true, _count: { select: { issues: { where: { status: { notIn: ["resolved", "closed"] } } } } } },
    });
    res.json({
      conversations: chats.map((c) => ({
        id: c.id,
        source: c.source,
        chatType: c.chatType,
        title: c.title ?? c.endUserName,
        audience: c.audience,
        client: c.client ? { id: c.client.id, name: c.client.name } : null,
        openIssues: c._count.issues,
        lastMessageAt: c.lastMessageAt,
      })),
    });
  });

  r.patch("/conversations/:id", async (req, res) => {
    const a = requireCan(req, "directory");
    const body = conversationPatch.parse(req.body);
    const c = await db.conversation.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!c) throw notFound("Chat not found");
    await requireClient(db, a.workspaceId, body.clientId);
    const updated = await db.conversation.update({ where: { id: c.id }, data: body, include: { client: true } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "chat.updated", targetType: "conversation", targetId: c.id, metadata: body });
    res.json({
      conversation: { id: updated.id, audience: updated.audience, client: updated.client ? { id: updated.client.id, name: updated.client.name } : null },
    });
  });

  // ---- People ----
  r.get("/contacts", async (req, res) => {
    const a = auth(req);
    const contacts = await db.contact.findMany({ where: { workspaceId: a.workspaceId }, orderBy: { updatedAt: "desc" }, take: 500, include: { client: true } });
    res.json({ contacts: contacts.map(serializeContact) });
  });

  r.patch("/contacts/:id", async (req, res) => {
    const a = requireCan(req, "directory");
    const body = contactPatch.parse(req.body);
    const c = await db.contact.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!c) throw notFound("Person not found");
    await requireClient(db, a.workspaceId, body.clientId);
    const { verified, ...rest } = body;
    const updated = await db.contact.update({
      where: { id: c.id },
      data: {
        ...rest,
        ...(rest.customerRef !== undefined ? { customerRef: rest.customerRef || null } : {}),
        ...(verified === true ? { verifiedAt: new Date(), verifiedByUserId: a.userId } : verified === false ? { verifiedAt: null, verifiedByUserId: null } : {}),
      },
      include: { client: true },
    });
    await audit(db, {
      workspaceId: a.workspaceId,
      actorType: "user",
      actorId: a.userId,
      action: verified === true ? "contact.verified" : "contact.updated",
      targetType: "contact",
      targetId: c.id,
      metadata: { fields: Object.keys(body), role: updated.role },
    });
    res.json({ contact: serializeContact(updated) });
  });

  return r;
}
