import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { PRODUCT } from "../product.js";

// Website import (Easy-Setup-Plan §3 Level 1, step 3): read a company's public pages into Knowledge.
// Same site only, robots.txt respected, page and size limits, and never a private address
// (the server must not become a way to reach internal networks).

export const CRAWL_LIMITS = { pages: 40, pageBytes: 1_000_000, pageChars: 20_000, timeoutMs: 10_000, totalMs: 120_000, redirects: 5 };
const USER_AGENT = `${PRODUCT.name}Bot/1.0 (knowledge import; respects robots.txt)`;

export interface CrawlIo {
  fetch: typeof fetch;
  /** Every address a host name points to. */
  resolve: (host: string) => Promise<string[]>;
  now?: () => number;
}

export const realCrawlIo: CrawlIo = {
  fetch: (...a) => fetch(...a),
  resolve: async (host) => (await lookup(host, { all: true })).map((r) => r.address),
};

export class CrawlError extends Error {
  constructor(
    message: string,
    readonly code: "bad_url" | "private_address" | "unreachable" | "blocked_by_robots" | "nothing_found",
  ) {
    super(message);
  }
}

export interface CrawledPage {
  url: string;
  title: string;
  text: string;
}

/** Loopback, private, link-local, carrier-grade NAT, multicast and other non-public ranges. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    // IPv4 inside IPv6 written in hex (::ffff:a00:1 is 10.0.0.1), and other "::" forms: never a normal public address.
    if (s.startsWith("::")) return true;
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s) || s.startsWith("64:ff9b:") || s.startsWith("2001:db8");
  }
  return true;
}

/** A public http(s) address typed by a person; "example.com" becomes https://example.com/. */
export function normalizeSiteUrl(input: string): URL {
  const raw = input.trim();
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new CrawlError("That doesn't look like a web address", "bad_url");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new CrawlError("Use an address that starts with http:// or https://", "bad_url");
  if (u.username || u.password) throw new CrawlError("Remove the name and password from the address", "bad_url");
  if (u.port && u.port !== "80" && u.port !== "443") throw new CrawlError("Use the site's normal address (no port number)", "bad_url");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host.includes(".") && !isIP(host)) throw new CrawlError("Use the site's full address, like example.com", "bad_url");
  if (/\.(local|localhost|internal|lan|home|corp|test|invalid)$/i.test(host) || host === "localhost") throw new CrawlError("That address isn't public", "private_address");
  u.hash = "";
  return u;
}

const siteKey = (host: string) => host.toLowerCase().replace(/^www\./, "");

async function assertPublic(io: CrawlIo, u: URL) {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [host] : await io.resolve(host).catch(() => [] as string[]);
  if (!addrs.length) throw new CrawlError(`We couldn't find ${host}`, "unreachable");
  if (addrs.some(isPrivateAddress)) throw new CrawlError("That address isn't public", "private_address");
}

/** GET with redirects followed by hand, so every hop is checked for a private address and the same site. */
async function get(io: CrawlIo, start: URL, site: string): Promise<{ url: URL; res: Response } | null> {
  let url = start;
  for (let hop = 0; hop <= CRAWL_LIMITS.redirects; hop++) {
    if (siteKey(url.hostname) !== site || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
    await assertPublic(io, url);
    const res = await io.fetch(url, {
      redirect: "manual",
      headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain;q=0.9,*/*;q=0.1" },
      signal: AbortSignal.timeout(CRAWL_LIMITS.timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc) return null;
      url = new URL(loc, url);
      url.hash = "";
      continue;
    }
    return { url, res };
  }
  return null;
}

/** Reads at most `max` bytes of a body. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      chunks.push(value.subarray(0, value.byteLength - (size - max)));
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

/** Disallow rules for "*" (or our bot) from robots.txt. */
export function parseRobots(text: string): string[] {
  const rules: string[] = [];
  let applies = false;
  let inGroup = false;
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(/#.*/, "").trim();
    const m = clean.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "user-agent") {
      if (!inGroup) applies = false;
      inGroup = true;
      if (value === "*" || value.toLowerCase().includes(`${PRODUCT.name.toLowerCase()}bot`)) applies = true;
    } else {
      inGroup = false;
      if (key === "disallow" && applies && value) rules.push(value);
    }
  }
  return rules;
}

const allowed = (path: string, disallow: string[]) => !disallow.some((rule) => path.startsWith(rule.replace(/\*.*$/, "")));

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…", copy: "©" };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

/** Title, readable text and same-page links from HTML. Menus, scripts and footers are dropped. */
export function extractPage(html: string, base: URL): { title: string; text: string; links: URL[]; noindex: boolean } {
  const noindex = /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(html);
  const title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim());
  const links: URL[] = [];
  for (const m of html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)[^"']*["']/gi)) {
    try {
      const u = new URL(decodeEntities(m[1]!), base);
      u.hash = "";
      links.push(u);
    } catch {
      /* ignore bad links */
    }
  }
  const body = html.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? html.match(/<body[\s\S]*<\/body>/i)?.[0] ?? html;
  const text = decodeEntities(
    body
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe|template)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\n- ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text, links, noindex };
}

const SKIP_EXT = /\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|mp4|mp3|mov|avi|woff2?|ttf|css|js|json|xml|rss|docx?|xlsx?|pptx?)$/i;
const SKIP_PATH = /\/(login|signin|sign-in|signup|sign-up|register|cart|checkout|account|wp-admin|admin|logout|search)(\/|$)/i;

/** Reads the site's public pages, same site only. Throws CrawlError when nothing can be read. */
export async function crawlSite(io: CrawlIo, input: string): Promise<CrawledPage[]> {
  const start = normalizeSiteUrl(input);
  const site = siteKey(start.hostname);
  const now = io.now ?? Date.now;
  const deadline = now() + CRAWL_LIMITS.totalMs;
  await assertPublic(io, start);

  let disallow: string[] = [];
  try {
    const robots = await get(io, new URL("/robots.txt", start), site);
    if (robots?.res.ok) disallow = parseRobots(await readCapped(robots.res, 100_000));
    else await robots?.res.body?.cancel().catch(() => {});
  } catch {
    /* no robots.txt: everything allowed */
  }
  if (!allowed(start.pathname, disallow)) throw new CrawlError("The site asks robots not to read this address", "blocked_by_robots");

  const queue: URL[] = [start];
  const seen = new Set<string>([start.href]);
  const pages: CrawledPage[] = [];
  let firstError: CrawlError | null = null;

  while (queue.length && pages.length < CRAWL_LIMITS.pages && now() < deadline) {
    const url = queue.shift()!;
    let got: Awaited<ReturnType<typeof get>>;
    try {
      got = await get(io, url, site);
    } catch (err) {
      if (err instanceof CrawlError) firstError ??= err;
      continue;
    }
    if (!got) continue;
    const { res } = got;
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || !/text\/html|application\/xhtml/i.test(type)) {
      await res.body?.cancel().catch(() => {});
      continue;
    }
    const html = await readCapped(res, CRAWL_LIMITS.pageBytes);
    const page = extractPage(html, got.url);
    if (!page.noindex && page.text.length >= 80) {
      pages.push({ url: got.url.href, title: (page.title || got.url.pathname).slice(0, 200), text: page.text.slice(0, CRAWL_LIMITS.pageChars) });
    }
    for (const link of page.links) {
      if (siteKey(link.hostname) !== site || (link.protocol !== "https:" && link.protocol !== "http:")) continue;
      if (SKIP_EXT.test(link.pathname) || SKIP_PATH.test(link.pathname) || !allowed(link.pathname, disallow)) continue;
      link.search = "";
      if (seen.has(link.href) || seen.size > CRAWL_LIMITS.pages * 10) continue;
      seen.add(link.href);
      queue.push(link);
    }
  }
  if (!pages.length) throw firstError ?? new CrawlError("We couldn't find readable pages at that address", "nothing_found");
  return pages;
}
