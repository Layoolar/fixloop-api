import cookieParser from "cookie-parser";
import express from "express";
import type { AppDeps } from "./deps.js";
import { errorHandler, notFound } from "./lib/errors.js";
import { PRODUCT } from "./product.js";
import { authRoutes, meRoutes } from "./routes/auth.js";
import { workspaceRoutes } from "./routes/workspace.js";
import { integrationRoutes } from "./routes/integrations.js";
import { telegramWebhookRoutes } from "./routes/webhooks-telegram.js";
import { githubRoutes } from "./routes/github.js";
import { githubWebhookRoutes } from "./routes/webhooks-github.js";
import { taskRoutes } from "./routes/tasks.js";
import { issueRoutes } from "./routes/issues.js";
import { draftRoutes } from "./routes/drafts.js";
import { agentRoutes } from "./routes/agent.js";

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

  app.use(
    express.json({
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

  app.use("/api/auth", authRoutes(deps));
  app.use("/api/me", meRoutes(deps));
  app.use("/api/workspace", workspaceRoutes(deps));
  app.use("/api/integrations", integrationRoutes(deps));
  app.use("/api/webhooks/telegram", telegramWebhookRoutes(deps));
  app.use("/api/github", githubRoutes(deps));
  app.use("/api/webhooks/github", githubWebhookRoutes(deps));
  app.use("/api/tasks", taskRoutes(deps));
  app.use("/api/issues", issueRoutes(deps));
  app.use("/api/drafts", draftRoutes(deps));
  app.use("/api/agent", agentRoutes(deps));

  app.use((_req, _res) => {
    throw notFound("Route not found");
  });
  app.use(errorHandler);
  return app;
}
