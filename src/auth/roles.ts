import type { Request } from "express";
import type { Role } from "@prisma/client";
import { forbidden } from "../lib/errors.js";
import { auth, type AuthContext } from "./middleware.js";

// Roles (Brainstorm §7). Reading is open to every member; changes need the capability below.

export type Capability =
  | "settings" // workspace settings
  | "members" // invites, roles, removing members
  | "integrations" // Telegram bots and group links, GitHub installations
  | "repos" // repositories, workflow checks, connection tests
  | "systems"
  | "reply" // edit, approve and send drafts
  | "triage" // resolve, reopen, set system or repo, join duplicates
  | "investigate" // start, cancel and retry investigations
  | "fix" // start fixes
  | "directory" // clients, people, chats, "who is this?"
  | "knowledge" // articles and playbooks
  | "audit"; // audit log export

export const ROLES: Role[] = ["owner", "admin", "agent", "developer", "viewer"];

const ALL: Capability[] = ["settings", "members", "integrations", "repos", "systems", "reply", "triage", "investigate", "fix", "directory", "knowledge", "audit"];

export const CAPABILITIES: Record<Role, Capability[]> = {
  owner: ALL,
  admin: ALL,
  agent: ["reply", "triage", "investigate", "directory", "knowledge"],
  developer: ["triage", "investigate", "fix", "repos", "systems", "knowledge"],
  viewer: [],
};

export const ROLE_LABEL: Record<Role, string> = { owner: "owner", admin: "admin", agent: "support agent", developer: "developer", viewer: "viewer" };

const ACTION: Record<Capability, string> = {
  settings: "change workspace settings",
  members: "manage members",
  integrations: "change integrations",
  repos: "change repositories",
  systems: "change systems",
  reply: "send replies",
  triage: "change issues",
  investigate: "run investigations",
  fix: "start fixes",
  directory: "change clients and people",
  knowledge: "change knowledge",
  audit: "export the audit log",
};

export const can = (role: Role, cap: Capability) => CAPABILITIES[role].includes(cap);

/** The signed-in member, if their role allows `cap`; otherwise 403 with a plain reason. */
export function requireCan(req: Request, cap: Capability): AuthContext {
  const a = auth(req);
  if (!can(a.role, cap)) throw forbidden(`A ${ROLE_LABEL[a.role]} can't ${ACTION[cap]}. Ask an owner or admin.`);
  return a;
}
