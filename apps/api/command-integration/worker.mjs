import { readFileSync } from "node:fs";
import { createPgPool, databaseUrl } from "../dist/db/connection.js";
import { patchWorkspace } from "../dist/domain/patches.js";

const { principal, mutation } = JSON.parse(readFileSync(0, "utf8"));
const pool = createPgPool(databaseUrl());
try {
  const result = await patchWorkspace(pool, principal, mutation);
  process.stdout.write(JSON.stringify(result));
} finally {
  await pool.end();
}
