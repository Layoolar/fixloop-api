import cookieParser from "cookie-parser";
import express from "express";
import type { AppDeps } from "./deps.js";
import { sha256 } from "./lib/crypto.js";
import { errorHandler, notFound } from "./lib/errors.js";
import { RateLimiter, rateLimit } from "./lib/rate-limit.js";
import { PRODUCT } from "./product.js";
import { authRoutes, meRoutes } from "./routes/auth.js";
import { workspaceRoutes } from "./routes/workspace.js";
import { progressRoutes } from "./routes/progress.js";
import { integrationRoutes } from "./routes/integrations.js";
import { telegramWebhookRoutes } from "./routes/webhooks-telegram.js";
import { githubRoutes } from "./routes/github.js";
import { githubWebhookRoutes } from "./routes/webhooks-github.js";
import { taskRoutes } from "./routes/tasks.js";
import { issueRoutes } from "./routes/issues.js";
import { peopleRoutes } from "./routes/people.js";
import { systemRoutes } from "./routes/systems.js";
import { knowledgeRoutes, metricsRoutes } from "./routes/knowledge.js";
import { cliRoutes } from "./routes/cli.js";
import { draftRoutes } from "./routes/drafts.js";
import { agentRoutes } from "./routes/agent.js";
import { connectionRoutes } from "./routes/connections.js";
import { supabaseRoutes } from "./routes/supabase.js";
import { pluginRoutes, shopRoutes } from "./routes/shops.js";
import { chatRoutes, chatScriptRoute } from "./routes/chat.js";
import { internalRoutes } from "./routes/internal.js";
import { proxyModelCall } from "./trial/claude.js";
import { channelWebhookRoutes } from "./routes/webhooks-channels.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Exact request bytes, kept for webhook signature checks. */
      rawBody?: Buffer;
    }
  }
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  // Prisma returns BigInt for GitHub ids; JSON.stringify cannot handle BigInt natively.
  app.set("json replacer", (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value));

  // Trial Claude proxy: large request bodies pass through as bytes, before the JSON parser.
  app.use("/api/model", express.raw({ type: () => true, limit: "32mb" }), async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ type: "error", error: { type: "invalid_request_error", message: "POST only" } });
      return;
    }
    await proxyModelCall(deps, req, res);
  });

  app.use(
    express.json({
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    }),
  );
  // Slack sends button presses as a form; the exact bytes are kept for its signature check.
  app.use(
    express.urlencoded({
      extended: false,
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    }),
  );
  app.use(cookieParser());

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: `${PRODUCT.slug}-api` });
  });

  // Rate limits (Plan §15). Keys are an IP, a lowercase email or a token hash, never a raw secret.
  const limiter = deps.rateLimiter ?? new RateLimiter();
  const on = deps.config.RATE_LIMIT_ENABLED;
  const MIN = 60_000;
  const bearerHash = (req: express.Request) => {
    const h = req.headers.authorization;
    return typeof h === "string" && h.length > 10 ? sha256(h).slice(0, 32) : undefined;
  };
  app.use("/api", rateLimit(limiter, on, { name: "api", max: 600, windowMs: MIN }));
  app.use(
    "/api/auth",
    rateLimit(
      limiter,
      on,
      { name: "auth", max: 30, windowMs: MIN },
      {
        name: "login-email",
        max: 10,
        windowMs: 15 * MIN,
        perIp: false,
        key: (req) => (req.path === "/login" && typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : undefined),
      },
    ),
  );
  // Device sign-in: unauthenticated and pollable, so it gets its own tighter per-IP limit.
  app.use("/api/cli", rateLimit(limiter, on, { name: "cli", max: 60, windowMs: MIN }));
  // The plugin trades its one-time code here without a signature, so guesses are kept slow.
  app.use("/api/plugin/exchange", rateLimit(limiter, on, { name: "shop-exchange", max: 20, windowMs: MIN }));
  app.use("/api/webhooks", rateLimit(limiter, on, { name: "webhooks", max: 1200, windowMs: MIN }));
  // GitHub-hosted runners share IP ranges across customers, so runner calls count per token.
  app.use("/api/agent", rateLimit(limiter, on, { name: "agent", max: 240, windowMs: MIN, perIp: false, key: bearerHash }));

  app.use("/api/auth", authRoutes(deps));
  app.use("/api/me", meRoutes(deps));
  app.use("/api/workspace", workspaceRoutes(deps));
  app.use("/api/progress", progressRoutes(deps));
  app.use("/api/integrations", integrationRoutes(deps));
  app.use("/api/webhooks/telegram", telegramWebhookRoutes(deps));
  app.use("/api/webhooks", channelWebhookRoutes(deps));
  app.use("/api/connections", connectionRoutes(deps));
  app.use("/api/supabase", supabaseRoutes(deps));
  app.use("/api/shops", shopRoutes(deps));
  app.use("/api/plugin", pluginRoutes(deps));
  // The chat box on shops' websites.
  app.get("/chat/v1.js", chatScriptRoute);
  app.use("/api/chat", chatRoutes(deps, limiter));
  app.use("/api/internal", internalRoutes(deps));
  app.use("/api/github", githubRoutes(deps));
  app.use("/api/webhooks/github", githubWebhookRoutes(deps));
  app.use("/api/tasks", taskRoutes(deps));
  app.use("/api/issues", issueRoutes(deps));
  app.use("/api/directory", peopleRoutes(deps));
  app.use("/api/cli", cliRoutes(deps));
  app.use("/api/drafts", draftRoutes(deps));
  app.use("/api/systems", systemRoutes(deps));
  app.use("/api/knowledge", knowledgeRoutes(deps));
  app.use("/api/metrics", metricsRoutes(deps));
  app.use("/api/agent", agentRoutes(deps));

  app.use((_req, _res) => {
    throw notFound("Route not found");
  });
  app.use(errorHandler);
  return app;
}
