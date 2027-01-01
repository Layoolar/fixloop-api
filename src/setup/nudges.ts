import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { logger } from "../lib/logger.js";
import { PRODUCT } from "../product.js";
import { setupStatus } from "./status.js";

// Setup nudges (Checklist phase 27): at most two short emails to the workspace owner, each with a
// link back to the exact open step. First after a day without going live, second three days later
// if setup still isn't finished. Nothing is sent without an email sender configured.

export interface EmailSender {
  send(msg: { to: string; subject: string; text: string }): Promise<void>;
}

export function createResendEmail(opts: { apiKey: string; from: string }): EmailSender {
  return {
    async send({ to, subject, text }) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from: opts.from, to: [to], subject, text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Resend answered ${res.status}`);
    },
  };
}

const DAY = 24 * 3600_000;
export const NUDGE_AFTER_MS = [DAY, 3 * DAY] as const;

const STEP_WORDS: Record<string, string> = {
  telegram: "choose where customers message you",
  knowledge: `teach ${PRODUCT.name} about your product`,
  try_it: "send a test message",
  github: "connect GitHub",
  repositories: "pick your app's code",
  workflow: `add ${PRODUCT.name}'s helper`,
  connection_test: "run the final check",
};

export async function sendNudges(deps: Pick<AppDeps, "db" | "config" | "email">, now = new Date()): Promise<number> {
  const { db, config, email } = deps;
  if (!email) return 0;
  const candidates = await db.workspace.findMany({
    where: {
      nudgesSent: { lt: 2 },
      createdAt: { lt: new Date(now.getTime() - NUDGE_AFTER_MS[0]), gt: new Date(now.getTime() - 30 * DAY) },
      OR: [{ nudgesSent: 0 }, { lastNudgeAt: { lt: new Date(now.getTime() - NUDGE_AFTER_MS[1]) } }],
    },
    select: { id: true, name: true, nudgesSent: true, memberships: { where: { role: "owner" }, select: { user: { select: { email: true } } }, take: 1 } },
    take: 50,
  });
  let sent = 0;
  for (const ws of candidates) {
    const to = ws.memberships[0]?.user.email;
    if (!to) continue;
    const status = await setupStatus(db, ws.id);
    // First nudge only while not live; second only while setup isn't finished.
    if (ws.nudgesSent === 0 ? status.live : status.complete) continue;
    const open = status.steps.find((s) => s.state !== "done");
    if (!open) continue;
    const link = `${config.PUBLIC_APP_URL}/setup?step=${open.key}`;
    const subject = ws.nudgesSent === 0 ? `Your ${PRODUCT.name} setup: one step left to go live` : `Finish connecting ${PRODUCT.name} to your app`;
    const text = [
      "Hi,",
      "",
      `Next step for ${ws.name}: ${STEP_WORDS[open.key] ?? open.key}.`,
      open.state === "action_needed" && open.why ? `It got stuck: ${open.why}` : "",
      "",
      `Continue here: ${link}`,
      "",
      `This is reminder ${ws.nudgesSent + 1} of 2. We won't send more.`,
      `${PRODUCT.name}`,
    ]
      .filter((l, i, a) => l !== "" || a[i - 1] !== "")
      .join("\n");
    // Claim first, so two servers never send the same reminder twice.
    const claimed = await db.workspace.updateMany({ where: { id: ws.id, nudgesSent: ws.nudgesSent }, data: { nudgesSent: ws.nudgesSent + 1, lastNudgeAt: now } });
    if (!claimed.count) continue;
    try {
      await email.send({ to, subject, text });
      sent += 1;
      await audit(db, { workspaceId: ws.id, actorType: "system", action: "setup.nudged", targetType: "workspace", targetId: ws.id, metadata: { n: ws.nudgesSent + 1, step: open.key } });
    } catch (err) {
      logger.warn({ err: { message: (err as Error).message } }, "setup nudge failed");
    }
  }
  return sent;
}
