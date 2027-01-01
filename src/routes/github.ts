import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { signState, verifyState } from "../lib/crypto.js";
import { serializeTask } from "../tasks/service.js";
import { renderWorkflow } from "../setup/workflow-template.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { PRODUCT } from "../product.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { GitHubError } from "../integrations/github/client.js";
import { markInstallationRemoved, syncRepositories } from "../integrations/github/service.js";
import { CLAUDE_SECRETS, helperFileUrl, pickHome, startConnectionTest, startTestWhenReady } from "../setup/auto.js";
import { looksSealed, SAVABLE_SECRETS } from "../setup/secrets.js";
import { dbSetupStatus, startDbSetup } from "../setup/db-setup.js";
import { supabaseEnabled } from "../config.js";

const STATE_TTL_SECONDS = 15 * 60;

const callbackQuery = z.object({
  code: z.string().min(1).max(200).optional(),
  installation_id: z.string().regex(/^\d+$/).optional(),
  setup_action: z.enum(["install", "update", "request"]).optional(),
  state: z.string().min(1).max(2000).optional(),
});

const patchRepoBody = z
  .object({
    description: z.string().trim().max(300).nullable().optional(),
    isInvestigationHome: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export function serializeRepo(r: {
  id: string;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  description: string | null;
  descriptionSource?: string | null;
  language?: string | null;
  isInvestigationHome: boolean;
  enabled: boolean;
  workflowStatus: string;
  lastCheckedAt: Date | null;
  systemId?: string | null;
}) {
  return {
    id: r.id,
    fullName: r.fullName,
    defaultBranch: r.defaultBranch,
    private: r.private,
    description: r.description,
    descriptionSource: r.descriptionSource ?? null,
    language: r.language ?? null,
    isInvestigationHome: r.isInvestigationHome,
    enabled: r.enabled,
    workflowStatus: r.workflowStatus,
    lastCheckedAt: r.lastCheckedAt,
    systemId: r.systemId ?? null,
  };
}

export function githubRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, github, config } = deps;

  const appRedirect = (params: Record<string, string>) =>
    `${config.PUBLIC_APP_URL}/setup?${new URLSearchParams(params).toString()}`;

  // Browser redirect target after installing the App. Authenticated by the signed state
  // (bound to workspace + user) AND by GitHub OAuth proving the user can access the installation.
  r.get("/callback", async (req, res) => {
    const q = callbackQuery.safeParse(req.query);
    if (!q.success || !q.data.state) return res.redirect(appRedirect({ github: "error", reason: "bad_request" }));
    const state = verifyState<{ w: string; u: string }>(q.data.state);
    if (!state?.w || !state.u) return res.redirect(appRedirect({ github: "error", reason: "state_invalid" }));

    if (q.data.setup_action === "request") return res.redirect(appRedirect({ github: "requested" }));
    if (!q.data.code || !q.data.installation_id) {
      return res.redirect(appRedirect({ github: "error", reason: "missing_code" }));
    }
    const installationId = Number(q.data.installation_id);

    const membership = await db.membership.findFirst({ where: { userId: state.u, workspaceId: state.w } });
    if (!membership) return res.redirect(appRedirect({ github: "error", reason: "state_invalid" }));

    try {
      const userToken = await github.exchangeOAuthCode(q.data.code);
      const ids = await github.listUserInstallationIds(userToken);
      // userToken goes out of scope here; it is never stored.
      if (!ids.includes(installationId)) {
        logger.warn({ workspaceId: state.w }, "github callback: installation not accessible by user");
        return res.redirect(appRedirect({ github: "error", reason: "installation_not_yours" }));
      }
      const info = await github.getInstallation(installationId);

      const existing = await db.gitHubInstallation.findUnique({ where: { installationId: BigInt(installationId) } });
      if (existing && existing.workspaceId !== state.w && existing.status !== "removed") {
        return res.redirect(appRedirect({ github: "error", reason: "linked_elsewhere" }));
      }
      const row = await db.gitHubInstallation.upsert({
        where: { installationId: BigInt(installationId) },
        create: {
          workspaceId: state.w,
          installationId: BigInt(installationId),
          accountId: BigInt(info.account.id),
          accountLogin: info.account.login,
          accountType: info.account.type,
        },
        update: {
          workspaceId: state.w,
          accountId: BigInt(info.account.id),
          accountLogin: info.account.login,
          accountType: info.account.type,
          status: "active",
        },
      });
      await syncRepositories(db, github, row.id);
      await audit(db, {
        workspaceId: state.w,
        actorType: "user",
        actorId: state.u,
        action: "integration.github.connected",
        targetType: "github_installation",
        targetId: row.id,
        metadata: { account: info.account.login },
      });
      return res.redirect(appRedirect({ github: "connected" }));
    } catch (err) {
      logger.warn({ err: { message: (err as Error).message } }, "github callback failed");
      return res.redirect(appRedirect({ github: "error", reason: err instanceof GitHubError ? "github_error" : "internal" }));
    }
  });

  // Everything below requires a session.
  r.use(requireAuth(db));

  r.get("/install-url", async (req, res) => {
    const a = auth(req);
    const state = signState({ w: a.workspaceId, u: a.userId }, STATE_TTL_SECONDS);
    res.json({ url: `https://github.com/apps/${config.GITHUB_APP_SLUG}/installations/new?state=${encodeURIComponent(state)}` });
  });

  r.get("/repositories", async (req, res) => {
    const a = auth(req);
    const repos = await db.repository.findMany({
      where: { workspaceId: a.workspaceId, installation: { status: { not: "removed" } } },
      orderBy: { fullName: "asc" },
    });
    const template = renderWorkflow(config.PUBLIC_API_URL, config.ACTION_REF);
    // When no main app is set and two repos look equally likely, the wizard asks between them.
    const enabled = repos.filter((x) => x.enabled);
    const pick = enabled.some((x) => x.isInvestigationHome) ? null : pickHome(enabled);
    res.json({
      repositories: repos.map((x) => ({ ...serializeRepo(x), helperFileUrl: helperFileUrl(x.fullName, x.defaultBranch, template) })),
      homeCandidates: pick && "tied" in pick ? pick.tied.map((x) => x.id) : [],
      workflowFile: `.github/workflows/${PRODUCT.workflowFile}`,
      workflowTemplate: template,
    });
  });

  r.patch("/repositories/:id", async (req, res) => {
    const a = requireCan(req, "repos");
    const body = patchRepoBody.parse(req.body);
    const repo = await db.repository.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!repo) throw notFound();
    if (body.isInvestigationHome && (body.enabled === false || (!repo.enabled && body.enabled !== true))) {
      throw badRequest("A disabled repository cannot be the investigation home");
    }
    const updated = await db.$transaction(async (tx) => {
      if (body.isInvestigationHome) {
        // Only one investigation home per workspace.
        await tx.repository.updateMany({
          where: { workspaceId: a.workspaceId, isInvestigationHome: true, NOT: { id: repo.id } },
          data: { isInvestigationHome: false },
        });
      }
      return tx.repository.update({
        where: { id: repo.id },
        data: {
          ...body,
          ...(body.description !== undefined ? { descriptionSource: body.description ? "user" : null } : {}),
          ...(body.enabled === false ? { isInvestigationHome: false } : {}),
        },
      });
    });
    await audit(db, {
      workspaceId: a.workspaceId,
      actorType: "user",
      actorId: a.userId,
      action: "repository.updated",
      targetType: "repository",
      targetId: repo.id,
      metadata: { fields: Object.keys(body) },
    });
    res.json({ repository: serializeRepo(updated) });
  });

  r.post("/repositories/:id/check", async (req, res) => {
    const a = requireCan(req, "repos");
    const repo = await db.repository.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId, installation: { status: "active" } },
      include: { installation: true },
    });
    if (!repo) throw notFound();
    let status: "present" | "missing";
    try {
      status = await github.getWorkflowStatus(Number(repo.installation.installationId), repo.fullName, PRODUCT.workflowFile);
    } catch (err) {
      throw new HttpError(502, "github_error", `Could not check the workflow: ${(err as Error).message}`);
    }
    const updated = await db.repository.update({
      where: { id: repo.id },
      data: { workflowStatus: status, lastCheckedAt: new Date() },
    });
    res.json({ repository: serializeRepo(updated) });
  });

  // Connection test (Plan §5.1 step 8): a tiny task that proves OIDC, the Anthropic key and the DB secret work.
  r.post("/repositories/:id/test", async (req, res) => {
    const a = requireCan(req, "repos");
    const repo = await db.repository.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!repo) throw notFound();
    // One at a time: the Setup page may already have started one by itself (the CLI asks too).
    const running = await db.task.findFirst({ where: { repositoryId: repo.id, type: "connection_test", state: { in: ["created", "dispatched", "running"] } }, orderBy: { createdAt: "desc" } });
    if (running) {
      res.status(200).json({ task: serializeTask(running) });
      return;
    }
    const dispatched = await startConnectionTest(deps, repo, { type: "user", id: a.userId });
    res.status(201).json({ task: serializeTask(dispatched) });
  });

  // ---- Save to GitHub from the browser (Easy-Setup-Plan §4.2) ----

  async function repoWithInstall(workspaceId: string, id: string) {
    const repo = await db.repository.findFirst({ where: { id, workspaceId, enabled: true, installation: { status: "active" } }, include: { installation: true } });
    if (!repo) throw notFound();
    return repo;
  }

  // The public key to seal with, and which of our secrets are already saved. Without the
  // optional Secrets permission this says so, and the page links to GitHub's own secret page.
  r.get("/repositories/:id/secrets", async (req, res) => {
    const a = requireCan(req, "repos");
    const repo = await repoWithInstall(a.workspaceId, String(req.params.id));
    const inst = Number(repo.installation.installationId);
    try {
      const [publicKey, names] = await Promise.all([github.getSecretsPublicKey(inst, repo.fullName), github.listSecretNames(inst, repo.fullName)]);
      res.json({ canWrite: true, publicKey, saved: names.filter((n) => (SAVABLE_SECRETS as readonly string[]).includes(n)), dbSetup: await dbSetupStatus(deps, repo.id), supabase: supabaseEnabled(config) });
    } catch (err) {
      if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) {
        res.json({ canWrite: false, publicKey: null, saved: null, dbSetup: await dbSetupStatus(deps, repo.id), supabase: supabaseEnabled(config), secretsPageUrl: `https://github.com/${repo.fullName}/settings/secrets/actions/new` });
        return;
      }
      throw err;
    }
  });

  // Relays a value the browser already sealed. Anything that doesn't look sealed is refused, and
  // the body is never logged or stored.
  r.put("/repositories/:id/secrets/:name", async (req, res) => {
    const a = requireCan(req, "repos");
    const name = String(req.params.name);
    if (!(SAVABLE_SECRETS as readonly string[]).includes(name)) throw badRequest("That secret name can't be saved from here", "secret_name_not_allowed");
    const body = z.object({ encryptedValue: z.string().min(1).max(70_000), keyId: z.string().min(1).max(100) }).strict().safeParse(req.body);
    if (!body.success || !looksSealed(body.data.encryptedValue)) throw badRequest("Only values locked in your browser can be saved. Reload the page and try again.", "not_sealed");
    const repo = await repoWithInstall(a.workspaceId, String(req.params.id));
    try {
      await github.putSecret(Number(repo.installation.installationId), repo.fullName, name, body.data.encryptedValue, body.data.keyId);
    } catch (err) {
      if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) throw new HttpError(409, "secrets_permission_missing", "GitHub didn't allow saving secrets. Add it on GitHub's secret page instead.");
      if (err instanceof GitHubError && err.status === 422) throw badRequest("GitHub refused the value. Reload the page and try again.", "secret_rejected");
      throw err;
    }
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "github.secret_saved", targetType: "repository", targetId: repo.id, metadata: { name } });
    const testStarted = (CLAUDE_SECRETS as readonly string[]).includes(name) ? await startTestWhenReady(deps, repo, { claudeSaved: true, actor: { type: "user", id: a.userId } }) : false;
    res.json({ ok: true, name, testStarted });
  });

  // Database without SQL: after the owner URL is saved (sealed), a job in the customer's runner
  // makes a read-only login; we relay its sealed URL and delete the owner secret.
  r.post("/repositories/:id/db-setup", async (req, res) => {
    const a = requireCan(req, "repos");
    const body = z.object({ schemas: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/)).min(1).max(20).optional() }).strict().parse(req.body ?? {});
    const repo = await repoWithInstall(a.workspaceId, String(req.params.id));
    const task = await startDbSetup(deps, repo, { type: "user", id: a.userId }, body.schemas);
    res.status(202).json({ task: serializeTask(task), dbSetup: await dbSetupStatus(deps, repo.id), supabase: supabaseEnabled(config) });
  });

  r.post("/installations/:id/sync", async (req, res) => {
    const a = requireCan(req, "repos");
    const inst = await db.gitHubInstallation.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId, status: "active" },
    });
    if (!inst) throw notFound();
    const count = await syncRepositories(db, github, inst.id);
    res.json({ ok: true, repositories: count });
  });

  r.delete("/installations/:id", async (req, res) => {
    const a = requireCan(req, "integrations");
    const inst = await db.gitHubInstallation.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId, status: { not: "removed" } },
    });
    if (!inst) throw notFound();
    try {
      await github.deleteInstallation(Number(inst.installationId));
    } catch (err) {
      // 404 = already uninstalled on GitHub; anything else is reported but we still disconnect locally.
      if (!(err instanceof GitHubError && err.status === 404)) {
        logger.warn({ err: { message: (err as Error).message } }, "github deleteInstallation failed");
      }
    }
    await markInstallationRemoved(db, inst.id, { type: "user", id: a.userId });
    res.json({ ok: true });
  });

  return r;
}
