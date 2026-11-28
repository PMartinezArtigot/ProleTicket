
import { Router } from "express";

import type { Pool } from "pg";

import {
  getAddress,
} from "viem";

import {
  requireSession,
  requireRole,
} from "../middleware/authorize.js";

import type {
  AuthenticatedUser,
} from "../auth/session.js";

import {
  LOCAL_CHAIN_ID,
} from "../blockchain/client.js";

import {
  getBlockchainHealth,
  getOrganizerAuthorization,
} from "../blockchain/eventManager.js";

export function createBlockchainRouter(
  pool: Pool,
) {
  const router = Router();

  // Blockchain and authorization state
  // must not be cached by the browser.
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");

    next();
  });

  // ----------------------------------------------------------
  // GET /api/blockchain/health
  // ----------------------------------------------------------

  router.get("/health", async (_req, res) => {
    try {
      const health =
        await getBlockchainHealth();

      res.json({
        application: "ProleTicket",
        blockchain: health,
      });
    } catch (error) {
      console.error(
        "[Blockchain health]",
        error instanceof Error
          ? error.message
          : "Unknown blockchain error",
      );

      res.status(503).json({
        application: "ProleTicket",

        blockchain: {
          status: "UNAVAILABLE",

          chainId: LOCAL_CHAIN_ID,

          error:
            "Blockchain deployment unavailable or invalid",
        },
      });
    }
  });

  // ----------------------------------------------------------
  // GET /api/blockchain/organizer
  // ----------------------------------------------------------

  router.get(
    "/organizer",

    requireSession(pool),

    requireRole("ORGANIZER"),

    async (_req, res) => {
      const actor =
        res.locals.auth as AuthenticatedUser;

      if (actor.chainId !== LOCAL_CHAIN_ID) {
        res.status(409).json({
          error:
            "Authenticate on the local Hardhat network",
        });

        return;
      }

      try {
        const authorization =
          await getOrganizerAuthorization(
            getAddress(actor.address),
          );

        res.json({
          userId: actor.userId,

          address: authorization.address,

          chainId: authorization.chainId,

          blockNumber: authorization.blockNumber,

          applicationOrganizer: true,

          permissions: authorization.permissions,
        });
      } catch (error) {
        console.error(
          "[Organizer authorization]",
          error instanceof Error
            ? error.message
            : "Unknown blockchain error",
        );

        res.status(503).json({
          error:
            "Unable to verify blockchain authorization",
        });
      }
    },
  );

  return router;
}
