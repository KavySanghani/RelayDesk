import { createPgPool, databaseUrl } from "./connection.js";
import { applyMigrations, readMigrations } from "./migrations.js";

try {
  const pool = createPgPool(databaseUrl());
  try {
    const applied = await applyMigrations(pool, await readMigrations());
    console.log(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Migrations are current.");
  } finally {
    await pool.end();
  }
} catch (error) {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "unknown";
  console.error(`PostgreSQL migration failed (${code}).`);
  process.exitCode = 1;
}
