import { beforeEach, describe, expect, it } from "vitest";
import { pickArticles } from "../src/replies/quick.js";
import { FakeShop } from "./fakes.js";
import { connectShop, db, makeApp, pluginCall, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

const SYNC = "/api/plugin/sync";
const mug = { type: "product", id: 12, title: "Blue mug", url: "https://shop.example.com/product/blue-mug/", price: "£12.00", stock: "In stock", categories: ["Kitchen"], details: ["Size: S, M"], description: "Holds 300 ml." };
const returns = { type: "page", id: 34, title: "Returns policy", url: "https://shop.example.com/returns/", text: "Send it back within 30 days." };

async function shopOwner(label: string, site?: string) {
  const shop = new FakeShop();
  const app = makeApp({ shopTransport: shop });
  const owner = await signup(app, label);
  const conn = await connectShop(app, owner, shop, site);
  const refs = async () => (await db.knowledgeArticle.findMany({ where: { workspaceId: owner.workspaceId, source: "shop" }, orderBy: { sourceRef: "asc" } })).map((a) => a.sourceRef);
  return { shop, app, owner, conn, refs };
}
/** As if the articles were written an hour ago. */
const age = () => db.knowledgeArticle.updateMany({ data: { updatedAt: new Date(Date.now() - 3600_000) } });

describe("products and pages from the shop", () => {
  it("a full sync stores them as Knowledge, and the next one removes what's gone", async () => {
    const { app, owner, conn, refs } = await shopOwner("sync");
    await db.knowledgeArticle.create({ data: { workspaceId: owner.workspaceId, title: "Opening hours", body: "9 to 5" } });
    await pluginCall(app, conn, SYNC, { sync_id: "sync-0001", start: true, items: [mug, { ...mug, id: 13, title: "Red mug" }] }).expect(200);
    expect((await owner.agent.get("/api/shops").expect(200)).body.shop.sync).toMatchObject({ state: "syncing", products: 2, pages: 0 });
    expect((await pluginCall(app, conn, SYNC, { sync_id: "sync-0001", items: [returns], done: true }).expect(200)).body).toEqual({ products: 2, pages: 1, skipped: 0 });
    expect((await owner.agent.get("/api/shops").expect(200)).body.shop.sync).toMatchObject({ state: "done", products: 2, pages: 1 });
    const article = await db.knowledgeArticle.findFirstOrThrow({ where: { sourceRef: "product:12" } });
    expect(article.title).toBe("Blue mug");
    expect(article.body).toBe("Price: £12.00\nStock: In stock\nCategories: Kitchen\nSize: S, M\nLink: https://shop.example.com/product/blue-mug/\n\nHolds 300 ml.");

    await age();
    await pluginCall(app, conn, SYNC, { sync_id: "sync-0002", start: true, done: true, items: [{ ...mug, price: "£10.00" }, returns] }).expect(200);
    expect(await refs()).toEqual(["page:34", "product:12"]);
    expect((await db.knowledgeArticle.findFirstOrThrow({ where: { sourceRef: "product:12" } })).body).toContain("£10.00");
    // The team's own article is never touched.
    expect(await db.knowledgeArticle.count({ where: { title: "Opening hours" } })).toBe(1);
  });

  it("single changes update and delete; an old sync's end deletes nothing", async () => {
    const { app, conn, refs } = await shopOwner("sync-change");
    await pluginCall(app, conn, SYNC, { items: [mug, returns] }).expect(200);
    await pluginCall(app, conn, SYNC, { items: [{ ...mug, stock: "Out of stock" }] }).expect(200);
    expect(await db.knowledgeArticle.count({ where: { sourceRef: "product:12" } })).toBe(1);
    expect((await db.knowledgeArticle.findFirstOrThrow({ where: { sourceRef: "product:12" } })).body).toContain("Out of stock");
    await pluginCall(app, conn, SYNC, { removed: [{ type: "page", id: 34 }] }).expect(200);
    expect(await refs()).toEqual(["product:12"]);

    await age();
    await pluginCall(app, conn, SYNC, { sync_id: "sync-new1", start: true }).expect(200);
    await pluginCall(app, conn, SYNC, { sync_id: "sync-old1", done: true }).expect(200);
    expect(await refs()).toEqual(["product:12"]);
  });

  it("the same item sent at the same moment is stored once; bad links and limits are handled", async () => {
    const { app, conn, owner } = await shopOwner("sync-race");
    await Promise.all([1, 2, 3, 4].map(() => pluginCall(app, conn, SYNC, { items: [mug] }).expect(200)));
    expect(await db.knowledgeArticle.count({ where: { sourceRef: "product:12" } })).toBe(1);
    await pluginCall(app, conn, SYNC, { items: [{ ...mug, url: "https://evil.example.net/phish" }] }).expect(200);
    expect((await db.knowledgeArticle.findFirstOrThrow({ where: { sourceRef: "product:12" } })).body).not.toContain("evil");
    await pluginCall(app, conn, SYNC, { items: [{ ...mug, id: -1 }] }).expect(400);
    // The longest texts the plugin sends, all emoji.
    await pluginCall(app, conn, SYNC, { items: [{ ...mug, title: "a" + "😀".repeat(299), details: ["😀".repeat(300)], description: "😀".repeat(1500) }] }).expect(200);

    await db.knowledgeArticle.createMany({ data: Array.from({ length: 50 }, (_, i) => ({ workspaceId: owner.workspaceId, title: `p${i}`, body: "b", source: "shop", sourceRef: `page:${1000 + i}` })) });
    expect((await pluginCall(app, conn, SYNC, { items: [returns] }).expect(200)).body).toMatchObject({ pages: 50, skipped: 1 });
  });

  it("other workspaces never see or change them", async () => {
    const a = await shopOwner("sync-a");
    const b = await shopOwner("sync-b", "https://other.example.com");
    await pluginCall(a.app, a.conn, SYNC, { items: [mug, returns] }).expect(200);
    await pluginCall(b.app, b.conn, SYNC, { removed: [{ type: "product", id: 12 }] }).expect(200);
    await pluginCall(b.app, b.conn, SYNC, { sync_id: "sync-bbbb", start: true, done: true }).expect(200);
    expect(await a.refs()).toEqual(["page:34", "product:12"]);
    expect(await pickArticles(db, b.owner.workspaceId, "How much is the blue mug?")).toEqual([]);
    expect((await pickArticles(db, a.owner.workspaceId, "How much is the blue mug?")).map((x) => x.title)).toEqual(["Blue mug"]);
    expect((await b.owner.agent.get("/api/knowledge/articles").expect(200)).body).toEqual({ articles: [], shopProducts: 0 });
  });

  it("thousands of products don't hide the team's own articles", async () => {
    const { owner } = await shopOwner("sync-many");
    await db.knowledgeArticle.create({ data: { workspaceId: owner.workspaceId, title: "Refunds", body: "Refunds take 5 days.", updatedAt: new Date("2026-01-01") } });
    await db.knowledgeArticle.createMany({ data: Array.from({ length: 1500 }, (_, i) => ({ workspaceId: owner.workspaceId, title: `Item ${i} ${i === 1400 ? "teapot" : "thing"}`, body: "b", source: "shop", sourceRef: `product:${i + 1}` })) });
    expect((await pickArticles(db, owner.workspaceId, "How do refunds go for the teapot?")).map((x) => x.title).sort()).toEqual(["Item 1400 teapot", "Refunds"]);
  });

  it("the app lists pages, counts products, and can't edit what the shop owns", async () => {
    const { app, conn, owner, shop } = await shopOwner("sync-view");
    await pluginCall(app, conn, SYNC, { items: [mug, returns] }).expect(200);
    const list = (await owner.agent.get("/api/knowledge/articles").expect(200)).body;
    expect(list.articles.map((x: { title: string }) => x.title)).toEqual(["Returns policy"]);
    expect(list.shopProducts).toBe(1);
    await owner.agent.patch(`/api/knowledge/articles/${list.articles[0].id}`).send({ title: "x" }).expect(409);
    await owner.agent.delete(`/api/knowledge/articles/${list.articles[0].id}`).expect(409);

    shop.handlers.sync = () => ({ body: { ok: true } });
    await owner.agent.post("/api/shops/sync").expect(202);
    shop.down = true;
    await owner.agent.post("/api/shops/sync").expect(502);
  });

  it("disconnecting removes them; connecting a different shop starts empty", async () => {
    const { app, conn, owner, shop, refs } = await shopOwner("sync-off");
    await pluginCall(app, conn, SYNC, { items: [mug] }).expect(200);
    await connectShop(app, owner, shop, "https://new.example.com");
    expect(await refs()).toEqual([]);
    const conn2 = await connectShop(app, owner, shop, "https://new.example.com");
    await pluginCall(app, conn2, SYNC, { items: [mug] }).expect(200);
    await owner.agent.delete("/api/shops").expect(200);
    expect(await refs()).toEqual([]);
  });
});
