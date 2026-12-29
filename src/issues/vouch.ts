import { Prisma, type DraftReply } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { conflict, notFound } from "../lib/errors.js";

// "Who is this?": a support agent confirms which customer the reporter is. The person is
// remembered as verified, so later issues get full answers. If the investigation already wrote
// the reply for exactly that customer, the pending draft is swapped for it: no second run.

export type IdentityCandidate = { customer_ref: string; name: string | null; reason: string };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function vouchReporter(
  db: Db,
  opts: { workspaceId: string; issueId: string; userId: string; customerRef: string },
): Promise<{ contactId: string; redrafted: boolean; draft: DraftReply | null }> {
  const issue = await db.issue.findFirst({ where: { id: opts.issueId, workspaceId: opts.workspaceId }, include: { conversation: true } });
  if (!issue) throw notFound("Issue not found");
  if (issue.conversation.chatType === "group") {
    throw conflict("In a group everyone sees the reply, so the group decides what's shared. Link the group to a client instead.", "group_chat");
  }
  // The person who opened the issue is the one trust is decided for (see trust.ts).
  const first = await db.message.findFirst({
    where: { issueId: issue.id, workspaceId: opts.workspaceId, direction: "inbound", senderRef: { not: null } },
    orderBy: { sentAt: "asc" },
  });
  if (!first?.senderRef) throw conflict("This issue has no reporter to confirm", "no_reporter");
  const customerRef = opts.customerRef.trim();
  const now = new Date();

  return db.$transaction(async (tx) => {
    const key = { workspaceId_source_externalRef: { workspaceId: opts.workspaceId, source: issue.conversation.source, externalRef: first.senderRef! } };
    const existing = await tx.contact.findUnique({ where: key });
    if (existing?.role === "internal") throw conflict("This person is on your own team; they already get full answers.", "internal");
    const verified = { role: "end_customer" as const, customerRef, verifiedAt: now, verifiedByUserId: opts.userId };
    const contact = await tx.contact.upsert({
      where: key,
      create: { workspaceId: opts.workspaceId, source: issue.conversation.source, externalRef: first.senderRef!, displayName: first.senderName, ...verified },
      update: verified,
    });
    await audit(tx, {
      workspaceId: opts.workspaceId,
      actorType: "user",
      actorId: opts.userId,
      action: "contact.verified",
      targetType: "issue",
      targetId: issue.id,
      metadata: { contactId: contact.id, customerRef, via: "vouch" },
    });

    const pending = await tx.draftReply.findFirst({
      where: { issueId: issue.id, status: { in: ["draft", "send_failed"] }, ifVerifiedBody: { not: null } },
      orderBy: { createdAt: "desc" },
    });
    if (!pending) return { contactId: contact.id, redrafted: false, draft: null };
    const candidates = (pending.identityCandidates as IdentityCandidate[] | null) ?? [];
    // The held reply was written for the first candidate only.
    const matches = !!candidates[0] && same(candidates[0].customer_ref, customerRef);
    const swapped = await tx.draftReply.updateMany({
      where: { id: pending.id, status: { in: ["draft", "send_failed"] } },
      data: matches
        ? { body: pending.ifVerifiedBody!, originalBody: pending.ifVerifiedBody!, ifVerifiedBody: null, identityCandidates: Prisma.DbNull }
        : { ifVerifiedBody: null }, // written for someone else: it must never be used now
    });
    const redrafted = matches && swapped.count === 1;
    if (redrafted) {
      await audit(tx, {
        workspaceId: opts.workspaceId,
        actorType: "user",
        actorId: opts.userId,
        action: "draft.redrafted",
        targetType: "draft",
        targetId: pending.id,
        metadata: { customerRef },
      });
    }
    return { contactId: contact.id, redrafted, draft: await tx.draftReply.findUnique({ where: { id: pending.id } }) };
  });
}
