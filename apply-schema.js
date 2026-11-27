require("dotenv").config();
const fs = require("fs");
const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

(async () => {
  const raw = fs.readFileSync("schema.sql", "utf8");
  const statements = raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    try {
      await pool.query(stmt);
    } catch (err) {
      console.error("FAILED STATEMENT:\n", stmt);
      throw err;
    }
  }
  console.log("SUCCESS: All BharatPips tables & columns synced in Supabase!");
  await pool.end();
})().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
