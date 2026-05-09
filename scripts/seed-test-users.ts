import "dotenv/config";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import { pool } from "../src/db.js";

const schema = process.env.DB_SCHEMA || "GoPickle";

const FIRST_NAMES = [
  "Alex", "Jordan", "Morgan", "Taylor", "Casey", "Riley", "Jamie", "Avery",
  "Quinn", "Peyton", "Dakota", "Hayden", "Reese", "Skyler", "Drew", "Blake",
  "Cameron", "Logan", "Kendall", "Parker", "Emerson", "Finley", "Harley",
  "Rowan", "Sage", "Spencer", "Tatum", "Addison", "Bailey", "Charlie",
  "Dylan", "Elliot", "Frankie", "Gray", "Hunter", "Indigo", "Jesse", "Kai",
  "Lane", "Micah", "Noel", "Oakley", "Phoenix", "Robin", "Sawyer", "Shay",
  "Sloane", "Sutton", "Taryn", "Val",
];

const LAST_NAMES = [
  "Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller",
  "Davis", "Martinez", "Wilson", "Anderson", "Taylor", "Thomas", "Jackson",
  "White", "Harris", "Martin", "Thompson", "Young", "Robinson", "Clark",
  "Lewis", "Walker", "Hall", "Allen", "King", "Wright", "Scott", "Green",
  "Baker", "Adams", "Nelson", "Carter", "Mitchell", "Perez", "Roberts",
  "Turner", "Phillips", "Campbell", "Parker", "Evans", "Edwards", "Collins",
  "Stewart", "Sanchez", "Morris", "Rogers", "Reed", "Cook", "Bell",
];

async function seed() {
  const passwordHash = await bcrypt.hash("test123", 10);
  const client = await pool.connect();

  try {
    console.log("Seeding 50 test users...");
    let inserted = 0;
    let skipped = 0;

    for (let i = 1; i <= 50; i++) {
      const email = `test${i}@test.com`;
      const name = `${FIRST_NAMES[i - 1]} ${LAST_NAMES[i - 1]}`;
      const id = `u_${nanoid(8)}`;

      const existing = await client.query(
        `SELECT id FROM "${schema}".users WHERE email = $1`,
        [email]
      );

      if (existing.rows.length > 0) {
        console.log(`  skip  ${email} (already exists)`);
        skipped++;
        continue;
      }

      await client.query(
        `INSERT INTO "${schema}".users (id, name, email, phone, buddy_ids, password_hash)
         VALUES ($1, $2, $3, NULL, '{}', $4)`,
        [id, name, email, passwordHash]
      );
      console.log(`  added ${email} → ${name}`);
      inserted++;
    }

    console.log(`\nDone. ${inserted} inserted, ${skipped} skipped.`);
  } finally {
    client.release();
    await pool.end();
  }
}

seed().catch(err => {
  console.error("Seed failed:", err);
  process.exit(1);
});
