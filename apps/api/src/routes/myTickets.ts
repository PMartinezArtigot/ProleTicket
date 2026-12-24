import { CHAIN_ID } from "../blockchain/network.js";
import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import type { Pool } from "pg";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import {
  requireSession,
  requireRole,
  requireTrustedOrigin,
} from "../middleware/authorize.js";
import { SESSION_COOKIE } from "../auth/session.js";
import type { AuthenticatedUser } from "../auth/session.js";
import {
  ResaleIntentError as EventError,
  equalHex as same,
} from "../blockchain/resaleIntents.js";

import { listMyTickets, updateAssistance } from "../services/myTickets.js";
const uuid = z
  .string()
  .uuid()
  .transform((x) => x.toLowerCase());
const identitySchema = z
  .object({
    expectedUserId: uuid,
    expectedWallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  })
  .strict();
export const assistanceEditSchema = identitySchema
  .extend({
    expectedOwnerGeneration: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,18})$/)
      .refine(
        (v) =>
          /^(0|[1-9][0-9]{0,18})$/.test(v) && BigInt(v) <= 9223372036854775807n,
      ),
    expectedRevision: z.number().int().min(0).max(2147483646),
    selections: z
      .array(
        z
          .number()
          .int()
          .refine((n) => [1, 2, 4, 8, 16, 32, 64].includes(n)),
      )
      .max(7)
      .refine((a) => new Set(a).size === a.length),
  })
  .strict();
const query = z.object({ after: uuid.optional() }).strict();
function parse<S extends z.ZodTypeAny>(s: S, raw: unknown): z.output<S> {
  const r = s.safeParse(raw);
  if (!r.success) throw new EventError(400, "Invalid ticket request");
  return r.data;
}
function actor(req: Request, res: Response) {
  const a = res.locals.auth as AuthenticatedUser;
  const identity = parse(identitySchema, {
    expectedUserId: req.get("x-expected-user-id"),
    expectedWallet: req.get("x-expected-wallet"),
  });
  if (
    a.chainId !== CHAIN_ID ||
    a.userId !== identity.expectedUserId ||
    !same(a.address, identity.expectedWallet)
  )
    throw new EventError(
      409,
      "Connect and sign in with the matching local wallet",
    );
  return a;
}
const run =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof EventError) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      console.error("[My Tickets] Verification or operation failed");
      res
        .status(503)
        .json({ error: "Ticket service unavailable; refresh before retrying" });
    }
  };
export function createMyTicketsRouter(pool: Pool) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(
    rateLimit({
      windowMs: 60000,
      limit: 30,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many ticket requests" },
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
    "/mine",
    run(async (req, res) => {
      const a = actor(req, res);
      res.json(
        await listMyTickets(
          pool,
          a,
          req.cookies?.[SESSION_COOKIE],
          parse(query, req.query).after,
        ),
      );
    }),
  );
  router.post(
    "/:id/assistance",
    run(async (req, res) => {
      const a = actor(req, res);
      const b = parse(assistanceEditSchema, req.body);
      if (a.userId !== b.expectedUserId || !same(a.address, b.expectedWallet))
        throw new EventError(409, "Session identity changed");
      res.json(
        await updateAssistance(
          pool,
          a,
          req.cookies?.[SESSION_COOKIE],
          parse(uuid, req.params.id),
          b.selections,
          b.expectedRevision,
          b.expectedOwnerGeneration,
        ),
      );
    }),
  );
  return router;
}
