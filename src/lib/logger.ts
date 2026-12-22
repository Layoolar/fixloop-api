import { pino, type DestinationStream } from "pino";
import { redact } from "./redact.js";

const SECRET_FIELDS = ["password", "passwordHash", "token", "botToken", "botTokenEnc", "jobToken", "accessToken", "privateKey", "apiKey", "secret"];

/**
 * Structured logger. Known secret-bearing fields are removed by path; free-text messages and
 * error messages/stacks also go through redact(), as a safety net.
 */
export function createLogger(destination?: DestinationStream, level = process.env.LOG_LEVEL ?? "info") {
  const options: pino.LoggerOptions = {
    level,
    base: { service: "api" },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'req.headers["x-telegram-bot-api-secret-token"]',
        'req.headers["x-hub-signature-256"]',
        // Each field both at the top level and one level down ("*.x" alone misses top-level keys).
        ...SECRET_FIELDS.flatMap((f) => [f, `*.${f}`]),
      ],
      remove: true,
    },
    serializers: {
      err: (err: Error) => {
        const s = pino.stdSerializers.err(err);
        return { ...s, message: redact(s.message ?? ""), stack: s.stack ? redact(s.stack) : undefined };
      },
    },
    hooks: {
      logMethod(args, method) {
        method.apply(this, args.map((a) => (typeof a === "string" ? redact(a) : a)) as Parameters<typeof method>);
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

export const logger = createLogger();
