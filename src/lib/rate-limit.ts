import type { Request, RequestHandler } from "express";
import { HttpError } from "./errors.js";

/**
 * Fixed-window rate limiter kept in memory. Good enough for one API instance; with several
 * instances each keeps its own counts (Plan §18). Keys never include secrets: IP, or a hash.
 */
export class RateLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  private lastSweep = Date.now();

  constructor(private readonly now: () => number = Date.now) {}

  /** Counts one hit; returns seconds to wait if over the limit, else 0. */
  hit(key: string, max: number, windowMs: number): number {
    const t = this.now();
    if (t - this.lastSweep > 60_000) this.sweep(t);
    const w = this.windows.get(key);
    if (!w || t - w.start >= windowMs) {
      this.windows.set(key, { start: t, count: 1 });
      return 0;
    }
    w.count += 1;
    return w.count > max ? Math.ceil((w.start + windowMs - t) / 1000) : 0;
  }

  private sweep(t: number) {
    this.lastSweep = t;
    // Windows here are at most an hour long.
    for (const [k, w] of this.windows) if (t - w.start > 60 * 60_000) this.windows.delete(k);
  }
}

export interface LimitRule {
  name: string;
  max: number;
  windowMs: number;
  /** Extra key material, e.g. the email for login attempts. Defaults to the IP only. */
  key?: (req: Request) => string | undefined;
  /** false: count by `key` alone, across all IPs (e.g. one email, one job token). Default true. */
  perIp?: boolean;
}

export function rateLimit(limiter: RateLimiter, enabled: boolean, ...rules: LimitRule[]): RequestHandler {
  return (req, res, next) => {
    if (!enabled) return next();
    for (const rule of rules) {
      const extra = rule.key?.(req);
      if (rule.perIp === false && !extra) continue;
      const key = rule.perIp === false ? `${rule.name}:${extra}` : `${rule.name}:${req.ip ?? "unknown"}${extra ? `:${extra}` : ""}`;
      const wait = limiter.hit(key, rule.max, rule.windowMs);
      if (wait > 0) {
        res.setHeader("Retry-After", String(wait));
        throw new HttpError(429, "rate_limited", `Too many requests. Try again in ${wait} seconds.`);
      }
    }
    next();
  };
}
