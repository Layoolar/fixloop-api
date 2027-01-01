import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { renderWorkflow } from "../setup/workflow-template.js";
import { databasesSchema, matchRepos, parseCodeWorkspace, serializeSystem, serviceMapSchema, type DatabaseEntry } from "../systems/service.js";
import { PRODUCT } from "../product.js";

const ids = z.array(z.string().min(1).max(64)).max(100);
const createBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(500).nullable().optional(),
    repositoryIds: ids.optional(),
    hubRepoId: z.string().max(64).nullable().optional(),
  })
  .strict();
const patchBody = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    repositoryIds: ids.optional(),
    hubRepoId: z.string().max(64).nullable().optional(),
    hubAccess: z.enum(["none", "github_app", "token"]).optional(),
    databases: databasesSchema.optional(),
    serviceMap: serviceMapSchema.optional(),
  })
  .strict();
const importBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    codeWorkspace: z.string().max(200_000).optional(),
    topic: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,49}$/)
      .optional(),
  })
  .strict()
  .refine((b) => !!b.codeWorkspace !== !!b.topic, "Give a .code-workspace file or a GitHub topic");

const withRepos = { repositories: { orderBy: { fullName: "asc" as const } } };

/** Systems: groups of repos with their databases and service map (Brainstorm §3). */
export function systemRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, github, config } = deps;
  r.use(requireAuth(db));

  async function load(workspaceId: string, id: string) {
    const s = await db.system.findFirst({ where: { id, workspaceId }, include: withRepos });
    if (!s) throw notFound("System not found");
    return s;
  }

  /** Puts exactly these repos in the system. Repos of other workspaces are refused. */
  async function setRepos(workspaceId: string, systemId: string, repositoryIds: string[]) {
    const repos = await db.repository.findMany({ where: { id: { in: repositoryIds }, workspaceId } });
    if (repos.length !== new Set(repositoryIds).size) throw badRequest("Unknown repository");
    await db.$transaction([
      db.repository.updateMany({ where: { workspaceId, systemId, id: { notIn: repositoryIds } }, data: { systemId: null } }),
      db.repository.updateMany({ where: { workspaceId, id: { in: repositoryIds } }, data: { systemId } }),
    ]);
  }

  async function checkHub(workspaceId: string, systemId: string, hubRepoId: string | null | undefined) {
    if (!hubRepoId) return;
    const repo = await db.repository.findFirst({ where: { id: hubRepoId, workspaceId, systemId } });
    if (!repo) throw badRequest("The hub repo must be one of the system's repos");
  }

  r.get("/", async (req, res) => {
    const a = auth(req);
    const systems = await db.system.findMany({ where: { workspaceId: a.workspaceId }, include: withRepos, orderBy: { name: "asc" } });
    res.json({ systems: systems.map(serializeSystem) });
  });

  r.post("/", async (req, res) => {
    const a = requireCan(req, "systems");
    const body = createBody.parse(req.body);
    let system;
    try {
      system = await db.system.create({ data: { workspaceId: a.workspaceId, name: body.name, description: body.description ?? null } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("A system with that name already exists", "duplicate");
      throw err;
    }
    if (body.repositoryIds) await setRepos(a.workspaceId, system.id, body.repositoryIds);
    if (body.hubRepoId) {
      await checkHub(a.workspaceId, system.id, body.hubRepoId);
      await db.system.update({ where: { id: system.id }, data: { hubRepoId: body.hubRepoId } });
    }
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "system.created", targetType: "system", targetId: system.id });
    res.status(201).json({ system: serializeSystem(await load(a.workspaceId, system.id)) });
  });

  // From a VS Code .code-workspace file (folder names) or a GitHub topic on the repos.
  r.post("/import", async (req, res) => {
    const a = requireCan(req, "systems");
    const body = importBody.parse(req.body);
    const repos = await db.repository.findMany({ where: { workspaceId: a.workspaceId }, include: { installation: true } });
    let matched: typeof repos = [];
    let unmatched: string[] = [];
    if (body.codeWorkspace) {
      let names: string[];
      try {
        names = parseCodeWorkspace(body.codeWorkspace);
      } catch (err) {
        throw badRequest((err as Error).message, "invalid_code_workspace");
      }
      ({ matched, unmatched } = matchRepos(names, repos));
    } else {
      const tagged = new Set<string>();
      const installations = [...new Map(repos.map((r) => [r.installation.id, r.installation])).values()].filter((i) => i.status === "active");
      for (const inst of installations) {
        for (const gr of await github.listInstallationRepos(Number(inst.installationId))) {
          if (gr.topics?.includes(body.topic!)) tagged.add(gr.fullName);
        }
      }
      matched = repos.filter((r) => tagged.has(r.fullName));
    }
    if (!matched.length) throw badRequest(`None of those repos are connected to ${PRODUCT.name} yet`, "no_matching_repos");
    let system;
    try {
      system = await db.system.create({ data: { workspaceId: a.workspaceId, name: body.name } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("A system with that name already exists", "duplicate");
      throw err;
    }
    await setRepos(a.workspaceId, system.id, matched.map((m) => m.id));
    // The workspace's investigation home is the natural hub when it's in the system.
    const home = matched.find((m) => m.isInvestigationHome);
    if (home) await db.system.update({ where: { id: system.id }, data: { hubRepoId: home.id } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "system.imported", targetType: "system", targetId: system.id, metadata: { via: body.codeWorkspace ? "code_workspace" : "topic", repos: matched.length } });
    res.status(201).json({ system: serializeSystem(await load(a.workspaceId, system.id)), unmatched });
  });

  r.get("/:id", async (req, res) => {
    const a = auth(req);
    const s = await load(a.workspaceId, String(req.params.id));
    const databases = ((s.databases as DatabaseEntry[] | null) ?? []).map((d) => d.name);
    res.json({ system: serializeSystem(s), workflowTemplate: renderWorkflow(config.PUBLIC_API_URL, config.ACTION_REF, { databases }) });
  });

  r.patch("/:id", async (req, res) => {
    const a = requireCan(req, "systems");
    const body = patchBody.parse(req.body);
    const s = await load(a.workspaceId, String(req.params.id));
    if (body.databases && new Set(body.databases.map((d) => d.name)).size !== body.databases.length) throw badRequest("Database names must be different");
    if (body.repositoryIds) await setRepos(a.workspaceId, s.id, body.repositoryIds);
    const hubRepoId = body.hubRepoId !== undefined ? body.hubRepoId : s.hubRepoId;
    // A hub repo that left the system stops being the hub.
    const stillThere = hubRepoId ? await db.repository.count({ where: { id: hubRepoId, systemId: s.id } }) : 0;
    if (body.hubRepoId) await checkHub(a.workspaceId, s.id, body.hubRepoId);
    try {
      await db.system.update({
        where: { id: s.id },
        data: {
          ...(body.name ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          hubRepoId: stillThere ? hubRepoId : null,
          ...(body.hubAccess ? { hubAccess: body.hubAccess } : {}),
          ...(body.databases ? { databases: body.databases } : {}),
          ...(body.serviceMap ? { serviceMap: body.serviceMap } : {}),
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("A system with that name already exists", "duplicate");
      throw err;
    }
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "system.updated", targetType: "system", targetId: s.id, metadata: { fields: Object.keys(body) } });
    res.json({ system: serializeSystem(await load(a.workspaceId, s.id)) });
  });

  r.delete("/:id", async (req, res) => {
    const a = requireCan(req, "systems");
    const s = await load(a.workspaceId, String(req.params.id));
    await db.$transaction([
      db.repository.updateMany({ where: { systemId: s.id }, data: { systemId: null } }),
      db.issue.updateMany({ where: { systemId: s.id }, data: { systemId: null } }),
      db.system.delete({ where: { id: s.id } }),
    ]);
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "system.deleted", targetType: "system", targetId: s.id });
    res.json({ ok: true });
  });

  return r;
}
