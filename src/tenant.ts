import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import { pool } from "./db.js";

// ── Types ────────────────────────────────────────────────────────────────────

export interface OrgFeatures {
  buddies: boolean;
  clubs: boolean;
  games: boolean;
  tournaments: boolean;
  leagues: boolean;
  quickPlay: boolean;
}

export interface OrgTheme {
  primary?: string;
  accent?: string;
  bg?: string;
  preset?: string;
}

export interface OrgSettings {
  defaultTournamentMode?: "none" | "active" | "specific";
  defaultTournamentId?: string;
}

export interface Org {
  id: string;
  slug: string;
  name: string;
  logoUrl: string | null;
  theme: OrgTheme;
  features: OrgFeatures;
  settings: OrgSettings;
  schemaName: string;
  status: string;
  createdAt?: string;
}

export const DEFAULT_FEATURES: OrgFeatures = {
  buddies: true,
  clubs: true,
  games: true,
  tournaments: true,
  leagues: true,
  quickPlay: true
};

// ── Org context (AsyncLocalStorage) ──────────────────────────────────────────

export const orgContext = new AsyncLocalStorage<Org>();

export function currentOrg(): Org {
  const org = orgContext.getStore();
  if (!org) throw new Error("No organization context.");
  return org;
}

// Quoted schema identifier for the current request's org. Template literals
// invoke toString(), so the ~350 `${s}.table` sites resolve per-request.
// Throwing outside a tenant context is a deliberate tripwire: any query that
// runs without an org would otherwise silently hit the wrong schema.
export const s = {
  toString(): string {
    const org = orgContext.getStore();
    if (!org) {
      throw new Error("No organization context — query attempted outside a tenant-scoped request.");
    }
    return `"${org.schemaName}"`;
  }
};

// ── Slugs & schema names ─────────────────────────────────────────────────────

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

export const RESERVED_SLUGS = new Set([
  "orgs", "super", "health", "auth", "api", "admin",
  "app", "www", "assets", "static", "login", "register"
]);

// Server-generated; never interpolate raw request input into SQL identifiers.
export function schemaNameForSlug(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error(`Invalid slug: ${slug}`);
  return "org_" + slug.replace(/-/g, "_");
}

// ── Org registry lookup with cache ───────────────────────────────────────────

const CONTROL = `"gopickle_control"`;
const CACHE_TTL_MS = 60_000;
const orgCache = new Map<string, { org: Org; fetchedAt: number }>();

export function bustOrgCache(slug: string) {
  orgCache.delete(slug);
}

export function rowToOrg(row: any): Org {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    // An uploaded logo (data URL) takes precedence over an external URL.
    logoUrl: row.logo_data ?? row.logo_url ?? null,
    theme: row.theme ?? {},
    features: { ...DEFAULT_FEATURES, ...(row.features ?? {}) },
    settings: row.settings ?? {},
    schemaName: row.schema_name,
    status: row.status,
    createdAt: row.created_at
  };
}

export async function getOrgBySlug(slug: string): Promise<Org | null> {
  const hit = orgCache.get(slug);
  if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) return hit.org;
  const res = await pool.query(`SELECT * FROM ${CONTROL}.orgs WHERE slug = $1`, [slug]);
  if (res.rows.length === 0) return null;
  const org = rowToOrg(res.rows[0]);
  orgCache.set(slug, { org, fetchedAt: Date.now() });
  return org;
}

// ── Middleware ───────────────────────────────────────────────────────────────

export function tenantResolver(req: Request, res: Response, next: NextFunction) {
  const slug = req.header("x-org-slug");
  if (!slug || !SLUG_RE.test(slug)) {
    return res.status(400).json({ message: "Missing or invalid X-Org-Slug header." });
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

const FEATURE_PREFIXES: Array<[RegExp, keyof OrgFeatures]> = [
  [/^\/buddies(\/|$)/, "buddies"],
  [/^\/(clubs|club-invites|club-join-requests|club-sessions)(\/|$)/, "clubs"],
  [/^\/games(\/|$)/, "games"],
  [/^\/(tournaments|tournament-matches|tournament-partner-invites)(\/|$)/, "tournaments"],
  [/^\/(leagues|league-weeks|league-week-results)(\/|$)/, "leagues"],
  [/^\/quick-play(\/|$)/, "quickPlay"]
];

export function featureGate(req: Request, res: Response, next: NextFunction) {
  const org = orgContext.getStore();
  if (!org) return next();
  for (const [re, key] of FEATURE_PREFIXES) {
    if (re.test(req.path)) {
      if (org.features[key] === false) {
        return res.status(403).json({ message: "This feature is not enabled for your organization." });
      }
      break;
    }
  }
  next();
}

export function runWithOrg<T>(org: Org, fn: () => T): T {
  return orgContext.run(org, fn);
}
