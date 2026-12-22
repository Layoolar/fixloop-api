import express from "express";
import { PRODUCT } from "./product.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: `${PRODUCT.slug}-api` });
  });

  return app;
}
