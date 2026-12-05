import { Pool, type PoolClient } from "pg";

export function databaseUrl(value = process.env.DATABASE_URL): string {
  if (!value) throw new Error("DATABASE_URL is required.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
    throw new Error("DATABASE_URL must name a PostgreSQL database.");
  }
  return value;
}

export function createPgPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    application_name: "relaydesk",
    max: 6,
    connectionTimeoutMillis: 1_500,
    idleTimeoutMillis: 10_000,
    statement_timeout: 4_000,
    lock_timeout: 2_000,
  });
  pool.on("error", () => console.error("An idle PostgreSQL connection failed."));
  return pool;
}

export async function withTransaction<Result>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<Result>,
  isolation: "read committed" | "repeatable read" = "read committed",
): Promise<Result> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query(isolation === "repeatable read" ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
