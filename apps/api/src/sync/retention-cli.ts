import { uuidSchema } from "@relaydesk/contracts";
import { createPgPool, databaseUrl } from "../db/connection.js";
import { retainOwnerSyncHistory } from "./retention.js";

async function main(): Promise<void> {
  const [ownerId, mode, ...extra] = process.argv.slice(2);
  const owner = uuidSchema.safeParse(ownerId);
  if (!owner.success || (mode !== undefined && mode !== "--apply") || extra.length !== 0) {
    throw new Error("Usage: retention <owner-uuid> [--apply]");
  }
  const pool = createPgPool(databaseUrl());
  try {
    const result = await retainOwnerSyncHistory(pool, owner.data, { apply: mode === "--apply" });
    if (!result) throw new Error("Owner sync counter was not found.");
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error("Retention failed. Check the database configuration and owner ID. Usage: retention <owner-uuid> [--apply]");
  process.exitCode = 1;
});
