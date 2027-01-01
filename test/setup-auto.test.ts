import { describe, expect, it } from "vitest";
import { helperFileUrl, homeScore, pickHome } from "../src/setup/auto.js";

const repo = (fullName: string, language: string | null = null) => ({ id: fullName, fullName, language });

describe("main app pick", () => {
  it("scores backends above frontends", () => {
    expect(homeScore(repo("acme/api", "TypeScript"))).toBeGreaterThan(homeScore(repo("acme/web", "TypeScript")));
    expect(homeScore(repo("acme/orders-service", "Go"))).toBeGreaterThan(homeScore(repo("acme/landing", "HTML")));
  });

  it("picks the only repo, the clear winner, or reports a tie", () => {
    expect(pickHome([])).toBeNull();
    expect(pickHome([repo("acme/site", "HTML")])).toEqual({ home: repo("acme/site", "HTML") });
    expect(pickHome([repo("acme/frontend", "TypeScript"), repo("acme/backend", "Python")])).toEqual({ home: repo("acme/backend", "Python") });
    const tie = pickHome([repo("acme/billing"), repo("acme/orders")]);
    expect(tie && "tied" in tie && tie.tied.map((r) => r.fullName).sort()).toEqual(["acme/billing", "acme/orders"]);
  });
});

describe("helper file link", () => {
  it("prefills GitHub's new-file page and gives up when too long", () => {
    const url = helperFileUrl("acme/api", "main", "name: x\n");
    expect(url).toContain("https://github.com/acme/api/new/main?filename=.github%2Fworkflows%2F");
    expect(url).toContain("value=name%3A%20x%0A");
    expect(helperFileUrl("acme/api", "main", "x".repeat(9000))).toBeNull();
  });
});
