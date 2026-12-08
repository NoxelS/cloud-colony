import type { Express } from "express";

export function registerProbes(app: Express): void {
  app.get("/healthz", (_req, res) => res.sendStatus(200));
  app.get("/readyz", (_req, res) => res.sendStatus(200));
}
