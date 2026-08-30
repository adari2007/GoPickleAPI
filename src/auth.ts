import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";
import { pool } from "./db.js";
import { orgContext, s } from "./tenant.js";

const JWT_SECRET =
  process.env.JWT_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "gopickle-dev-secret");
if (!JWT_SECRET) {
  throw new Error("JWT_SECRET must be set in production.");
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
      superAdminId?: string;
    }
  }
}

// ── Tokens ───────────────────────────────────────────────────────────────────

export function signToken(p: { userId: string; orgId: string }): string {
  return jwt.sign({ kind: "org", userId: p.userId, orgId: p.orgId }, JWT_SECRET, {
    expiresIn: "30d"
  });
}

export function signSuperToken(p: { superAdminId: string }): string {
  return jwt.sign({ kind: "super", superAdminId: p.superAdminId }, JWT_SECRET, {
    expiresIn: "7d"
  });
}

function bearer(req: Request): string | null {
  const h = req.header("authorization");
  if (!h || !h.startsWith("Bearer ")) return null;
  return h.slice(7);
}

// ── Middleware ───────────────────────────────────────────────────────────────

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ message: "Authentication required." });
  let payload: any;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ message: "Invalid or expired token." });
  }
  if (payload.kind !== "org") {
    return res.status(401).json({ message: "Invalid token." });
  }
  const org = orgContext.getStore();
  if (!org) return res.status(500).json({ message: "No organization context." });
  if (payload.orgId !== org.id) {
    return res.status(403).json({ message: "Token does not belong to this organization." });
  }
  req.userId = payload.userId;
  next();
}

// Requires requireAuth to have run first. Loads the caller's row from the
// org's own schema — roles are per-org by construction.
export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.userId) return res.status(401).json({ message: "Authentication required." });
    const r = await pool.query(`SELECT role FROM ${s}.users WHERE id = $1`, [req.userId]);
    if (r.rows.length === 0) return res.status(401).json({ message: "Unknown user." });
    if (r.rows[0].role !== "ADMIN") {
      return res.status(403).json({ message: "Admin access required." });
    }
    next();
  } catch (err) {
    next(err);
  }
}

export async function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    const token = bearer(req);
    if (!token) return res.status(401).json({ message: "Authentication required." });
    let payload: any;
    try {
      payload = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({ message: "Invalid or expired token." });
    }
    if (payload.kind !== "super") {
      return res.status(401).json({ message: "Super admin access required." });
    }
    const r = await pool.query(
      `SELECT id FROM "gopickle_control".super_admins WHERE id = $1`,
      [payload.superAdminId]
    );
    if (r.rows.length === 0) {
      return res.status(401).json({ message: "Super admin access required." });
    }
    req.superAdminId = payload.superAdminId;
    next();
  } catch (err) {
    next(err);
  }
}
