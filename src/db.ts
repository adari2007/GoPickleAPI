import "dotenv/config";
import pg from "pg";

const { Pool } = pg;

export const pool = new Pool({
  host: process.env.DB_HOST || "aws-1-us-west-2.pooler.supabase.com",
  port: Number(process.env.DB_PORT) || 6543,
  database: process.env.DB_NAME || "postgres",
  user: process.env.DB_USER || "postgres.qggxrnrbnzwtavsapovi",
  password: process.env.DB_PASSWORD,
  ssl: { rejectUnauthorized: false }
});

// Provision or migrate one org's schema. Idempotent. Runs inside a single
// transaction guarded by an advisory xact lock so two concurrent provisions of
// the same schema serialize (transaction-scoped lock is safe on the Supabase
// transaction pooler; a whole transaction stays on one server connection).
// NOTE: never use `SET search_path` here — session state is unreliable through
// the transaction pooler, and every query in this codebase is schema-qualified.
export async function initDb(schema: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [schema]);

    // Create schema if not exists
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".users (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        email       TEXT,
        phone       TEXT,
        dupr_id     TEXT,
        external_id TEXT,
        buddy_ids   TEXT[] NOT NULL DEFAULT '{}'
      )
    `);

    await client.query(`
      ALTER TABLE "${schema}".users
      ADD COLUMN IF NOT EXISTS dupr_id TEXT
    `);

    await client.query(`
      ALTER TABLE "${schema}".users
      ADD COLUMN IF NOT EXISTS external_id TEXT
    `);

    await client.query(`
      ALTER TABLE "${schema}".users
      ADD COLUMN IF NOT EXISTS password_hash TEXT
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".clubs (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        description TEXT,
        created_by  TEXT NOT NULL,
        member_ids  TEXT[] NOT NULL DEFAULT '{}'
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".games (
        id              TEXT PRIMARY KEY,
        type            TEXT NOT NULL,
        format          TEXT NOT NULL,
        tournament_id   TEXT,
        club_id         TEXT,
        created_by      TEXT NOT NULL,
        participant_ids TEXT[] NOT NULL DEFAULT '{}',
        score           TEXT NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      ALTER TABLE "${schema}".games
      ADD COLUMN IF NOT EXISTS tournament_id TEXT
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournaments (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        event_type      TEXT NOT NULL,
        club_id         TEXT,
        created_by      TEXT NOT NULL,
        participant_ids TEXT[] NOT NULL DEFAULT '{}',
        status          TEXT NOT NULL DEFAULT 'PLANNED',
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".club_invites (
        id          TEXT PRIMARY KEY,
        club_id     TEXT NOT NULL,
        invited_by  TEXT NOT NULL,
        user_id     TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'PENDING',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    // ── Tournament column additions ────────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'ROUND_ROBIN'`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS skill_level TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS age_bracket TEXT DEFAULT 'OPEN'`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS max_teams INT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS location TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS start_date TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS description TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS round_robin_type TEXT DEFAULT 'FIXED'`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS cancelled_reason TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_placements (
        id            TEXT PRIMARY KEY,
        tournament_id TEXT NOT NULL,
        position      INT  NOT NULL,
        player_ids    TEXT[] NOT NULL DEFAULT '{}',
        label         TEXT,
        note          TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tournament_id, position)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_events (
        id            TEXT PRIMARY KEY,
        tournament_id TEXT NOT NULL,
        event_type    TEXT NOT NULL,
        skill_level   TEXT NOT NULL DEFAULT 'OPEN',
        age_bracket   TEXT NOT NULL DEFAULT 'OPEN',
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tournament_id, event_type, skill_level, age_bracket)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_registrations (
        id              TEXT PRIMARY KEY,
        tournament_id   TEXT NOT NULL,
        player_id       TEXT NOT NULL,
        partner_id      TEXT,
        status          TEXT NOT NULL DEFAULT 'CONFIRMED',
        registered_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tournament_id, player_id)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_partner_invites (
        id              TEXT PRIMARY KEY,
        tournament_id   TEXT NOT NULL,
        inviter_id      TEXT NOT NULL,
        invitee_id      TEXT NOT NULL,
        registration_id TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'PENDING',
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_matches (
        id            TEXT PRIMARY KEY,
        tournament_id TEXT NOT NULL,
        round_number  INT NOT NULL DEFAULT 1,
        match_number  INT NOT NULL DEFAULT 1,
        bracket       TEXT NOT NULL DEFAULT 'MAIN',
        court         TEXT,
        team1_ids     TEXT[] NOT NULL DEFAULT '{}',
        team2_ids     TEXT[] NOT NULL DEFAULT '{}',
        score_team1   INT,
        score_team2   INT,
        score_raw     TEXT,
        winner_ids    TEXT[],
        status        TEXT NOT NULL DEFAULT 'SCHEDULED',
        reported_by   TEXT,
        confirmed_by  TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        confirmed_at  TIMESTAMPTZ
      )
    `);

    // These ALTERs must run after the CREATEs above — ADD COLUMN IF NOT EXISTS
    // throws on a missing table, which broke fresh-schema bootstrap when they
    // preceded the CREATE TABLE statements.
    await client.query(`ALTER TABLE "${schema}".tournament_registrations ADD COLUMN IF NOT EXISTS tournament_event_id TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournament_matches ADD COLUMN IF NOT EXISTS tournament_event_id TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournament_registrations ADD COLUMN IF NOT EXISTS team_name TEXT`);

    // ── Club enhancements ─────────────────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".clubs ADD COLUMN IF NOT EXISTS privacy TEXT DEFAULT 'PUBLIC'`);
    await client.query(`ALTER TABLE "${schema}".clubs ADD COLUMN IF NOT EXISTS location TEXT`);
    await client.query(`ALTER TABLE "${schema}".clubs ADD COLUMN IF NOT EXISTS join_code TEXT`);
    await client.query(`ALTER TABLE "${schema}".clubs ADD COLUMN IF NOT EXISTS allow_direct_join BOOLEAN DEFAULT TRUE`);

    // ── Users: DUPR rating ────────────────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".users ADD COLUMN IF NOT EXISTS dupr_rating NUMERIC(4,2)`);
    await client.query(`ALTER TABLE "${schema}".users ADD COLUMN IF NOT EXISTS dupr_rating_singles NUMERIC(4,2)`);
    await client.query(`ALTER TABLE "${schema}".users ADD COLUMN IF NOT EXISTS dupr_rating_doubles NUMERIC(4,2)`);
    await client.query(`ALTER TABLE "${schema}".users ADD COLUMN IF NOT EXISTS dupr_rating_mixed NUMERIC(4,2)`);

    // ── Games: session reference ───────────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".games ADD COLUMN IF NOT EXISTS session_id TEXT`);

    // ── Club join requests (PRIVATE clubs) ────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".club_join_requests (
        id         TEXT PRIMARY KEY,
        club_id    TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        status     TEXT NOT NULL DEFAULT 'PENDING',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (club_id, user_id)
      )
    `);

    // ── Club sessions (Digital Match sessions) ────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".club_sessions (
        id             TEXT PRIMARY KEY,
        club_id        TEXT NOT NULL,
        name           TEXT NOT NULL,
        session_type   TEXT NOT NULL DEFAULT 'COMPETITIVE',
        format         TEXT NOT NULL DEFAULT 'DOUBLES',
        skill_min      TEXT,
        skill_max      TEXT,
        status         TEXT NOT NULL DEFAULT 'OPEN',
        created_by     TEXT NOT NULL,
        scheduled_at   TEXT,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    // ── Leagues ───────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".leagues (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL,
        club_id          TEXT,
        format           TEXT NOT NULL DEFAULT 'ROTATIONAL',
        duration_weeks   INT NOT NULL DEFAULT 8,
        drop_weeks       INT NOT NULL DEFAULT 1,
        players_per_court INT NOT NULL DEFAULT 4,
        skill_level      TEXT,
        location         TEXT,
        description      TEXT,
        start_date       TEXT,
        status           TEXT NOT NULL DEFAULT 'REGISTRATION',
        created_by       TEXT NOT NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".league_registrations (
        id          TEXT PRIMARY KEY,
        league_id   TEXT NOT NULL,
        player_id   TEXT NOT NULL,
        partner_id  TEXT,
        status      TEXT NOT NULL DEFAULT 'CONFIRMED',
        registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (league_id, player_id)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".league_weeks (
        id           TEXT PRIMARY KEY,
        league_id    TEXT NOT NULL,
        week_number  INT NOT NULL,
        scheduled_at TEXT,
        status       TEXT NOT NULL DEFAULT 'PENDING',
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (league_id, week_number)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".league_week_results (
        id             TEXT PRIMARY KEY,
        week_id        TEXT NOT NULL,
        league_id      TEXT NOT NULL,
        player_id      TEXT NOT NULL,
        court          INT NOT NULL DEFAULT 1,
        wins           INT NOT NULL DEFAULT 0,
        points_scored  INT NOT NULL DEFAULT 0,
        points_against INT NOT NULL DEFAULT 0,
        attended       BOOLEAN NOT NULL DEFAULT TRUE,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (week_id, player_id)
      )
    `);

    // ── Quick Play ────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".quick_play_sessions (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        format       TEXT NOT NULL DEFAULT 'ROUND_ROBIN',
        rr_type      TEXT NOT NULL DEFAULT 'SET',
        court_count  INT NOT NULL DEFAULT 1,
        court_labels TEXT[] NOT NULL DEFAULT '{}',
        player_ids   TEXT[] NOT NULL DEFAULT '{}',
        guest_names  JSONB NOT NULL DEFAULT '[]',
        placements   JSONB NOT NULL DEFAULT '[]',
        status       TEXT NOT NULL DEFAULT 'SETUP',
        created_by   TEXT NOT NULL,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query(`ALTER TABLE "${schema}".quick_play_sessions ADD COLUMN IF NOT EXISTS placements JSONB NOT NULL DEFAULT '[]'`);
    await client.query(`ALTER TABLE "${schema}".quick_play_sessions ADD COLUMN IF NOT EXISTS matches_per_player INT NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE "${schema}".quick_play_sessions ADD COLUMN IF NOT EXISTS sets_per_match INT NOT NULL DEFAULT 1`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".quick_play_matches (
        id            TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL,
        round_number  INT NOT NULL DEFAULT 1,
        court_label   TEXT,
        team1_ids     TEXT[] NOT NULL DEFAULT '{}',
        team2_ids     TEXT[] NOT NULL DEFAULT '{}',
        score_team1   INT,
        score_team2   INT,
        winner_ids    TEXT[],
        status        TEXT NOT NULL DEFAULT 'SCHEDULED',
        is_playoff    BOOLEAN NOT NULL DEFAULT FALSE,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    // ── Quick play match enhancements ────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".quick_play_matches ADD COLUMN IF NOT EXISTS score_raw TEXT`);

    // ── Quick play session: team pairings for SET format ─────────────────────
    await client.query(`ALTER TABLE "${schema}".quick_play_sessions ADD COLUMN IF NOT EXISTS teams JSONB NOT NULL DEFAULT '[]'`);

    // ── Tournament registrations: allow multiple divisions per player ──────────
    await client.query(`ALTER TABLE "${schema}".tournament_registrations DROP CONSTRAINT IF EXISTS tournament_registrations_tournament_id_player_id_key`);
    await client.query(`DO $$ BEGIN ALTER TABLE "${schema}".tournament_registrations ADD CONSTRAINT tournament_registrations_player_event_uniq UNIQUE (tournament_id, player_id, tournament_event_id); EXCEPTION WHEN others THEN NULL; END $$`);

    // ── Tournament groups ──────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_groups (
        id            TEXT PRIMARY KEY,
        tournament_id TEXT NOT NULL,
        event_id      TEXT NOT NULL,
        name          TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_group_members (
        id              TEXT PRIMARY KEY,
        group_id        TEXT NOT NULL,
        registration_id TEXT NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (group_id, registration_id)
      )
    `);
    await client.query(`ALTER TABLE "${schema}".tournament_matches ADD COLUMN IF NOT EXISTS group_id TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournament_matches ADD COLUMN IF NOT EXISTS sub_division_id TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournament_matches ADD COLUMN IF NOT EXISTS scheduled_at TEXT`);

    // ── Tournament sub-divisions ──────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_sub_divisions (
        id            TEXT PRIMARY KEY,
        tournament_id TEXT NOT NULL,
        event_id      TEXT NOT NULL,
        tier          TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".tournament_sub_division_members (
        id               TEXT PRIMARY KEY,
        sub_division_id  TEXT NOT NULL,
        registration_id  TEXT NOT NULL,
        seed             INT NOT NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (sub_division_id, registration_id)
      )
    `);

    // ── Tournament date enhancements ──────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS end_date TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS registration_start_date TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS registration_end_date TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS withdraw_deadline TEXT`);

    // ── Tournament DUPR reporting flag ────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS is_dupr_reported BOOLEAN DEFAULT FALSE`);

    // ── Registration DUPR data ────────────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournament_registrations ADD COLUMN IF NOT EXISTS player_dupr_rating NUMERIC(4,2)`);
    await client.query(`ALTER TABLE "${schema}".tournament_registrations ADD COLUMN IF NOT EXISTS partner_dupr_id TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournament_registrations ADD COLUMN IF NOT EXISTS partner_dupr_rating NUMERIC(4,2)`);

    // ── RR finalization flag per division ─────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournament_events ADD COLUMN IF NOT EXISTS rr_finalized BOOLEAN DEFAULT FALSE`);

    // ── Registration closed flag ──────────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS registration_closed BOOLEAN DEFAULT FALSE`);

    // ── Schedule finalization flag per division ────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournament_events ADD COLUMN IF NOT EXISTS schedule_finalized BOOLEAN DEFAULT FALSE`);

    // ── Groups finalization flag per division ──────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournament_events ADD COLUMN IF NOT EXISTS groups_finalized BOOLEAN DEFAULT FALSE`);

    // ── Per-division placements ────────────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournament_placements ADD COLUMN IF NOT EXISTS event_id TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournament_placements ADD COLUMN IF NOT EXISTS sub_division_id TEXT`);
    // Drop any old unique constraints and replace with partial indexes so both
    // playoff placements (sub_division_id IS NULL) and sub-division placements
    // (sub_division_id IS NOT NULL) can coexist without conflicts.
    await client.query(`DO $$ BEGIN ALTER TABLE "${schema}".tournament_placements DROP CONSTRAINT IF EXISTS tournament_placements_tournament_id_position_key; EXCEPTION WHEN others THEN NULL; END $$`);
    await client.query(`DO $$ BEGIN ALTER TABLE "${schema}".tournament_placements DROP CONSTRAINT IF EXISTS tournament_placements_event_position_uniq; EXCEPTION WHEN others THEN NULL; END $$`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tp_event_pos_null_sdiv ON "${schema}".tournament_placements (tournament_id, event_id, position) WHERE sub_division_id IS NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tp_event_sdiv_pos ON "${schema}".tournament_placements (tournament_id, event_id, sub_division_id, position) WHERE sub_division_id IS NOT NULL`);

    // ── Tournament communication & branding ───────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS registration_contact TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS tournament_contact TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS coordinators JSONB NOT NULL DEFAULT '[]'`);
    await client.query(`ALTER TABLE "${schema}".tournaments ADD COLUMN IF NOT EXISTS banner_data TEXT`);

    // ── Registration payment proof (image kept only until approved) ───────────
    await client.query(`ALTER TABLE "${schema}".tournament_registrations ADD COLUMN IF NOT EXISTS payment_proof TEXT`);
    await client.query(`ALTER TABLE "${schema}".tournament_registrations ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'NONE'`);

    // ── Multi-tenancy: per-org roles ──────────────────────────────────────────
    await client.query(`ALTER TABLE "${schema}".users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'MEMBER'`);
    // Unique email per org. Guarded: the legacy default schema may contain
    // duplicate emails (ghost users from buddy-add), so a failure is tolerated
    // there while fresh org schemas get the constraint.
    await client.query(`DO $$ BEGIN CREATE UNIQUE INDEX IF NOT EXISTS users_email_uniq ON "${schema}".users (lower(email)) WHERE email IS NOT NULL; EXCEPTION WHEN others THEN NULL; END $$`);

    await client.query("COMMIT");
    console.log(`[db] Schema "${schema}" and tables ready.`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ── Control schema: org registry + super admins ──────────────────────────────

export async function initControlDb() {
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS "gopickle_control"`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "gopickle_control".orgs (
        id          TEXT PRIMARY KEY,
        slug        TEXT UNIQUE NOT NULL,
        name        TEXT NOT NULL,
        logo_url    TEXT,
        theme       JSONB NOT NULL DEFAULT '{}',
        features    JSONB NOT NULL DEFAULT '{}',
        schema_name TEXT UNIQUE NOT NULL,
        status      TEXT NOT NULL DEFAULT 'READY',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    // Uploaded logo (data URL) takes precedence over logo_url when set.
    await client.query(`ALTER TABLE "gopickle_control".orgs ADD COLUMN IF NOT EXISTS logo_data TEXT`);
    // Org-level app settings, e.g. default tournament navigation.
    await client.query(`ALTER TABLE "gopickle_control".orgs ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'`);
    // Membership plan: { planId, pricePaid, startedAt, expiresAt, creditsRemaining, notes }.
    await client.query(`ALTER TABLE "gopickle_control".orgs ADD COLUMN IF NOT EXISTS billing JSONB NOT NULL DEFAULT '{}'`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS "gopickle_control".super_admins (
        id            TEXT PRIMARY KEY,
        email         TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    console.log(`[db] Control schema ready.`);
  } finally {
    client.release();
  }
}

