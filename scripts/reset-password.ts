import "dotenv/config";
import bcrypt from "bcryptjs";
import { pool } from "../src/db.js";

const schema = process.env.DB_SCHEMA || "GoPickle";
const [email, newPassword] = process.argv.slice(2);

if (!email || !newPassword) {
  console.error("Usage: tsx scripts/reset-password.ts <email> <new-password>");
  process.exit(1);
}

const hash = await bcrypt.hash(newPassword, 10);
const res = await pool.query(
  `UPDATE "${schema}".users SET password_hash=$1 WHERE lower(email)=lower($2) RETURNING id, name, email`,
  [hash, email]
);

if (res.rows.length === 0) {
  console.log(`No user found with email: ${email}`);
} else {
  console.log(`Password reset → ${res.rows[0].name} (${res.rows[0].email})`);
}

await pool.end();
