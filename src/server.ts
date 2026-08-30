import "dotenv/config";
import { pool } from "./db.js";
import { createApp } from "./app.js";

const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || "0.0.0.0";
const app = createApp();

// Schema setup and super-admin seeding happen in `npm run migrate`, run once
// after a deploy that changes the schema — not on every boot. That keeps
// cold starts fast on a scale-to-zero host (a new org still provisions its
// own schema at creation time, in POST /orgs).
const server = app.listen(port, host, () => {
  console.log(`GoPickle API listening on ${host}:${port}`);
});

// Cloud Run (and most container hosts) send SIGTERM before stopping an
// instance; drain instead of dropping in-flight requests and open Postgres
// connections.
const shutdown = (signal: string) => {
  console.log(`[server] ${signal} received, shutting down.`);
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
