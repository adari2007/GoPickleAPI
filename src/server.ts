import "dotenv/config";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import { initControlDb, initDb, pool } from "./db.js";
import { createApp } from "./app.js";

const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || "0.0.0.0";
const defaultSchema = process.env.DB_SCHEMA || "GoPickle";
const app = createApp();

async function boot() {
  await initControlDb();

  // Register the pre-existing schema as the default organization.
  await pool.query(
    `INSERT INTO "gopickle_control".orgs (id, slug, name, schema_name, status)
     VALUES ($1, 'gopickle', 'GoPickle', $2, 'READY')
     ON CONFLICT (slug) DO NOTHING`,
    [`o_${nanoid(8)}`, defaultSchema]
  );

  await initDb(defaultSchema);

  // Run the idempotent migrations for every registered org schema so schema
  // changes ship to all tenants on deploy, not just the default org.
  const orgRows = await pool.query(`SELECT slug, schema_name FROM "gopickle_control".orgs WHERE schema_name <> $1`, [defaultSchema]);
  for (const row of orgRows.rows) {
    try {
      await initDb(row.schema_name);
    } catch (err) {
      console.error(`[boot] Migration failed for org "${row.slug}" (${row.schema_name}):`, err);
      throw err;
    }
  }
  if (orgRows.rows.length > 0) console.log(`[boot] Migrated ${orgRows.rows.length} org schema(s).`);

  // Seed/refresh the platform super admin from env.
  const superEmail = process.env.SUPER_ADMIN_EMAIL;
  const superPassword = process.env.SUPER_ADMIN_PASSWORD;
  if (superEmail && superPassword) {
    const hash = await bcrypt.hash(superPassword, 10);
    // Seed only — never overwrite. Passwords are managed in the database
    // (PATCH /super/password), so a restart must not reset a changed password.
    await pool.query(
      `INSERT INTO "gopickle_control".super_admins (id, email, password_hash)
       VALUES ($1, lower($2), $3)
       ON CONFLICT (email) DO NOTHING`,
      [`sa_${nanoid(8)}`, superEmail, hash]
    );
    console.log(`[boot] Super admin ready (${superEmail}).`);
  } else {
    console.warn("[boot] SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD not set — super admin console disabled.");
  }

  // Optionally promote an existing default-org user to org admin.
  if (process.env.BOOTSTRAP_ADMIN_EMAIL) {
    const r = await pool.query(
      `UPDATE "${defaultSchema}".users SET role = 'ADMIN' WHERE lower(email) = lower($1) RETURNING id`,
      [process.env.BOOTSTRAP_ADMIN_EMAIL]
    );
    if (r.rows.length > 0) console.log(`[boot] Promoted ${process.env.BOOTSTRAP_ADMIN_EMAIL} to ADMIN in default org.`);
  }
}

boot().then(() => {
  const server = app.listen(port, host, () => {
    console.log(`GoPickle API listening on ${host}:${port}`);
  });

  // Koyeb sends SIGTERM before replacing an instance; drain instead of dropping
  // in-flight requests and open Postgres connections.
  const shutdown = (signal: string) => {
    console.log(`[server] ${signal} received, shutting down.`);
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}).catch((err) => {
  console.error("Failed to initialize database:", err);
  process.exit(1);
});
