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
  billing?: OrgBilling;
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

// ── Plan catalog ──────────────────────────────────────────────────────────────
// Community is the always-free default: Buddies/Clubs/Games/Quick Play. Every
// other plan additionally unlocks Tournaments and/or Leagues for a priced,
// time-boxed (or credit-boxed) window. Payment is confirmed out-of-band by a
// super admin — same manual pattern as tournament payment-proof review — and
// recorded here for bookkeeping and enforcement.
export type PlanId =
  | "community"
  | "single_tournament"
  | "tournament_3pack"
  | "annual_unlimited"
  | "monthly_flex"
  | "annual_full"
  | "enterprise";

export interface PlanDef {
  id: PlanId;
  label: string;
  price: number | null; // null = custom/contracted (enterprise)
  billingCycle: "free" | "one_time" | "monthly" | "annual" | "custom";
  unlockedFeatures: Array<"tournaments" | "leagues">;
  credits: number | null; // null = unlimited while the plan is active
  expiryDays: number | null; // null = no automatic expiry
}

export const PLAN_CATALOG: Record<PlanId, PlanDef> = {
  community:          { id: "community",          label: "Community (Free)",                    price: 0,    billingCycle: "free",     unlockedFeatures: [],                     credits: null, expiryDays: null },
  single_tournament:  { id: "single_tournament",   label: "Single Tournament",                   price: 30,   billingCycle: "one_time", unlockedFeatures: ["tournaments"],        credits: 1,    expiryDays: 60 },
  tournament_3pack:   { id: "tournament_3pack",    label: "Tournament 3-Pack",                   price: 75,   billingCycle: "one_time", unlockedFeatures: ["tournaments"],        credits: 3,    expiryDays: 365 },
  annual_unlimited:   { id: "annual_unlimited",    label: "Annual — Unlimited Tournaments",       price: 99,   billingCycle: "annual",   unlockedFeatures: ["tournaments"],        credits: null, expiryDays: 365 },
  monthly_flex:       { id: "monthly_flex",        label: "Monthly Flex (Tournaments + Leagues)", price: 18,   billingCycle: "monthly",  unlockedFeatures: ["tournaments", "leagues"], credits: null, expiryDays: 30 },
  annual_full:        { id: "annual_full",         label: "Annual — Full Organizer",             price: 179,  billingCycle: "annual",   unlockedFeatures: ["tournaments", "leagues"], credits: null, expiryDays: 365 },
  enterprise:         { id: "enterprise",          label: "Multi-Club / Enterprise",             price: null, billingCycle: "custom",   unlockedFeatures: ["tournaments", "leagues"], credits: null, expiryDays: null }
};

export interface OrgBilling {
  planId: PlanId;
  pricePaid: number | null;
  startedAt: string;
  expiresAt: string | null;
  creditsRemaining: number | null;
  notes?: string;
}

export function isPlanExpired(billing: OrgBilling | undefined): boolean {
  if (!billing?.expiresAt) return false;
  return new Date(billing.expiresAt).getTime() < Date.now();
}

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
    billing: row.billing && row.billing.planId ? row.billing : undefined,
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
  let org = rowToOrg(res.rows[0]);

  // Lazy expiry: a plan past its expiresAt loses exactly the features it
  // granted (tournaments/leagues), regardless of remaining credits — credit
  // exhaustion is enforced separately at tournament-creation time so existing
  // events stay manageable.
  if (isPlanExpired(org.billing)) {
    const plan = PLAN_CATALOG[org.billing!.planId];
    const nextFeatures = { ...org.features };
    for (const f of plan.unlockedFeatures) nextFeatures[f] = false;
    const upd = await pool.query(
      `UPDATE ${CONTROL}.orgs SET features = $1 WHERE id = $2 RETURNING *`,
      [JSON.stringify(nextFeatures), org.id]
    );
    org = rowToOrg(upd.rows[0]);
  }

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
  [/^\/(tournaments|tournament-matches|tournament-partner-invites|winners)(\/|$)/, "tournaments"],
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
