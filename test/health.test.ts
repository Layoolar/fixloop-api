import request from "supertest";
import { describe, expect, it } from "vitest";
import { makeApp } from "./helpers.js";

describe("health", () => {
  it("returns ok", async () => {
    const res = await request(makeApp()).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("returns the standard error shape for unknown routes", async () => {
    const res = await request(makeApp()).get("/api/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });
});
