import { pino } from "pino";

// Structured logger. Known secret-bearing fields are always removed.
export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: "api" },
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      'req.headers["x-telegram-bot-api-secret-token"]',
      'req.headers["x-hub-signature-256"]',
      "*.password",
      "*.passwordHash",
      "*.token",
      "*.botToken",
      "*.botTokenEnc",
      "*.jobToken",
      "*.accessToken",
      "*.privateKey",
      "*.apiKey",
      "*.secret",
    ],
    remove: true,
  },
});
