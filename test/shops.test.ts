import { EventEmitter } from "node:events";
import type { request as httpsRequest } from "node:https";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { sha256 } from "../src/lib/crypto.js";
import { isPrivateAddress } from "../src/knowledge/crawl.js";
import { signature, signatureValid, signedHeaders } from "../src/shops/signing.js";
import { checkShopUrls, createShopTransport } from "../src/shops/transport.js";
import { deleteOldShopNonces } from "../src/shops/service.js";
import { FakeShop } from "./fakes.js";
import { connectShop, db, makeApp, makeDeps, pluginCall, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

const VERIFIER = "v".repeat(43);
const approve = {
  siteUrl: "https://shop.example.com",
  restUrl: "https://shop.example.com/wp-json/",
  returnUrl: "https://shop.example.com/wp-admin/admin.php?page=chattaloop",
  state: "state-0123456789abcdef",
  challenge: sha256(VERIFIER),
};

describe("signed calls", () => {
  const parts = { direction: "shop-to-api" as const, timestamp: "1767225600", nonce: "abcdefghijklmnop12345678", method: "POST", path: "/api/plugin/ready", body: '{"a":"é"}' };

  it("matches the example the PHP plugin is tested with", () => {
    expect(signature("test-secret", parts)).toBe("v1=0bbb749d413ca050edbff2da6b5ad9703830c516273b87d4fb9cba5e43cd941f");
  });

  it("refuses a changed body, path, direction, secret or an old time", () => {
    const now = 1767225600_000;
    const good = signature("test-secret", parts);
    expect(signatureValid("test-secret", parts, good, now)).toBe(true);
    for (const change of [{ body: "{}" }, { path: "/api/plugin/status" }, { direction: "api-to-shop" as const }, { nonce: "abcdefghijklmnop12345679" }]) {
      expect(signatureValid("test-secret", { ...parts, ...change }, good, now)).toBe(false);
    }
    expect(signatureValid("other-secret", parts, good, now)).toBe(false);
    expect(signatureValid("test-secret", parts, good, now + 301_000)).toBe(false);
    expect(signatureValid("test-secret", parts, good, now - 301_000)).toBe(false);
  });
});

describe("calling a shop (SSRF guard)", () => {
  /** Records what the HTTPS client would connect to, then answers. */
  function fakeHttps(answer: { status: number; body?: string; chunks?: number }) {
    const seen: Array<{ url: string; address: string }> = [];
    const impl = ((url: URL, options: { lookup: (h: string, o: object, cb: (e: Error | null, a: string) => void) => void }, onRes: (res: EventEmitter) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => undefined;
      req.end = () => {
        options.lookup(url.hostname, {}, (_e, address) => seen.push({ url: url.href, address }));
        const res = Object.assign(new EventEmitter(), { statusCode: answer.status, destroy: () => undefined });
        onRes(res);
        for (let i = 0; i < (answer.chunks ?? 1); i++) res.emit("data", Buffer.from(answer.body ?? "{}"));
        res.emit("end");
      };
      return req;
    }) as unknown as typeof httpsRequest;
    return { impl, seen };
  }

  it("connects only to the public address it checked, over HTTPS", async () => {
    const net = fakeHttps({ status: 200, body: '{"ok":true}' });
    const ok = createShopTransport({ resolve: async () => ["93.184.216.34"], request: net.impl });
    expect(await ok.post("https://shop.example.com/wp-json/chattaloop/v1/ping", {}, "{}")).toEqual({ status: 200, body: '{"ok":true}' });
    expect(net.seen).toEqual([{ url: "https://shop.example.com/wp-json/chattaloop/v1/ping", address: "93.184.216.34" }]);

    for (const bad of [["10.0.0.5"], ["93.184.216.34", "169.254.169.254"], ["::1"], ["::ffff:a00:1"]]) {
      const t = createShopTransport({ resolve: async () => bad, request: net.impl });
      await expect(t.post("https://shop.example.com/", {}, "{}")).rejects.toMatchObject({ code: "private_address" });
    }
    for (const url of ["http://shop.example.com/", "https://127.0.0.1/", "https://[::1]/", "https://shop.example.com:8443/", "https://a:b@shop.example.com/"]) {
      await expect(ok.post(url, {}, "{}")).rejects.toMatchObject({ code: "bad_url" });
    }
    expect(net.seen).toHaveLength(1);
    expect(isPrivateAddress("::ffff:a9fe:a9fe")).toBe(true);
  });

  it("doesn't follow redirects, read endless answers or wait forever", async () => {
    const resolve = async () => ["93.184.216.34"];
    await expect(createShopTransport({ resolve, request: fakeHttps({ status: 302 }).impl }).post("https://shop.example.com/", {}, "{}")).rejects.toMatchObject({ code: "redirected" });
    await expect(createShopTransport({ resolve, maxBytes: 100, request: fakeHttps({ status: 200, body: "x".repeat(60), chunks: 5 }).impl }).post("https://shop.example.com/", {}, "{}")).rejects.toMatchObject({ code: "too_large" });
    const silent = (() => Object.assign(new EventEmitter(), { end: () => undefined, destroy: () => undefined })) as unknown as typeof httpsRequest;
    await expect(createShopTransport({ resolve, timeoutMs: 20, request: silent }).post("https://shop.example.com/", {}, "{}")).rejects.toMatchObject({ code: "timeout" });
  });

  it("accepts a shop's own addresses only", () => {
    expect(checkShopUrls({ siteUrl: "https://shop.example.com/", restUrl: "https://www.shop.example.com/wp-json/" })).toMatchObject({ siteUrl: "https://shop.example.com", restUrl: "https://www.shop.example.com/wp-json/" });
    expect(checkShopUrls({ siteUrl: "https://example.com/store", restUrl: "https://example.com/store/index.php?rest_route=%2F" }).restUrl).toBe("https://example.com/store/index.php?rest_route=/");
    const bad = (o: object) => expect(() => checkShopUrls({ ...approve, ...o })).toThrow();
    bad({ siteUrl: "http://shop.example.com" });
    bad({ siteUrl: "https://localhost" });
    bad({ siteUrl: "https://93.184.216.34", restUrl: "https://93.184.216.34/wp-json/" });
    bad({ restUrl: "https://evil.example.net/wp-json/" });
    bad({ restUrl: "https://shop.example.com/wp-json/?x=1" });
    bad({ restUrl: "https://shop.example.com/wp-json" });
    bad({ returnUrl: "https://evil.example.net/take" });
  });
});

describe("connecting a shop", () => {
  it("approve, exchange once, check, and keep the secret encrypted", async () => {
    const shop = new FakeShop();
    const deps = makeDeps({ shopTransport: shop });
    const app = makeApp(deps);
    const owner = await signup(app, "shop");
    const conn = await connectShop(app, owner, shop);

    const row = await db.shopConnection.findUniqueOrThrow({ where: { workspaceId: owner.workspaceId } });
    expect(row.secretEnc).not.toContain(conn.secret);
    expect(row.verifiedAt).toBeNull();

    await pluginCall(app, conn, "/api/plugin/ready").expect(200);
    await deps.queue.idle();
    const view = (await owner.agent.get("/api/shops").expect(200)).body.shop;
    expect(view).toMatchObject({ siteUrl: "https://shop.example.com", name: "Ada's Shop", status: "active", verified: true, lastError: null });
    expect(JSON.stringify(view)).not.toContain(conn.secret);
    expect((await pluginCall(app, conn, "/api/plugin/status").expect(200)).body).toMatchObject({ reachable: true, checked: true });
  });

  it("the code needs the plugin's own verifier, the same shop, works once and expires", async () => {
    const app = makeApp({ shopTransport: new FakeShop() });
    const owner = await signup(app, "shop-code");
    const code = async () => new URL((await owner.agent.post("/api/shops/connect").send(approve).expect(201)).body.redirectUrl).searchParams;
    const q = await code();
    expect(q.get("chattaloop_state")).toBe(approve.state);
    expect(q.get("page")).toBe("chattaloop");
    const good = { code: q.get("chattaloop_code")!, verifier: VERIFIER, site_url: approve.siteUrl };
    await request(app).post("/api/plugin/exchange").send({ ...good, verifier: "w".repeat(43) }).expect(410);
    await request(app).post("/api/plugin/exchange").send({ ...good, site_url: "https://other.example.com" }).expect(410);
    await request(app).post("/api/plugin/exchange").send(good).expect(200);
    await request(app).post("/api/plugin/exchange").send(good).expect(410);

    const late = (await code()).get("chattaloop_code")!;
    await db.shopConnectCode.updateMany({ where: { usedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await request(app).post("/api/plugin/exchange").send({ ...good, code: late }).expect(410);
  });

  it("only people who manage integrations can approve, and never an address off the shop", async () => {
    const app = makeApp();
    await request(app).post("/api/shops/connect").send(approve).expect(401);
    const owner = await signup(app, "shop-roles");
    await owner.agent.post("/api/shops/connect").send({ ...approve, returnUrl: "https://evil.example.net/take" }).expect(400);
    await db.membership.updateMany({ where: { userId: owner.userId }, data: { role: "agent" } });
    await owner.agent.post("/api/shops/connect").send(approve).expect(403);
  });

  it("refuses unsigned, forged, replayed and old plugin calls", async () => {
    const shop = new FakeShop();
    const app = makeApp({ shopTransport: shop });
    const owner = await signup(app, "shop-sign");
    const conn = await connectShop(app, owner, shop);
    const path = "/api/plugin/status";
    await request(app).post(path).send({}).expect(401);
    await pluginCall(app, { ...conn, secret: "wrong" }, path).expect(401);
    await pluginCall(app, conn, path, {}, { now: Date.now() - 10 * 60_000 }).expect(401);
    const { headers } = signedHeaders(conn.secret, conn.shopId, { direction: "shop-to-api", method: "POST", path, body: "{}" });
    const send = (to: string) => request(app).post(to).set("content-type", "application/json").set(headers).send("{}");
    await send("/api/plugin/disconnect").expect(401); // signed for another path
    await send(path).expect(200);
    expect((await send(path).expect(401)).body.error.code).toBe("replayed");

    await db.webhookDelivery.updateMany({ data: { receivedAt: new Date(Date.now() - 2 * 3600_000) } });
    expect(await deleteOldShopNonces(db)).toBe(1);
  });

  it("says plainly when the shop can't be reached or isn't the one connected", async () => {
    const shop = new FakeShop();
    const app = makeApp({ shopTransport: shop });
    const owner = await signup(app, "shop-down");
    await connectShop(app, owner, shop);
    shop.down = true;
    expect((await owner.agent.post("/api/shops/check").expect(200)).body.shop).toMatchObject({ status: "error", verified: false, lastError: "We couldn't reach the shop" });
    shop.down = false;
    shop.impostor = true;
    expect((await owner.agent.post("/api/shops/check").expect(200)).body.shop).toMatchObject({ status: "error", verified: false });
    shop.impostor = false;
    expect((await owner.agent.post("/api/shops/check").expect(200)).body.shop).toMatchObject({ status: "active", verified: true, lastError: null });
  });

  it("disconnects from either side; the old secret stops working", async () => {
    const shop = new FakeShop();
    const app = makeApp({ shopTransport: shop });
    const owner = await signup(app, "shop-off");
    const first = await connectShop(app, owner, shop);
    await owner.agent.delete("/api/shops").expect(200);
    expect(shop.calls.map((c) => c.endpoint)).toEqual(["disconnect"]);
    await pluginCall(app, first, "/api/plugin/status").expect(401);
    expect((await owner.agent.get("/api/shops").expect(200)).body.shop).toBeNull();
    expect((await db.shopConnection.findUniqueOrThrow({ where: { workspaceId: owner.workspaceId } })).secretEnc).toBe("");

    const second = await connectShop(app, owner, shop);
    expect(second.secret).not.toBe(first.secret);
    await pluginCall(app, second, "/api/plugin/disconnect").expect(200);
    await pluginCall(app, second, "/api/plugin/status").expect(401);
  });

  it("one workspace never sees or controls another's shop", async () => {
    const shop = new FakeShop();
    const app = makeApp({ shopTransport: shop });
    const a = await signup(app, "shop-a");
    const b = await signup(app, "shop-b");
    const connA = await connectShop(app, a, shop);
    expect((await b.agent.get("/api/shops").expect(200)).body.shop).toBeNull();
    await b.agent.delete("/api/shops").expect(404);
    await b.agent.post("/api/shops/check").expect(404);
    const shopB = new FakeShop();
    const connB = await connectShop(makeApp({ shopTransport: shopB }), b, shopB, "https://other.example.com");
    // B's secret can't sign for A's shop.
    await pluginCall(app, { shopId: connA.shopId, secret: connB.secret }, "/api/plugin/status").expect(401);
  });

  it("deleting the workspace tells the shop and removes the connection", async () => {
    const shop = new FakeShop();
    const app = makeApp({ shopTransport: shop });
    const owner = await signup(app, "shop-del");
    await connectShop(app, owner, shop);
    await owner.agent.delete("/api/workspace").send({ confirmName: "shop-del workspace" }).expect(200);
    expect(shop.calls.at(-1)?.endpoint).toBe("disconnect");
    expect(await db.shopConnection.count()).toBe(0);
  });
});
