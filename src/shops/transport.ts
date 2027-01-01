import { lookup } from "node:dns/promises";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { isPrivateAddress, normalizeSiteUrl, CrawlError } from "../knowledge/crawl.js";

// The only way our server calls a shop (WooCommerce-Plan §5). It must not be usable to reach
// internal addresses (SSRF): HTTPS on the normal port only, a host name (never an IP), every address
// the name points to must be public, and the connection goes to exactly the address we checked.
// Redirects are never followed; time and size are limited.

export const SHOP_LIMITS = { timeoutMs: 10_000, maxBytes: 256 * 1024 };
export const SHOP_API_PATH = "chattaloop/v1/";

export class ShopCallError extends Error {
  constructor(
    message: string,
    readonly code: "bad_url" | "private_address" | "unreachable" | "timeout" | "too_large" | "redirected",
  ) {
    super(message);
  }
}

export interface ShopTransport {
  post(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }>;
}

interface TransportIo {
  resolve?: (host: string) => Promise<string[]>;
  request?: typeof httpsRequest;
  timeoutMs?: number;
  maxBytes?: number;
}

export function createShopTransport(io: TransportIo = {}): ShopTransport {
  const resolve = io.resolve ?? (async (host: string) => (await lookup(host, { all: true })).map((r) => r.address));
  const request = io.request ?? httpsRequest;
  const timeoutMs = io.timeoutMs ?? SHOP_LIMITS.timeoutMs;
  const maxBytes = io.maxBytes ?? SHOP_LIMITS.maxBytes;
  return {
    async post(url, headers, body) {
      const u = new URL(url);
      if (u.protocol !== "https:" || u.port || u.username || u.password || isIP(u.hostname.replace(/^\[|\]$/g, ""))) throw new ShopCallError("The shop's address must be a normal https:// address", "bad_url");
      const addresses = await resolve(u.hostname).catch(() => [] as string[]);
      if (!addresses.length) throw new ShopCallError("We couldn't find the shop's address", "unreachable");
      if (addresses.some(isPrivateAddress)) throw new ShopCallError("The shop's address isn't public", "private_address");
      const pinned = addresses.map((address) => ({ address, family: isIP(address) }));

      return new Promise((ok, fail) => {
        const options: RequestOptions = {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), accept: "application/json", "user-agent": "Chattaloop/1.0" },
          agent: false,
          // Connect to the address checked above; a second DNS answer can't swap in an internal one.
          lookup: ((_host: string, opts: { all?: boolean }, cb: (err: Error | null, address: unknown, family?: number) => void) =>
            opts.all ? cb(null, pinned) : cb(null, pinned[0]!.address, pinned[0]!.family)) as RequestOptions["lookup"],
        };
        const req = request(u, options, (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.destroy();
            return done(() => fail(new ShopCallError("The shop's address redirects somewhere else", "redirected")));
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
              res.destroy();
              return done(() => fail(new ShopCallError("The shop's answer was too large", "too_large")));
            }
            chunks.push(c);
          });
          res.on("end", () => done(() => ok({ status, body: Buffer.concat(chunks).toString("utf8") })));
          res.on("error", () => done(() => fail(new ShopCallError("The shop stopped answering", "unreachable"))));
        });
        let finished = false;
        const done = (fn: () => void) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          fn();
        };
        // One limit for the whole call, so a slow drip can't hold it open.
        const timer = setTimeout(() => {
          done(() => fail(new ShopCallError("The shop took too long to answer", "timeout")));
          req.destroy();
        }, timeoutMs);
        req.on("error", () => done(() => fail(new ShopCallError("We couldn't reach the shop", "unreachable"))));
        req.end(body);
      });
    },
  };
}

const sameHost = (a: string, b: string) => a.toLowerCase().replace(/^www\./, "") === b.toLowerCase().replace(/^www\./, "");

/** A public https address with a host name; no password, port or query. */
function publicHttps(input: string): URL {
  let u: URL;
  try {
    u = normalizeSiteUrl(input);
  } catch (err) {
    throw new ShopCallError(err instanceof CrawlError ? err.message : "That doesn't look like a web address", "bad_url");
  }
  if (u.protocol !== "https:") throw new ShopCallError("Your shop needs https:// (an SSL certificate) before it can connect", "bad_url");
  if (u.port || isIP(u.hostname.replace(/^\[|\]$/g, ""))) throw new ShopCallError("Use the shop's normal address, like https://shop.example.com", "bad_url");
  return u;
}

/**
 * Checks the addresses the plugin sent at connect time. The REST base and the page to return to
 * must be on the shop's own host, so an approval can't send the code or later calls elsewhere.
 */
export function checkShopUrls(input: { siteUrl: string; restUrl: string; returnUrl?: string }): { siteUrl: string; restUrl: string; returnUrl: string | null } {
  const site = publicHttps(input.siteUrl);
  site.search = "";
  const rest = publicHttps(input.restUrl);
  // WordPress serves its REST API at /wp-json/ or, without "pretty" links, at ?rest_route=/
  const plain = rest.search !== "";
  if (!sameHost(rest.hostname, site.hostname) || (plain ? decodeURIComponent(rest.search) !== "?rest_route=/" : !rest.pathname.endsWith("/"))) {
    throw new ShopCallError("The shop's API address doesn't match the shop", "bad_url");
  }
  const restUrl = plain ? `${rest.origin}${rest.pathname}?rest_route=/` : `${rest.origin}${rest.pathname}`;
  let returnUrl: string | null = null;
  if (input.returnUrl !== undefined) {
    const back = publicHttps(input.returnUrl);
    if (!sameHost(back.hostname, site.hostname)) throw new ShopCallError("The page to return to isn't on the shop", "bad_url");
    returnUrl = back.href;
  }
  return { siteUrl: site.href.replace(/\/+$/, ""), restUrl, returnUrl };
}
