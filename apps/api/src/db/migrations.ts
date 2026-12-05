import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { withTransaction } from "./connection.js";

const migrationDirectory = new URL("../../../../db/migrations/", import.meta.url);
const migrationLock = "608699710462330145";
const migrationName = /^[0-9]{3}_[a-z][a-z0-9_]*\.sql$/;

type Migration = { version: string; checksum: string; sql: string };
type InstalledMigration = Omit<Migration, "sql">;

export async function readMigrations(directory = migrationDirectory): Promise<Migration[]> {
  const filenames = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  if (filenames.length === 0 || filenames.some((name) => !migrationName.test(name))) {
    throw new Error("Migrations must use a numbered SQL filename.");
  }
  if (new Set(filenames.map((name) => name.slice(0, 3))).size !== filenames.length) {
    throw new Error("Migration numbers must be unique.");
  }
  return Promise.all(filenames.map(async (version) => {
    const sql = await readFile(new URL(version, directory), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    return { version, checksum, sql };
  }));
}

function installedMigrationsMatch(installed: InstalledMigration[], files: Migration[]): boolean {
  return installed.length <= files.length && installed.every(({ version, checksum }, index) => {
    const file = files[index];
    return file?.version === version && file.checksum === checksum;
  });
}

export async function applyMigrations(pool: Pool, files: Migration[]): Promise<string[]> {
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [migrationLock]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        checksum text NOT NULL CHECK (length(checksum) = 64),
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await client.query<InstalledMigration>(
      "SELECT version, checksum FROM schema_migrations ORDER BY version COLLATE \"C\"",
    );
    if (!installedMigrationsMatch(rows, files)) throw new Error("Migration history does not match the SQL files.");
    const applied: string[] = [];
    for (const migration of files.slice(rows.length)) {
      await client.query(migration.sql);
      await client.query(
        "INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)",
        [migration.version, migration.checksum],
      );
      applied.push(migration.version);
    }
    return applied;
  });
}

export async function isDatabaseReady(pool: Pool, files: Migration[]): Promise<boolean> {
  try {
    const { rows } = await pool.query<InstalledMigration>(
      "SELECT version, checksum FROM schema_migrations ORDER BY version COLLATE \"C\"",
    );
    return rows.length === files.length && installedMigrationsMatch(rows, files);
  } catch {
    return false;
  }
}
