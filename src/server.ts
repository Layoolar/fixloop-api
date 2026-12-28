import "dotenv/config";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { logger } from "./lib/logger.js";
import { refreshOwnWebhooks, registerSharedWebhook } from "./integrations/telegram/shared.js";
import { buildDeps, startSweeper } from "./runtime.js";

function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // Refuse to start with missing or malformed configuration.
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
  const deps = buildDeps(config);
  const app = createApp(deps);
  const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, "api listening"));
  const stopSweeper = startSweeper(deps);
  void registerSharedWebhook(deps);
  void refreshOwnWebhooks(deps).catch(() => undefined);

  const shutdown = () => {
    stopSweeper();
    server.close(() => {
      void deps.queue
        .idle()
        .then(() => deps.db.$disconnect())
        .finally(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
