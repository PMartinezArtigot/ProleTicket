import "dotenv/config";
import express from "express";
import helmet from "helmet";
import pg from "pg";
import cookieParser from "cookie-parser";
import { createAuthRouter } from "./auth/auth.js";
import { createAdminRouter } from "./routes/admin.js";

const { Pool } = pg;

const app = express();
const port = Number(process.env.PORT ?? 3001);

const pool = new Pool();

// Global middleware
app.use(helmet());
app.use(express.json({ limit: "100kb" }));
app.use(cookieParser());

// Health endpoint
app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      application: "ProleTicket",
      api: "online",
      database: "connected",
      environment: "development"
    });
  } catch {
    res.status(503).json({
      application: "ProleTicket",
      api: "online",
      database: "unavailable"
    });
  }
});

// Authentication and administration routes
app.use("/api/auth", createAuthRouter(pool));
app.use("/api/admin", createAdminRouter(pool));

// Start the HTTP server
app.listen(port, "127.0.0.1", () => {
  console.log(
    `ProleTicket API running on http://localhost:${port}`
  );
});
