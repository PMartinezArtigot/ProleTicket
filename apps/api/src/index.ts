import { network, assertRuntimeDatabase } from "./blockchain/network.js";

import "dotenv/config";

import express from "express";
import helmet from "helmet";
import pg from "pg";
import cookieParser from "cookie-parser";

import { createAuthRouter } from "./auth/auth.js";

import { createAdminRouter } from "./routes/admin.js";

import { createProfileRouter } from "./routes/profile.js";

import { createBlockchainRouter } from "./routes/blockchain.js";

import { createRoleSyncStatusRouter } from "./routes/roleSyncStatus.js";

import { createEventsRouter } from "./routes/events.js";

import { createVersionedBlockchainRouter } from "./routes/versionedBlockchain.js";

import { createEventsV2Router } from "./routes/eventsV2.js";

import { createPublicEventsRouter } from "./routes/publicEvents.js";

import { createPrimaryOrdersRouter } from "./routes/primaryOrders.js";

import { createPrimaryCheckoutRouter } from "./routes/primaryCheckout.js";

import { createMyTicketsRouter } from "./routes/myTickets.js";

import { createSellerListingsRouter } from "./routes/sellerListings.js";

import { createPublicResaleRouter } from './routes/publicResale.js';

import { createResaleCheckoutRouter } from './routes/resaleCheckout.js';

import { createVenueStaffRouter } from "./routes/venueStaff.js";

import { createAdmissionCredentialsRouter } from "./routes/admissionCredentials.js";

const { Pool } = pg;

const app = express();

const port = Number(
  process.env.PORT ?? 3001,
);

const pool = new Pool();

// ------------------------------------------------------------
// Global middleware
// ------------------------------------------------------------

app.use(helmet());

app.use(express.json({
  limit: "100kb",
}));

app.use(cookieParser());

// ------------------------------------------------------------
// Application and database health
// ------------------------------------------------------------

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      application: "ProleTicket",
      api: "online",
      database: "connected",
      environment: "development",
      network: network.mode,
      chainId: network.chainId,
    });
  } catch {
    res.status(503).json({
      application: "ProleTicket",
      api: "online",
      database: "unavailable",
    });
  }
});

// ------------------------------------------------------------
// Application routes
// ------------------------------------------------------------

app.use(
  "/api/auth",
  createAuthRouter(pool),
);

app.use(
  "/api/admin",
  createAdminRouter(pool),
);

app.use(
  "/api/admin/role-sync",
  createRoleSyncStatusRouter(pool),
);

app.use(
  "/api/profile",
  createProfileRouter(pool),
);

app.use(
  "/api/blockchain/versioned",
  createVersionedBlockchainRouter(pool),
);

app.use(
  "/api/blockchain",
  createBlockchainRouter(pool),
);

app.use(
  "/api/events", createEventsRouter(pool),
);

app.use(
  "/api/events-v2", createEventsV2Router(pool)
);

app.use(
    "/api/venue-staff",
    createVenueStaffRouter(pool)
);

app.use(
  "/api/admission",
  createAdmissionCredentialsRouter(pool)
);

app.use(
    "/api/public/events",
    createPublicEventsRouter(pool)
);

app.use(
    "/api/primary-orders",
    createPrimaryOrdersRouter(pool)
);

app.use(
    "/api/primary-checkout",
    createPrimaryCheckoutRouter(pool)
);

app.use(
    "/api/my-tickets",
    createMyTicketsRouter(pool)
);

app.use(
    "/api/resale-listings", 
    createSellerListingsRouter(pool)
);

app.use(
    '/api/public/resale',
    createPublicResaleRouter(pool)
);

app.use(
  '/api/resale-checkout',
   createResaleCheckoutRouter(pool)
);



// ------------------------------------------------------------
// Start the HTTP server
// ------------------------------------------------------------

await assertRuntimeDatabase(pool).catch(() => { console.error("API startup refused: check selected network/database and migration"); process.exit(1); });
app.listen(port, "127.0.0.1", () => {
  console.log(
    `ProleTicket API running on http://localhost:${port}`,
  );
});
