import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import type { Pool } from "pg";
import { rateLimit } from "express-rate-limit";
import type { AuthenticatedUser } from "../auth/session.js";
import { SESSION_COOKIE } from "../auth/session.js";
import {
  requireSession,
  requireRole,
  requireTrustedOrigin,
} from "../middleware/authorize.js";
import {
  ResaleIntentError,
  equalHex,
  parseIntent,
  requireIntent,
  uuidSchema,
  walletSchema,
} from "../blockchain/resaleIntents.js";
import { trustedActor, localMockOnly } from "../services/sellerListings.js";
import {
  resaleCheckoutStatus,
  reserveResale,
  quoteResale,
  payResale,
} from "../services/resaleCheckout.js";
function actor(req: Request, res: Response) {
  const a = trustedActor(res.locals.auth as AuthenticatedUser);
  requireIntent(
    a.userId === parseIntent(uuidSchema, req.get("x-expected-user-id")) &&
      equalHex(
        a.address,
        parseIntent(walletSchema, req.get("x-expected-wallet")),
      ),
    "Session identity changed; sign in again",
    401,
  );
  return a;
}
export function createResaleCheckoutRouter(pool: Pool) {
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
      message: { error: "Too many checkout requests" },
    }),
    requireSession(pool),
    requireRole("CUSTOMER"),
    requireTrustedOrigin(
      new URL(process.env.APP_ORIGIN ?? "http://localhost:5173"),
    ),
  );
  let inFlight = 0;
  const run =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    async (req, res) => {
      if (inFlight >= 4) {
        res.status(503).json({ error: "Checkout busy; retry shortly" });
        return;
      }
      inFlight++;
      try {
        localMockOnly();
        res.json(await fn(req, res));
      } catch (e) {
        if (e instanceof ResaleIntentError) {
          res.status(e.status).json({ error: e.message });
          return;
        }
        const code =
          typeof e === "object" && e !== null && "code" in e
            ? String(e.code)
            : "";
        if (["23505", "23514", "40001", "40P01", "55P03"].includes(code)) {
          res
            .status(409)
            .json({
              error: "Reservation, quote or listing changed; refresh checkout",
            });
          return;
        }
        console.error("[Resale checkout] Operation deferred");
        res
          .status(503)
          .json({
            error:
              "Checkout verification unavailable; refresh or retry the same request",
          });
      } finally {
        inFlight--;
      }
    };
  router.get(
    "/listing/:id",
    run((req, res) => {
      requireIntent(Object.keys(req.query).length === 0, "Invalid query", 400);
      return resaleCheckoutStatus(
        pool,
        actor(req, res),
        req.cookies?.[SESSION_COOKIE],
        parseIntent(uuidSchema, req.params.id),
      );
    }),
  );
  router.post(
    "/reserve",
    run((req, res) =>
      reserveResale(
        pool,
        actor(req, res),
        req.cookies?.[SESSION_COOKIE],
        req.body,
      ),
    ),
  );
  router.post(
    "/quote",
    run((req, res) =>
      quoteResale(
        pool,
        actor(req, res),
        req.cookies?.[SESSION_COOKIE],
        req.body,
      ),
    ),
  );
  router.post(
    "/pay",
    run((req, res) =>
      payResale(pool, actor(req, res), req.cookies?.[SESSION_COOKIE], req.body),
    ),
  );
  return router;
}
