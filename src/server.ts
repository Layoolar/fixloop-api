import "dotenv/config";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { getPrisma } from "./db.js";
import { logger } from "./lib/logger.js";
import { createTelegramClient } from "./integrations/telegram/client.js";
import { BackgroundQueue } from "./jobs/queue.js";

function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // Refuse to start with missing or malformed configuration.
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
  const db = getPrisma();
  const app = createApp({ db, config, queue: new BackgroundQueue(), telegram: createTelegramClient() });
  const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, "api listening"));

  const shutdown = () => {
    server.close(() => {
      void db.$disconnect().finally(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
