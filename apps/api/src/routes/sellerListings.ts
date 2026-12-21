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
import {
  listingEligibility,
  listingSubmissionSchema,
  localMockOnly,
  prepareSellerListing,
  sellerListingHistory,
  submitSellerListing,
  trustedActor,
} from "../services/sellerListings.js";
import {
  cancellationStatus,
  reserveCancellation,
  quoteCancellation,
  prepareCancellation,
  payCancellation,
} from "../services/resaleCancellation.js";
export { listingSubmissionSchema };

function actor(req: Request, res: Response) {
  const a = trustedActor(res.locals.auth as AuthenticatedUser);
  const expectedUserId = parseIntent(uuidSchema, req.get("x-expected-user-id"));
  const expectedWallet = parseIntent(
    walletSchema,
    req.get("x-expected-wallet"),
  );
  requireIntent(
    a.userId === expectedUserId && equalHex(a.address, expectedWallet),
    "Session identity changed; sign in again",
  );
  return a;
}
const run =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try {
      localMockOnly();
      await fn(req, res);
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
            error:
              "Listing or ticket state changed; refresh or retry with the same signed request",
          });
        return;
      }
      // Never log signatures, signed typed data, SQL values or private ticket details.
      console.error("[Seller listings] Operation failed");
      res
        .status(503)
        .json({
          error:
            "Seller listing service unavailable; retry the same signed request",
        });
    }
  };
export function createSellerListingsRouter(pool: Pool) {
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
      message: { error: "Too many seller listing requests" },
    }),
  );
  router.use(
    requireSession(pool),
    requireRole("CUSTOMER"),
    requireTrustedOrigin(
      new URL(process.env.APP_ORIGIN ?? "http://localhost:5173"),
    ),
  );
  router.get(
    "/cancellation/listing/:id",
    run(async (req, res) => {
      requireIntent(Object.keys(req.query).length === 0, "Invalid query", 400);
      res.json(
        await cancellationStatus(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parseIntent(uuidSchema, req.params.id),
        ),
      );
    }),
  );
  for (const [path, handler] of [
    ["/cancellation/reserve", reserveCancellation],
    ["/cancellation/quote", quoteCancellation],
    ["/cancellation/prepare", prepareCancellation],
    ["/cancellation/pay", payCancellation],
  ] as const) {
    router.post(
      path,
      run(async (req, res) => {
        res.json(
          await handler(
            pool,
            actor(req, res),
            req.cookies?.[SESSION_COOKIE],
            req.body,
          ),
        );
      }),
    );
  }
  router.post(
    "/eligibility",
    run(async (req, res) => {
      res.json(
        await listingEligibility(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          req.body,
        ),
      );
    }),
  );
  router.post(
    "/prepare",
    run(async (req, res) => {
      res.json(
        await prepareSellerListing(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          req.body,
        ),
      );
    }),
  );
  router.post(
    "/",
    run(async (req, res) => {
      const result = await submitSellerListing(
        pool,
        actor(req, res),
        req.cookies?.[SESSION_COOKIE],
        req.body,
      );
      res.status(result.created ? 201 : 200).json(result.listing);
    }),
  );
  router.get(
    "/mine",
    run(async (req, res) => {
      res.json(
        await sellerListingHistory(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          req.query,
        ),
      );
    }),
  );
  return router;
}
