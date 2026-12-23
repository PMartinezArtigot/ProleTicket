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
  StaffError,
  demand,
  equal,
  parse,
  uuidSchema,
  walletSchema,
} from "../blockchain/venueStaffPolicy.js";
import { confirmAdmissionSchema } from "../blockchain/admissionReceiptPolicy.js";
import { confirmAdmission } from "../services/admissionRedemption.js";
import { listStaffAdmissionEvents } from "../services/staffAdmissionEvents.js";
import { ResaleIntentError } from "../blockchain/resaleIntents.js";
import {
  createChallengeSchema,
  prepareCredentialSchema,
  signedCredentialSchema,
} from "../blockchain/admissionCredentialPolicy.js";
import {
  createAdmissionChallenge,
  prepareAdmissionCredential,
  authorizeAdmissionCredential,
  verifyAdmissionCredential,
} from "../services/admissionCredentials.js";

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
      demand(Object.keys(req.query).length === 0, "Invalid query", 400);
      await fn(req, res);
    } catch (e) {
      if (e instanceof StaffError || e instanceof ResaleIntentError) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      const code =
        typeof e === "object" && e !== null && "code" in e
          ? String(e.code)
          : "";
      if (
        ["23505", "23503", "23514", "40001", "40P01", "55P03"].includes(code)
      ) {
        res
          .status(409)
          .json({
            error:
              "Admission state changed; refresh and retry with a current challenge",
          });
        return;
      }
      // Never log challenge, signature, request body, SQL values, holder details or RPC calldata.
      console.error("[Admission credentials] Verification failed");
      res
        .status(503)
        .json({ error: "Admission credential verification unavailable" });
    }
  };
export function createAdmissionCredentialsRouter(pool: Pool) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(
    rateLimit({
      windowMs: 60000,
      // The private HTTPS gateway is a shared upstream IP. Keep a coarse abuse cap;
      // the per-account limit below retains the original 60 requests/minute.
      limit: 240,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many admission requests" },
    }),
  );
  router.use(
    requireSession(pool),
    rateLimit({
      windowMs: 60000,
      limit: 60,
      keyGenerator: (_req, res) =>
        (res.locals.auth as AuthenticatedUser).userId,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many admission requests" },
    }),
    requireTrustedOrigin(
      new URL(process.env.APP_ORIGIN ?? "http://localhost:5173"),
    ),
  );
  router.post(
    "/staff/events",
    requireRole("VENUE_STAFF"),
    run(async (req, res) => {
      const body = req.body;
      demand(
        body &&
          typeof body === "object" &&
          !Array.isArray(body) &&
          Object.keys(body).every((key) => key === "after"),
        "Invalid event list request",
        400,
      );
      const after =
        body.after === undefined ? undefined : parse(uuidSchema, body.after);
      res.json(
        await listStaffAdmissionEvents(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          after,
        ),
      );
    }),
  );
  router.post(
    "/staff/challenges",
    requireRole("VENUE_STAFF"),
    run(async (req, res) => {
      const data = parse(createChallengeSchema, req.body);
      res.json(
        await createAdmissionChallenge(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          data.eventUuid,
          data.benefitBit ?? 0,
        ),
      );
    }),
  );
  router.post(
    "/holder/prepare",
    requireRole("CUSTOMER"),
    run(async (req, res) => {
      res.json(
        await prepareAdmissionCredential(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parse(prepareCredentialSchema, req.body),
        ),
      );
    }),
  );
  router.post(
    "/holder/authorize",
    requireRole("CUSTOMER"),
    run(async (req, res) => {
      res.json(
        await authorizeAdmissionCredential(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parse(signedCredentialSchema, req.body),
        ),
      );
    }),
  );
  router.post(
    "/staff/verify",
    requireRole("VENUE_STAFF"),
    run(async (req, res) => {
      res.json(
        await verifyAdmissionCredential(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parse(signedCredentialSchema, req.body),
        ),
      );
    }),
  );
  router.post(
    "/staff/confirm",
    run(async (req, res) => {
      res.json(
        await confirmAdmission(
          pool,
          actor(req, res),
          req.cookies?.[SESSION_COOKIE],
          parse(confirmAdmissionSchema, req.body),
        ),
      );
    }),
  );
  return router;
}
