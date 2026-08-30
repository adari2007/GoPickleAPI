import type { Express } from "express";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import { z } from "zod";
import { pool } from "./db.js";
import { bustOrgCache, rowToOrg } from "./tenant.js";
import { requireSuperAdmin, signSuperToken } from "./auth.js";
import { logoDataSchema, publicOrg, settingsSchema, themeSchema } from "./orgs.js";

const CONTROL = `"gopickle_control"`;

const featuresSchema = z.object({
  buddies: z.boolean().optional(),
  clubs: z.boolean().optional(),
  games: z.boolean().optional(),
  tournaments: z.boolean().optional(),
  leagues: z.boolean().optional(),
  quickPlay: z.boolean().optional()
}).strict();

export function registerSuperRoutes(app: Express) {
  // ── Super admin login (platform-level, lives in the control schema) ───────
  app.post("/super/login", async (req, res, next) => {
    try {
      const parsed = z.object({ email: z.string().email(), password: z.string() }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Provide email and password." });
      const r = await pool.query(
        `SELECT * FROM ${CONTROL}.super_admins WHERE lower(email) = lower($1)`,
        [parsed.data.email]
      );
      const row = r.rows[0];
      const ok = row ? await bcrypt.compare(parsed.data.password, row.password_hash) : false;
      if (!ok) return res.status(401).json({ message: "Invalid credentials." });
      return res.json({ token: signSuperToken({ superAdminId: row.id }) });
    } catch (err) {
      next(err);
    }
  });

  // ── Change own password ───────────────────────────────────────────────────
  app.patch("/super/password", requireSuperAdmin, async (req, res, next) => {
    try {
      const parsed = z.object({ currentPassword: z.string(), newPassword: z.string().min(8) }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Provide currentPassword and a newPassword of at least 8 characters." });
      const r = await pool.query(`SELECT password_hash FROM ${CONTROL}.super_admins WHERE id=$1`, [req.superAdminId]);
      if (r.rows.length === 0) return res.status(404).json({ message: "Super admin not found." });
      const ok = await bcrypt.compare(parsed.data.currentPassword, r.rows[0].password_hash);
      if (!ok) return res.status(403).json({ message: "Current password is incorrect." });
      const hash = await bcrypt.hash(parsed.data.newPassword, 10);
      await pool.query(`UPDATE ${CONTROL}.super_admins SET password_hash=$1 WHERE id=$2`, [hash, req.superAdminId]);
      return res.json({ message: "Password updated." });
    } catch (err) {
      next(err);
    }
  });

  // ── Super admin management ────────────────────────────────────────────────
  app.get("/super/admins", requireSuperAdmin, async (_req, res, next) => {
    try {
      const r = await pool.query(`SELECT id, email, created_at FROM ${CONTROL}.super_admins ORDER BY created_at ASC`);
      return res.json({ admins: r.rows.map((row) => ({ id: row.id, email: row.email, createdAt: row.created_at })) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/super/admins", requireSuperAdmin, async (req, res, next) => {
    try {
      const parsed = z.object({ email: z.string().email(), password: z.string().min(8) }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Provide email and a password of at least 8 characters." });
      const hash = await bcrypt.hash(parsed.data.password, 10);
      const id = `sa_${nanoid(8)}`;
      try {
        await pool.query(
          `INSERT INTO ${CONTROL}.super_admins (id, email, password_hash) VALUES ($1, lower($2), $3)`,
          [id, parsed.data.email, hash]
        );
      } catch (err: any) {
        if (err?.code === "23505") return res.status(409).json({ message: "A super admin with this email already exists." });
        throw err;
      }
      return res.status(201).json({ admin: { id, email: parsed.data.email.toLowerCase() } });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/super/admins/:id", requireSuperAdmin, async (req, res, next) => {
    try {
      const count = await pool.query(`SELECT count(*)::int AS n FROM ${CONTROL}.super_admins`);
      if (count.rows[0].n <= 1) return res.status(400).json({ message: "The platform must keep at least one super admin." });
      const r = await pool.query(`DELETE FROM ${CONTROL}.super_admins WHERE id=$1 RETURNING id`, [req.params.id]);
      if (r.rows.length === 0) return res.status(404).json({ message: "Super admin not found." });
      return res.json({ message: "Super admin removed." });
    } catch (err) {
      next(err);
    }
  });

  // ── List all organizations ────────────────────────────────────────────────
  app.get("/super/orgs", requireSuperAdmin, async (_req, res, next) => {
    try {
      const r = await pool.query(`SELECT * FROM ${CONTROL}.orgs ORDER BY created_at ASC`);
      return res.json({ orgs: r.rows.map((row) => publicOrg(rowToOrg(row))) });
    } catch (err) {
      next(err);
    }
  });

  // ── Update an org: features, theme, name, logo, status ────────────────────
  app.patch("/super/orgs/:slug", requireSuperAdmin, async (req, res, next) => {
    try {
      const bodySchema = z.object({
        name: z.string().min(2).max(80).optional(),
        logoUrl: z.string().url().max(500).nullable().optional(),
        logoData: logoDataSchema.nullable().optional(),
        theme: themeSchema.optional(),
        features: featuresSchema.optional(),
        settings: settingsSchema.optional(),
        status: z.enum(["READY", "SUSPENDED"]).optional()
      });
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Invalid organization update." });
      const { name, logoUrl, logoData, theme, features, settings, status } = parsed.data;

      const existing = await pool.query(`SELECT * FROM ${CONTROL}.orgs WHERE slug = $1`, [req.params.slug]);
      if (existing.rows.length === 0) return res.status(404).json({ message: "Unknown organization." });

      const sets: string[] = [];
      const vals: any[] = [];
      if (name !== undefined) { vals.push(name); sets.push(`name = $${vals.length}`); }
      if (logoUrl !== undefined) { vals.push(logoUrl); sets.push(`logo_url = $${vals.length}`); }
      if (logoData !== undefined) { vals.push(logoData); sets.push(`logo_data = $${vals.length}`); }
      if (theme !== undefined) { vals.push(JSON.stringify(theme)); sets.push(`theme = $${vals.length}`); }
      if (features !== undefined) {
        // Merge over stored features so a single toggle doesn't reset the rest.
        const merged = { ...(existing.rows[0].features ?? {}), ...features };
        vals.push(JSON.stringify(merged));
        sets.push(`features = $${vals.length}`);
      }
      if (settings !== undefined) {
        const merged = { ...(existing.rows[0].settings ?? {}), ...settings };
        vals.push(JSON.stringify(merged));
        sets.push(`settings = $${vals.length}`);
      }
      if (status !== undefined) { vals.push(status); sets.push(`status = $${vals.length}`); }
      if (sets.length === 0) return res.status(400).json({ message: "Nothing to update." });

      vals.push(req.params.slug);
      const r = await pool.query(
        `UPDATE ${CONTROL}.orgs SET ${sets.join(", ")} WHERE slug = $${vals.length} RETURNING *`,
        vals
      );
      bustOrgCache(req.params.slug);
      return res.json({ org: publicOrg(rowToOrg(r.rows[0])) });
    } catch (err) {
      next(err);
    }
  });
}
