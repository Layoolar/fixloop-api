import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { randomToken } from "../lib/crypto.js";
import { PRODUCT } from "../product.js";

// "See it with demo data" (Checklist phase 27): two sample conversations with suggested answers,
// marked as demo (source "demo"). Approving a demo answer sends nothing; "Remove demo data" deletes them.

export const DEMO_SOURCE = "demo";

const SAMPLES = [
  {
    name: "Ada (demo)",
    messages: ["Hi, I paid for order 1042 on Monday but it still says pending. Where is it?"],
    summary: "Order 1042 paid but still shows pending",
    category: "question",
    severity: "medium",
    origin: "investigation",
    draft:
      "Hi Ada, thanks for your patience. Your payment for order 1042 went through on Monday, but our system didn't mark the order as paid, so it was stuck. We've fixed it and the order ships today; you'll get the tracking link by email.",
    teamNote: `Demo of a finished investigation: ${PRODUCT.name} read the orders table (read-only) and found the payment with no status update. It suggested a code fix for the missed payment webhook.`,
  },
  {
    name: "Tunde (demo)",
    messages: ["How do I change the email on my account?"],
    summary: "How to change the account email",
    category: "question",
    severity: "low",
    origin: "quick",
    draft: "Hi Tunde! Go to Settings → Profile, type the new email and press Save. We'll send a link to the new address to confirm it.",
    teamNote: "Demo of a quick answer written from your Knowledge, in seconds, without GitHub.",
  },
];

export async function createDemo(db: Db, workspaceId: string, userId: string): Promise<{ issues: string[] }> {
  const existing = await db.issue.findMany({ where: { workspaceId, conversation: { source: DEMO_SOURCE } }, select: { id: true } });
  if (existing.length) return { issues: existing.map((i) => i.id) };
  const issues: string[] = [];
  const now = Date.now();
  for (const [i, s] of SAMPLES.entries()) {
    const sentAt = new Date(now - (SAMPLES.length - i) * 60_000);
    const conv = await db.conversation.create({
      data: { workspaceId, source: DEMO_SOURCE, externalChatId: `demo-${randomToken(8)}`, endUserName: s.name, endUserRef: `demo-${i + 1}`, lastMessageAt: sentAt, lastInboundAt: sentAt },
    });
    const issue = await db.issue.create({
      data: { workspaceId, conversationId: conv.id, summary: s.summary, category: s.category, severity: s.severity, status: "awaiting_approval", triageStatus: "ok" },
    });
    for (const text of s.messages) {
      await db.message.create({ data: { workspaceId, conversationId: conv.id, issueId: issue.id, direction: "inbound", text, senderName: s.name, sentAt, idempotencyKey: `demo:${issue.id}:${randomToken(6)}` } });
    }
    await db.draftReply.create({ data: { workspaceId, issueId: issue.id, body: s.draft, originalBody: s.draft, origin: s.origin, teamNote: s.teamNote } });
    issues.push(issue.id);
  }
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "demo.created", targetType: "workspace", targetId: workspaceId, metadata: { issues: issues.length } });
  return { issues };
}

export async function removeDemo(db: Db, workspaceId: string, userId: string): Promise<number> {
  const removed = await db.conversation.deleteMany({ where: { workspaceId, source: DEMO_SOURCE } });
  if (removed.count) await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "demo.removed", targetType: "workspace", targetId: workspaceId, metadata: { conversations: removed.count } });
  return removed.count;
}
