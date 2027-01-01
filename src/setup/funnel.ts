import type { Db } from "../db.js";
import type { SetupStep } from "./status.js";

// The setup funnel (Easy-Setup-Plan §5, Checklist phase 27): the first time each step is started,
// finished or failed, per workspace. Step names and times only: no names, emails or messages.

export const TARGETS = { firstDraftRate: 0.7, firstDraftMedianMinutes: 5, level2MedianMinutes: 5 } as const;

/** Called with each fresh setup status. Only first occurrences are kept. */
export async function recordSetupEvents(db: Db, workspaceId: string, steps: SetupStep[]): Promise<void> {
  const rows: Array<{ workspaceId: string; step: string; kind: string }> = [];
  const firstOpen = steps.find((s) => s.state !== "done");
  for (const s of steps) {
    if (s.state === "done" || s.state === "action_needed" || s === firstOpen) rows.push({ workspaceId, step: s.key, kind: "started" });
    if (s.state === "done") rows.push({ workspaceId, step: s.key, kind: "finished" });
    if (s.state === "action_needed") rows.push({ workspaceId, step: s.key, kind: "failed" });
  }
  if (rows.length) await db.setupEvent.createMany({ data: rows, skipDuplicates: true });
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const minutes = (a: Date, b: Date) => Math.max(0, (b.getTime() - a.getTime()) / 60_000);
const round = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

export const STEP_ORDER = ["telegram", "knowledge", "try_it", "github", "repositories", "workflow", "connection_test"] as const;

/** Drop-off and time per step for workspaces that signed up in the last `days` days. */
export async function funnelReport(db: Db, now = new Date(), days = 30) {
  const since = new Date(now.getTime() - days * 24 * 3600_000);
  const workspaces = await db.workspace.findMany({ where: { createdAt: { gte: since } }, select: { id: true, createdAt: true } });
  const ids = workspaces.map((w) => w.id);
  const created = new Map(workspaces.map((w) => [w.id, w.createdAt]));
  const events = ids.length ? await db.setupEvent.findMany({ where: { workspaceId: { in: ids } }, select: { workspaceId: true, step: true, kind: true, createdAt: true } }) : [];
  const at = (ws: string, step: string, kind: string) => events.find((e) => e.workspaceId === ws && e.step === step && e.kind === kind)?.createdAt;

  const steps = STEP_ORDER.map((step) => {
    const started = events.filter((e) => e.step === step && e.kind === "started");
    const finished = events.filter((e) => e.step === step && e.kind === "finished");
    const failed = events.filter((e) => e.step === step && e.kind === "failed");
    const times = finished.map((f) => {
      const s = at(f.workspaceId, step, "started") ?? created.get(f.workspaceId)!;
      return minutes(s, f.createdAt);
    });
    return {
      step,
      started: started.length,
      finished: finished.length,
      failed: failed.length,
      finishRate: started.length ? round(finished.length / started.length) : null,
      medianMinutes: round(median(times)),
    };
  });

  // First draft: the first suggested answer in a real conversation (demo data doesn't count).
  const drafts = ids.length
    ? await db.draftReply.groupBy({ by: ["workspaceId"], where: { workspaceId: { in: ids }, issue: { conversation: { source: { not: "demo" } } } }, _min: { createdAt: true } })
    : [];
  const toDraft = drafts.filter((d) => d._min.createdAt).map((d) => minutes(created.get(d.workspaceId)!, d._min.createdAt!));
  const level2 = ids
    .map((ws) => {
      const s = at(ws, "github", "started");
      const f = at(ws, "connection_test", "finished");
      return s && f ? minutes(s, f) : null;
    })
    .filter((n): n is number => n !== null);

  return {
    days,
    signups: ids.length,
    firstDraft: { reached: toDraft.length, rate: ids.length ? round(toDraft.length / ids.length) : null, medianMinutes: round(median(toDraft)) },
    level2: { finished: level2.length, medianMinutes: round(median(level2)) },
    steps,
    targets: TARGETS,
  };
}
