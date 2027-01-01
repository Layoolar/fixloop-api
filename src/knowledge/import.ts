import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { logger } from "../lib/logger.js";
import type { BackgroundQueue } from "../jobs/queue.js";
import { CrawlError, crawlSite, normalizeSiteUrl, type CrawlIo } from "./crawl.js";

// Knowledge import (Easy-Setup-Plan §3 Level 1, step 3): a website, files (PDF, Word, text) and typed FAQs.

export const FILE_MAX_BYTES = 10 * 1024 * 1024;
export const ARTICLE_MAX_CHARS = 20_000;
/** A workspace keeps at most this many imported articles, so one import can't fill the database. */
export const IMPORTED_MAX = 500;

export type FileKind = "pdf" | "docx" | "text";

export class ImportError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export function fileKind(name: string, contentType: string | undefined): FileKind | null {
  const n = name.toLowerCase();
  if (n.endsWith(".pdf") || contentType === "application/pdf") return "pdf";
  if (n.endsWith(".docx") || contentType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (/\.(txt|md|markdown|csv)$/.test(n) || contentType?.startsWith("text/")) return "text";
  return null;
}

/** Plain text from a file. Old .doc files aren't supported; Word can save them as .docx. */
export async function fileText(kind: FileKind, data: Buffer): Promise<string> {
  if (kind === "text") return data.toString("utf8");
  if (kind === "pdf") {
    if (data.subarray(0, 5).toString("latin1") !== "%PDF-") throw new ImportError("That file isn't a PDF", "bad_file");
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await extractText(pdf, { mergePages: true });
    return text;
  }
  if (data.subarray(0, 2).toString("latin1") !== "PK") throw new ImportError("That file isn't a Word document (.docx)", "bad_file");
  const mammoth = await import("mammoth");
  const { value } = await mammoth.extractRawText({ buffer: data });
  return value;
}

const tidy = (s: string) => s.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();

/** Splits long text into article-sized parts at paragraph breaks. */
export function splitText(text: string, max = ARTICLE_MAX_CHARS): string[] {
  const parts: string[] = [];
  let rest = tidy(text);
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function roomLeft(db: Pick<Db, "knowledgeArticle">, workspaceId: string): Promise<number> {
  const n = await db.knowledgeArticle.count({ where: { workspaceId, source: { in: ["website", "file"] } } });
  return Math.max(0, IMPORTED_MAX - n);
}

/** Saves a file as one or more articles. Importing the same file name again replaces it. */
export async function importFile(db: Db, workspaceId: string, userId: string, name: string, contentType: string | undefined, data: Buffer) {
  if (!data.length) throw new ImportError("The file is empty", "empty_file");
  if (data.length > FILE_MAX_BYTES) throw new ImportError("Files can be up to 10 MB", "file_too_large");
  const kind = fileKind(name, contentType);
  if (!kind) throw new ImportError("Use a PDF, Word (.docx) or text file", "unsupported_file");
  let text: string;
  try {
    text = await fileText(kind, data);
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError("We couldn't read that file", "bad_file");
  }
  const parts = splitText(text);
  if (!parts.length || parts.join("").length < 20) throw new ImportError("We couldn't find any text in that file. Scanned pages (pictures of text) can't be read yet.", "no_text");
  const safeName = name.replace(/[\\/]/g, "_").slice(0, 150);
  const title = safeName.replace(/\.[a-z0-9]+$/i, "");
  const articles = await db.$transaction(async (tx) => {
    await tx.knowledgeArticle.deleteMany({ where: { workspaceId, source: "file", sourceRef: safeName } });
    const left = await roomLeft(tx, workspaceId);
    if (parts.length > left) throw new ImportError("Your Knowledge is full. Delete some imported articles first.", "knowledge_full");
    const out = [];
    for (const [i, body] of parts.entries()) {
      out.push(
        await tx.knowledgeArticle.create({
          data: { workspaceId, title: (parts.length > 1 ? `${title} (part ${i + 1})` : title).slice(0, 200), body, source: "file", sourceRef: safeName },
        }),
      );
    }
    return out;
  });
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "knowledge.imported", targetType: "knowledge", metadata: { source: "file", kind, articles: articles.length } });
  return articles;
}

/** Starts reading a website in the background. The workspace row shows progress. */
export async function startSiteImport(deps: { db: Db; queue: BackgroundQueue; crawlIo: CrawlIo }, workspaceId: string, userId: string, input: string) {
  const url = normalizeSiteUrl(input).href;
  const claimed = await deps.db.workspace.updateMany({
    // One import at a time; a crawl stuck for over 10 minutes (server restart) can be started again.
    where: { id: workspaceId, OR: [{ siteStatus: null }, { siteStatus: { not: "crawling" } }, { siteCrawledAt: { lt: new Date(Date.now() - 10 * 60_000) } }] },
    data: { siteUrl: url, siteStatus: "crawling", siteError: null, siteCrawledAt: new Date() },
  });
  if (!claimed.count) throw new ImportError("We're already reading your website", "already_crawling");
  await audit(deps.db, { workspaceId, actorType: "user", actorId: userId, action: "knowledge.site_import_started", targetType: "workspace", targetId: workspaceId, metadata: { url } });
  deps.queue.push(`crawl:${workspaceId}`, () => runSiteImport(deps, workspaceId, url));
  return url;
}

export async function runSiteImport(deps: { db: Db; crawlIo: CrawlIo }, workspaceId: string, url: string): Promise<void> {
  const { db } = deps;
  try {
    const pages = await crawlSite(deps.crawlIo, url);
    await db.$transaction(async (tx) => {
      // A re-read replaces the pages from the last read; articles people wrote stay.
      await tx.knowledgeArticle.deleteMany({ where: { workspaceId, source: "website" } });
      const left = await roomLeft(tx, workspaceId);
      const keep = pages.slice(0, left);
      if (keep.length) {
        await tx.knowledgeArticle.createMany({
          data: keep.map((p) => ({ workspaceId, title: p.title, body: p.text, source: "website", sourceRef: p.url.slice(0, 500) })),
        });
      }
      await tx.workspace.update({ where: { id: workspaceId }, data: { siteStatus: "done", sitePages: keep.length, siteCrawledAt: new Date(), siteError: null } });
    });
    await audit(db, { workspaceId, actorType: "system", action: "knowledge.imported", targetType: "knowledge", metadata: { source: "website", pages: pages.length } });
  } catch (err) {
    const message = err instanceof CrawlError ? err.message : "We couldn't read that website. Try again later.";
    if (!(err instanceof CrawlError)) logger.warn({ workspaceId, err: { message: (err as Error).message } }, "site import failed");
    await db.workspace.update({ where: { id: workspaceId }, data: { siteStatus: "failed", siteError: message.slice(0, 300), siteCrawledAt: new Date() } }).catch(() => {});
  }
}
