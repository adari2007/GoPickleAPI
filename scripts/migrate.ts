import "dotenv/config";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import { initControlDb, initDb, pool } from "../src/db.js";

// One-time (or re-run-when-schema-changes) database setup — provisions the
// control schema, the default org's schema, and every already-registered
// org's schema, then seeds the platform super admin.
//
// Run this explicitly (`npm run migrate`) after deploying code that changed
// the schema, rather than on every server boot: on a scale-to-zero host like
// Cloud Run, boot-time migration would rerun this full loop on every cold
// start and get slower as more orgs are added. New orgs still provision
// themselves correctly at creation time (POST /orgs calls initDb directly),
// so this script only needs to run when *existing* org schemas need new
// tables/columns from a code change.
async function migrate() {
  const defaultSchema = process.env.DB_SCHEMA || "GoPickle";

  await initControlDb();

  // Register the pre-existing schema as the default organization.
  await pool.query(
    `INSERT INTO "gopickle_control".orgs (id, slug, name, schema_name, status)
     VALUES ($1, 'gopickle', 'GoPickle', $2, 'READY')
     ON CONFLICT (slug) DO NOTHING`,
    [`o_${nanoid(8)}`, defaultSchema]
  );

  await initDb(defaultSchema);
  console.log(`[migrate] Default org schema "${defaultSchema}" ready.`);

  const orgRows = await pool.query(
    `SELECT slug, schema_name FROM "gopickle_control".orgs WHERE schema_name <> $1`,
    [defaultSchema]
  );
  for (const row of orgRows.rows) {
    await initDb(row.schema_name);
    console.log(`[migrate] Org "${row.slug}" (${row.schema_name}) migrated.`);
  }
  if (orgRows.rows.length > 0) {
    console.log(`[migrate] Migrated ${orgRows.rows.length} additional org schema(s).`);
  }

  const superEmail = process.env.SUPER_ADMIN_EMAIL;
  const superPassword = process.env.SUPER_ADMIN_PASSWORD;
  if (superEmail && superPassword) {
    const hash = await bcrypt.hash(superPassword, 10);
    // Seed only — never overwrite. Passwords are managed via PATCH
    // /super/password, so re-running this script must not reset one that's
    // already been changed.
    await pool.query(
      `INSERT INTO "gopickle_control".super_admins (id, email, password_hash)
       VALUES ($1, lower($2), $3)
       ON CONFLICT (email) DO NOTHING`,
      [`sa_${nanoid(8)}`, superEmail, hash]
    );
    console.log(`[migrate] Super admin ready (${superEmail}).`);
  } else {
    console.warn("[migrate] SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD not set — skipped seeding a super admin.");
  }

  if (process.env.BOOTSTRAP_ADMIN_EMAIL) {
    const r = await pool.query(
      `UPDATE "${defaultSchema}".users SET role = 'ADMIN' WHERE lower(email) = lower($1) RETURNING id`,
      [process.env.BOOTSTRAP_ADMIN_EMAIL]
    );
    if (r.rows.length > 0) console.log(`[migrate] Promoted ${process.env.BOOTSTRAP_ADMIN_EMAIL} to ADMIN in default org.`);
  }
}

migrate()
  .then(() => {
    console.log("[migrate] Done.");
    return pool.end();
  })
  .catch((err) => {
    console.error("[migrate] Failed:", err);
    process.exit(1);
  });
