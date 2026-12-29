import type { Repository, System } from "@prisma/client";
import { z } from "zod";
import type { Db } from "../db.js";

// Systems (Brainstorm §3): one product made of several repos and databases. A system has a hub
// repo whose workflow runs its jobs. With hub access (the customer's own GitHub App, or a token,
// both stored only as secrets in their repo) one job reads every repo of the system; without it,
// investigations hand over from repo to repo.

export const MAX_CHAIN_HOPS = 3;

export const databaseEntry = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_]{0,30}$/, "lowercase letters, digits and _; starts with a letter"),
  description: z.string().trim().max(300).nullable().optional(),
});
export const databasesSchema = z.array(databaseEntry).max(10);

export const serviceMapSchema = z.object({
  edges: z
    .array(
      z.object({
        from: z.string().trim().min(1).max(100),
        to: z.string().trim().min(1).max(100),
        via: z.string().trim().max(200).nullable().optional(),
      }),
    )
    .max(200),
});
export type ServiceMap = z.infer<typeof serviceMapSchema>;
export type DatabaseEntry = z.infer<typeof databaseEntry>;

/** The GitHub secret that holds a named database's read-only URL. */
export const dbSecretName = (name: string) => `FIXLOOP_DB_${name.toUpperCase()}`;

/** Folder names from a VS Code .code-workspace file (JSON with comments and trailing commas). */
export function parseCodeWorkspace(text: string): string[] {
  const json = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'])\/\/.*$/gm, "$1")
    .replace(/,(\s*[}\]])/g, "$1");
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("That isn't a valid .code-workspace file");
  }
  const folders = (parsed as { folders?: Array<{ path?: unknown; name?: unknown }> }).folders;
  if (!Array.isArray(folders)) throw new Error("No folders in that .code-workspace file");
  const names = new Set<string>();
  for (const f of folders) {
    if (typeof f.path !== "string") continue;
    const last = f.path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop();
    if (last && last !== "." && last !== "..") names.add(last);
  }
  return [...names];
}

const norm = (s: string) => s.toLowerCase().replace(/[_.\s]+/g, "-");

/** Matches folder names to connected repos by repo name. */
export function matchRepos<R extends Pick<Repository, "id" | "fullName">>(names: string[], repos: R[]) {
  const byName = new Map(repos.map((r) => [norm(r.fullName.split("/")[1] ?? r.fullName), r]));
  const matched: R[] = [];
  const unmatched: string[] = [];
  for (const n of names) {
    const r = byName.get(norm(n));
    if (r && !matched.includes(r)) matched.push(r);
    else if (!r) unmatched.push(n);
  }
  return { matched, unmatched };
}

export function serializeSystem(s: System & { repositories: Array<Pick<Repository, "id" | "fullName" | "description" | "workflowStatus">> }) {
  const databases = (s.databases as DatabaseEntry[] | null) ?? [];
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    hubRepoId: s.hubRepoId,
    hubAccess: s.hubAccess,
    repositories: s.repositories.map((r) => ({ id: r.id, fullName: r.fullName, description: r.description, workflowStatus: r.workflowStatus })),
    databases: databases.map((d) => ({ name: d.name, description: d.description ?? null, secret: dbSecretName(d.name) })),
    serviceMap: (s.serviceMap as ServiceMap | null) ?? { edges: [] },
    createdAt: s.createdAt,
  };
}

/** The system an issue's investigation should use: the issue's own, or the workspace's only one. */
export async function systemForIssue(db: Db, workspaceId: string, systemId: string | null) {
  if (systemId) return db.system.findFirst({ where: { id: systemId, workspaceId } });
  const all = await db.system.findMany({ where: { workspaceId }, take: 2 });
  return all.length === 1 ? all[0]! : null;
}

/** What a job in this repo learns about its system (sent in the task payload). */
export async function systemPayload(db: Db, repositoryId: string) {
  const repo = await db.repository.findUnique({ where: { id: repositoryId }, include: { system: { include: { repositories: { where: { enabled: true } } } } } });
  const s = repo?.system;
  if (!s) return null;
  return {
    name: s.name,
    description: s.description,
    // True when the workflow has hub access: the Action clones the other repos below.
    hub: s.hubAccess !== "none",
    repositories: s.repositories
      .filter((r) => r.id !== repositoryId)
      .map((r) => ({ full_name: r.fullName, description: r.description, default_branch: r.defaultBranch })),
    service_map: (s.serviceMap as ServiceMap | null) ?? { edges: [] },
    databases: ((s.databases as DatabaseEntry[] | null) ?? []).map((d) => ({ name: d.name, description: d.description ?? null })),
  };
}

/**
 * Without hub access, an investigation that points at another repo of the same system hands over
 * to a follow-up investigation there (at most MAX_CHAIN_HOPS). Returns that repo, or null.
 */
export async function chainTarget(db: Db, task: { id: string; workspaceId: string; repositoryId: string; type: string; parentTaskId: string | null }, result: Record<string, unknown>) {
  if (task.type !== "investigate") return null;
  const target = typeof result.continue_in_repo === "string" ? result.continue_in_repo : null;
  if (!target) return null;
  const here = await db.repository.findUnique({ where: { id: task.repositoryId }, include: { system: true } });
  if (!here?.system || here.system.hubAccess !== "none") return null;
  const next = await db.repository.findFirst({
    where: { workspaceId: task.workspaceId, systemId: here.systemId, fullName: target, enabled: true, NOT: { id: here.id }, installation: { status: "active" } },
  });
  if (!next || next.workflowStatus === "missing") return null;
  // Count the hops already made.
  let hops = 0;
  let parentId = task.parentTaskId;
  while (parentId && hops < MAX_CHAIN_HOPS + 1) {
    const parent: { type: string; parentTaskId: string | null } | null = await db.task.findUnique({ where: { id: parentId }, select: { type: true, parentTaskId: true } });
    if (!parent || parent.type !== "investigate") break;
    hops += 1;
    parentId = parent.parentTaskId;
  }
  return hops < MAX_CHAIN_HOPS ? next : null;
}
