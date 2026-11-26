import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { readSession, SESSION_COOKIE, type AuthenticatedUser, type Role } from "../auth/session.js";

export function requireSession(pool: Pool): RequestHandler {
  return async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const user = await readSession(pool, req.cookies?.[SESSION_COOKIE]);
    if (!user) {
      res.status(401).json({ error: "Not authenticated or session expired" });
      return;
    }
    res.locals.auth = user;
    next();
  };
}

export function requireRole(role: Role): RequestHandler {
  return (_req, res, next) => {
    const user = res.locals.auth as AuthenticatedUser | undefined;
    if (!user) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }
    if (!user.roles.includes(role)) {
      res.status(403).json({ error: "Insufficient permissions" });
      return;
    }
    next();
  };
}

// Apply this to protected routers that change application state.
export function requireTrustedOrigin(origin: URL): RequestHandler {
  return (req, res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) &&
        req.get("origin") !== origin.origin) {
      res.status(403).json({ error: "Invalid request origin" });
      return;
    }
    next();
  };
}
