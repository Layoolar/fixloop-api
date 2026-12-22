import type { Config } from "./config.js";
import type { Db } from "./db.js";

/**
 * Everything the app needs from the outside world. Tests pass fakes for external services.
 * New external clients (Telegram, GitHub, Anthropic) are added here as phases land.
 */
export interface AppDeps {
  db: Db;
  config: Config;
}
