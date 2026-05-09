import "dotenv/config";
import { pool } from "../src/db.js";

const schema = process.env.DB_SCHEMA || "GoPickle";
const email = process.argv[2];

if (!email) { console.error("Usage: tsx scripts/check-user.ts <email>"); process.exit(1); }

const res = await pool.query(
  `SELECT id, name, email, phone, password_hash IS NOT NULL AS has_hash FROM "${schema}".users WHERE lower(email)=lower($1)`,
  [email]
);
console.log(res.rows.length === 0 ? "No user found." : JSON.stringify(res.rows[0], null, 2));
await pool.end();
