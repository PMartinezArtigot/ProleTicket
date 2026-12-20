import { Router } from "express";
import type { Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { Pool } from "pg";
import {
  publicResaleQuery,
  publicResaleId,
} from "../services/publicResalePolicy.js";
import { createPublicResaleReader } from "../services/publicResaleCatalogue.js";
import type { PublicResaleReader } from "../services/publicResaleCatalogue.js";

export function createPublicResaleRouter(
  pool: Pool,
  reader: PublicResaleReader = createPublicResaleReader(pool),
) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(
    rateLimit({
      windowMs: 60_000,
      limit: 40,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many resale catalogue requests" },
    }),
  );
  let inFlight = 0;
  async function run(res: Response, fn: () => Promise<unknown>) {
    if (inFlight >= 4) {
      res.status(503).json({ error: "Resale catalogue busy; retry shortly" });
      return;
    }
    inFlight++;
    try {
      const data = await fn();
      if (data === null) {
        res
          .status(404)
          .json({ error: "Resale listing is no longer available" });
        return;
      }
      res.json(data);
    } catch {
      console.error("[Public resale] Catalogue verification deferred");
      res
        .status(503)
        .json({
          error: "Resale catalogue verification unavailable; retry shortly",
        });
    } finally {
      inFlight--;
    }
  }
  router.get("/", async (req: Request, res: Response) => {
    const q = publicResaleQuery.safeParse(req.query);
    if (!q.success) {
      res.status(400).json({ error: "Invalid resale catalogue filters" });
      return;
    }
    await run(res, () => reader.list(q.data));
  });
  router.get("/:id", async (req: Request, res: Response) => {
    const id = publicResaleId.safeParse(req.params.id);
    if (!id.success || Object.keys(req.query).length) {
      res.status(400).json({ error: "Invalid listing request" });
      return;
    }
    await run(res, () => reader.detail(id.data));
  });
  router.use((_req, res) => {
    res.status(405).json({ error: "Resale catalogue is read-only" });
  });
  return router;
}
