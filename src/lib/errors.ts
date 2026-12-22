import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { logger } from "./logger.js";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, code = "bad_request") => new HttpError(400, code, message);
export const unauthorized = (message = "Not authenticated", code = "unauthorized") => new HttpError(401, code, message);
export const forbidden = (message = "Not allowed", code = "forbidden") => new HttpError(403, code, message);
export const notFound = (message = "Not found", code = "not_found") => new HttpError(404, code, message);
export const conflict = (message: string, code = "conflict") => new HttpError(409, code, message);

/** Final error handler: {error: {code, message}}, never stack traces or internals. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "validation_error",
        message: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
      },
    });
    return;
  }
  // body-parser errors (bad JSON, too large)
  const status = typeof err?.status === "number" ? err.status : undefined;
  if (status === 400 || status === 413) {
    res.status(status).json({ error: { code: status === 413 ? "payload_too_large" : "invalid_json", message: "Invalid request body" } });
    return;
  }
  logger.error({ err: { message: err?.message, name: err?.name }, path: req.path }, "unhandled error");
  res.status(500).json({ error: { code: "internal_error", message: "Something went wrong" } });
};
