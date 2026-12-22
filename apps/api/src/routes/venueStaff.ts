import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import type { Pool } from "pg";
import { rateLimit } from "express-rate-limit";
import { SESSION_COOKIE } from "../auth/session.js";
import type { AuthenticatedUser } from "../auth/session.js";
import { requireSession, requireRole, requireTrustedOrigin } from "../middleware/authorize.js";
import {
  StaffError,
  demand,
  equal,
  parse,
  uuidSchema,
  walletSchema,
  listSchema,
  changeSchema,
  reconcileSchema,
} from "../blockchain/venueStaffPolicy.js";
import {
  listVenueStaff,
  prepareVenueStaff,
  reconcileVenueStaff,
  localStaffOnly,
} from "../services/venueStaff.js";
function actor(req: Request, res: Response) {
  const a = res.locals.auth as AuthenticatedUser;
  demand(
    a.userId === parse(uuidSchema, req.get("x-expected-user-id")) &&
      equal(a.address, parse(walletSchema, req.get("x-expected-wallet"))),
    "Session identity changed",
    401,
  );
  return a;
}
const run =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try {
      localStaffOnly();
      await fn(req, res);
    } catch (e) {
      if (e instanceof StaffError) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : "";
      if (["23505", "23514", "23503", "40001", "40P01"].includes(code)) {
        res
          .status(409)
          .json({ error: "Permission evidence conflict; refresh and verify existing transactions" });
        return;
      }
      console.error("[Venue staff] Operation failed");
      res
        .status(503)
        .json({ error: "Venue staff verification unavailable; preserve the submitted transaction hash" });
    }
  };
export function createVenueStaffRouter(pool: Pool) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(
    rateLimit({
      windowMs: 60000,
      limit: 40,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many venue staff requests" },
    }),
  );
  router.use(
    requireSession(pool),
    requireRole("ORGANIZER"),
    requireTrustedOrigin(new URL(process.env.APP_ORIGIN ?? "http://localhost:5173")),
  );
  router.get(
    "/events/:id",
    run(async (req, res) => {
      const { offset } = parse(listSchema, req.query);
      res.json(
        await listVenueStaff(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parse(uuidSchema, req.params.id),
          offset,
        ),
      );
    }),
  );
  router.post(
    "/events/:id/prepare",
    run(async (req, res) => {
      demand(Object.keys(req.query).length === 0, "Invalid query", 400);
      res.json(
        await prepareVenueStaff(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parse(uuidSchema, req.params.id),
          parse(changeSchema, req.body),
        ),
      );
    }),
  );
  router.post(
    "/events/:id/reconcile",
    run(async (req, res) => {
      demand(Object.keys(req.query).length === 0, "Invalid query", 400);
      res.json(
        await reconcileVenueStaff(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parse(uuidSchema, req.params.id),
          parse(reconcileSchema, req.body),
        ),
      );
    }),
  );
  return router;
}
