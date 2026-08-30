import type { Express, NextFunction, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import { z } from "zod";
import { initDb, pool } from "./db.js";
import {
  DEFAULT_FEATURES, Org, RESERVED_SLUGS, SLUG_RE, bustOrgCache, getOrgBySlug,
  orgContext, rowToOrg, s, schemaNameForSlug
} from "./tenant.js";
import { requireAdmin, requireAuth, requireSuperAdmin } from "./auth.js";
import { PLAN_CATALOG } from "./tenant.js";

const CONTROL = `"gopickle_control"`;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const themeSchema = z.object({
  primary: hexColor.optional(),
  accent: hexColor.optional(),
  bg: hexColor.optional(),
  preset: z.string().max(30).optional()
}).strict();

export function publicOrg(org: Org) {
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    logoUrl: org.logoUrl,
    theme: org.theme,
    features: org.features,
    settings: org.settings,
    billing: org.billing,
    status: org.status,
    createdAt: org.createdAt
  };
}

export const settingsSchema = z.object({
  defaultTournamentMode: z.enum(["none", "active", "specific"]).optional(),
  defaultTournamentId: z.string().max(60).nullable().optional()
}).strict();

export const logoDataSchema = z.string().regex(/^data:image\//).max(1_300_000);

// Resolves the org from the :slug path param (instead of the X-Org-Slug
// header) and enters its context, so requireAuth/requireAdmin and org-schema
// queries work on these management routes.
function resolveParamOrg(req: Request, res: Response, next: NextFunction) {
  const slug = req.params.slug;
  if (!slug || !SLUG_RE.test(slug)) {
    return res.status(400).json({ message: "Invalid organization slug." });
  }
  getOrgBySlug(slug)
    .then((org) => {
      if (!org || org.status !== "READY") {
        return res.status(404).json({ message: "Unknown organization." });
      }
      orgContext.run(org, next);
    })
    .catch(next);
}

export function registerOrgRoutes(app: Express) {
  // ── Create an organization (platform super admin only) ────────────────────
  app.post("/orgs", requireSuperAdmin, async (req, res, next) => {
    try {
      const bodySchema = z.object({
        slug: z.string(),
        name: z.string().min(2).max(80),
        logoUrl: z.string().url().max(500).optional(),
        theme: themeSchema.optional(),
        admin: z.object({
          name: z.string().min(2),
          email: z.string().email().optional(),
          phone: z.string().min(7).optional(),
          password: z.string().min(6)
        })
      });
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success || (!parsed.data.admin.email && !parsed.data.admin.phone)) {
        return res.status(400).json({ message: "Provide slug, name, and an admin with name, password, and email or phone." });
      }
      const { slug, name, logoUrl, theme, admin } = parsed.data;
      if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
        return res.status(400).json({ message: "Slug must be 3-40 chars of lowercase letters, digits, and hyphens, and not a reserved word." });
      }

      const orgId = `o_${nanoid(8)}`;
      const schemaName = schemaNameForSlug(slug);
      try {
        await pool.query(
          `INSERT INTO ${CONTROL}.orgs (id, slug, name, logo_url, theme, features, schema_name, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'PROVISIONING')`,
          [orgId, slug, name, logoUrl ?? null, JSON.stringify(theme ?? {}), JSON.stringify(DEFAULT_FEATURES), schemaName]
        );
      } catch (err: any) {
        if (err?.code === "23505") {
          return res.status(409).json({ message: "An organization with this slug already exists." });
        }
        throw err;
      }

      let userId: string;
      try {
        await initDb(schemaName);
        const passwordHash = await bcrypt.hash(admin.password, 10);
        userId = `u_${nanoid(8)}`;
        await pool.query(
          `INSERT INTO "${schemaName}".users (id, name, email, phone, buddy_ids, password_hash, role)
           VALUES ($1, $2, $3, $4, '{}', $5, 'ADMIN')`,
          [userId, admin.name, admin.email ?? null, admin.phone ?? null, passwordHash]
        );
        await pool.query(`UPDATE ${CONTROL}.orgs SET status = 'READY' WHERE id = $1`, [orgId]);
      } catch (err) {
        // initDb is idempotent, so a retry after cleanup is safe.
        await pool.query(`DELETE FROM ${CONTROL}.orgs WHERE id = $1`, [orgId]).catch(() => {});
        throw err;
      }

      bustOrgCache(slug);
      const org = await getOrgBySlug(slug);
      return res.status(201).json({
        org: org ? publicOrg(org) : null,
        user: { id: userId, name: admin.name, email: admin.email, phone: admin.phone, role: "ADMIN" }
      });
    } catch (err) {
      next(err);
    }
  });

  // ── Public branding (login page needs this before any auth) ───────────────
  app.get("/orgs/:slug/branding", async (req, res, next) => {
    try {
      const slug = req.params.slug;
      if (!SLUG_RE.test(slug)) return res.status(400).json({ message: "Invalid organization slug." });
      const org = await getOrgBySlug(slug);
      if (!org || org.status !== "READY") {
        return res.status(404).json({ message: "Unknown organization." });
      }
      res.set("Cache-Control", "no-store");
      return res.json({
        slug: org.slug,
        name: org.name,
        logoUrl: org.logoUrl,
        theme: org.theme,
        features: org.features,
        settings: org.settings
      });
    } catch (err) {
      next(err);
    }
  });

  // ── Org admin: update branding (not features — super admin only) ──────────
  app.patch("/orgs/:slug", resolveParamOrg, requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const bodySchema = z.object({
        name: z.string().min(2).max(80).optional(),
        logoUrl: z.string().url().max(500).nullable().optional(),
        logoData: logoDataSchema.nullable().optional(),
        theme: themeSchema.optional(),
        settings: settingsSchema.optional()
      });
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Invalid organization update." });
      const org = orgContext.getStore()!;
      const { name, logoUrl, logoData, theme, settings } = parsed.data;

      const sets: string[] = [];
      const vals: any[] = [];
      if (name !== undefined) { vals.push(name); sets.push(`name = $${vals.length}`); }
      if (logoUrl !== undefined) { vals.push(logoUrl); sets.push(`logo_url = $${vals.length}`); }
      if (logoData !== undefined) { vals.push(logoData); sets.push(`logo_data = $${vals.length}`); }
      if (theme !== undefined) { vals.push(JSON.stringify(theme)); sets.push(`theme = $${vals.length}`); }
      if (settings !== undefined) { vals.push(JSON.stringify({ ...org.settings, ...settings })); sets.push(`settings = $${vals.length}`); }
      if (sets.length === 0) return res.status(400).json({ message: "Nothing to update." });
      vals.push(org.id);
      const r = await pool.query(
        `UPDATE ${CONTROL}.orgs SET ${sets.join(", ")} WHERE id = $${vals.length} RETURNING *`,
        vals
      );
      bustOrgCache(org.slug);
      return res.json({ org: publicOrg(rowToOrg(r.rows[0])) });
    } catch (err) {
      next(err);
    }
  });

  // ── Org admin: view current plan (read-only; assigned by a super admin) ───
  app.get("/orgs/:slug/plan", resolveParamOrg, requireAuth, requireAdmin, async (_req, res) => {
    const org = orgContext.getStore()!;
    if (!org.billing) return res.json({ plan: null });
    const plan = PLAN_CATALOG[org.billing.planId];
    return res.json({
      plan: {
        id: plan.id,
        label: plan.label,
        pricePaid: org.billing.pricePaid,
        startedAt: org.billing.startedAt,
        expiresAt: org.billing.expiresAt,
        creditsRemaining: org.billing.creditsRemaining
      }
    });
  });

  // ── Org admin: members & roles ────────────────────────────────────────────
  app.get("/orgs/:slug/members", resolveParamOrg, requireAuth, requireAdmin, async (_req, res, next) => {
    try {
      const r = await pool.query(
        `SELECT id, name, email, phone, role, dupr_rating FROM ${s}.users ORDER BY name ASC`
      );
      return res.json({
        members: r.rows.map((row) => ({
          id: row.id,
          name: row.name,
          email: row.email,
          phone: row.phone,
          role: row.role ?? "MEMBER",
          duprRating: row.dupr_rating == null ? undefined : parseFloat(row.dupr_rating)
        }))
      });
    } catch (err) {
      next(err);
    }
  });

  app.patch("/orgs/:slug/members/:userId/role", resolveParamOrg, requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const parsed = z.object({ role: z.enum(["ADMIN", "MEMBER"]) }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Role must be ADMIN or MEMBER." });
      const targetId = req.params.userId;
      if (parsed.data.role === "MEMBER") {
        const admins = await pool.query(
          `SELECT id FROM ${s}.users WHERE role = 'ADMIN' AND id <> $1 LIMIT 1`,
          [targetId]
        );
        if (admins.rows.length === 0) {
          return res.status(400).json({ message: "An organization must keep at least one admin." });
        }
      }
      const r = await pool.query(
        `UPDATE ${s}.users SET role = $1 WHERE id = $2 RETURNING id, name, role`,
        [parsed.data.role, targetId]
      );
      if (r.rows.length === 0) return res.status(404).json({ message: "User not found." });
      return res.json({ member: r.rows[0] });
    } catch (err) {
      next(err);
    }
  });
}
