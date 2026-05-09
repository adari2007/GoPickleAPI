import "dotenv/config";
import { pool } from "../src/db.js";

const schema = process.env.DB_SCHEMA || "GoPickle";

// Confirm all PENDING_PARTNER registrations that already have a partner assigned.
// These were created before the auto-confirm change.
const res = await pool.query(
  `UPDATE "${schema}".tournament_registrations
   SET status = 'CONFIRMED'
   WHERE status = 'PENDING_PARTNER' AND partner_id IS NOT NULL
   RETURNING id, tournament_id, player_id, partner_id`
);

if (res.rows.length === 0) {
  console.log("No pending partner registrations found.");
} else {
  console.log(`Fixed ${res.rows.length} registration(s):`);
  for (const r of res.rows) {
    console.log(`  ${r.id}  tournament=${r.tournament_id}  player=${r.player_id}  partner=${r.partner_id}`);
  }
}

await pool.end();
