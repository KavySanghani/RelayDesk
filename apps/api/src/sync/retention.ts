import { uuidSchema } from "@relaydesk/contracts";
import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../db/connection.js";
import { minimumSyncRetentionSeconds, predecessorRetentionSeconds } from "./retention-policy.js";

const batchSize = 1_000;

interface CounterRow {
  last_seq: string;
  min_retained_seq: string;
}

interface ChangeRetentionRow {
  seq: string;
  command_id: string;
  eligible: boolean;
}

export interface RetentionResult {
  applied: boolean;
  previousMinRetainedSeq: string;
  nextMinRetainedSeq: string;
  changes: number;
  mutations: number;
  conflicts: number;
}

async function eligibleChangeCount(client: PoolClient, ownerId: string, counter: CounterRow): Promise<number> {
  // Read one row beyond the batch to identify a command that crosses the boundary.
  // Keep the last possible bigint sequence so the next retention boundary stays representable.
  const { rows } = await client.query<ChangeRetentionRow>(
    `SELECT seq::text, command_id,
       seq < 9223372036854775807 AND changed_at < now() - make_interval(secs => $3) AS eligible
     FROM change_log WHERE owner_id = $1 AND seq >= $2::bigint
     ORDER BY change_log.seq LIMIT $4`,
    [ownerId, counter.min_retained_seq, minimumSyncRetentionSeconds, batchSize + 1],
  );
  const first = BigInt(counter.min_retained_seq);
  const remaining = BigInt(counter.last_seq) - first + 1n;
  if (rows.length !== Number(remaining > BigInt(batchSize + 1) ? BigInt(batchSize + 1) : remaining)
    || rows.some(({ seq }, index) => BigInt(seq) !== first + BigInt(index))) {
    throw new Error("The retained owner change log has a sequence gap.");
  }

  let count = 0;
  for (const [index, row] of rows.entries()) {
    if (index >= batchSize || !row.eligible) break;
    if (row.command_id !== rows[index + 1]?.command_id) count = index + 1;
  }
  return count;
}

async function eligibleMutations(client: PoolClient, ownerId: string): Promise<string[]> {
  const { rows } = await client.query<{ mutation_id: string }>(
    `SELECT mutation.mutation_id
     FROM sync_mutations AS mutation
     WHERE mutation.owner_id = $1
       AND mutation.grant_expires_at < now()
       AND mutation.committed_at < now() - make_interval(secs => $2)
       AND (
         NOT (mutation.terminal_result @> '{"outcome":"applied"}' AND mutation.terminal_result ? 'target')
         OR mutation.committed_at < now() - make_interval(secs => $3)
       )
       AND NOT EXISTS (
         SELECT 1 FROM sync_conflicts AS conflict
         WHERE conflict.owner_id = mutation.owner_id AND conflict.source_mutation_id = mutation.mutation_id
           AND (conflict.status = 'open' OR conflict.resolved_at >= now() - make_interval(secs => $2))
       )
       AND NOT EXISTS (
         SELECT 1 FROM action_receipts AS action
         WHERE action.owner_id = mutation.owner_id AND action.action_id = mutation.mutation_id
       )
     ORDER BY mutation.committed_at, mutation.mutation_id LIMIT $4`,
    [ownerId, minimumSyncRetentionSeconds, predecessorRetentionSeconds, batchSize],
  );
  return rows.map(({ mutation_id }) => mutation_id);
}

async function eligibleConflicts(client: PoolClient, ownerId: string, mutations: string[]): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT conflict.id FROM sync_conflicts AS conflict
     WHERE conflict.owner_id = $1 AND conflict.status = 'resolved'
       AND conflict.resolved_at < now() - make_interval(secs => $2)
       AND (conflict.source_mutation_id = ANY($3::uuid[]) OR NOT EXISTS (
         SELECT 1 FROM sync_mutations AS mutation
         WHERE mutation.owner_id = conflict.owner_id AND mutation.mutation_id = conflict.source_mutation_id
       ))
     ORDER BY conflict.resolved_at, conflict.id LIMIT $4`,
    [ownerId, minimumSyncRetentionSeconds, mutations, batchSize],
  );
  return rows.map(({ id }) => id);
}

export async function retainOwnerSyncHistory(
  pool: Pool,
  ownerId: string,
  { apply = false }: { apply?: boolean } = {},
): Promise<RetentionResult | null> {
  uuidSchema.parse(ownerId);
  return withTransaction(pool, async (client) => {
    const { rows: [counter] } = await client.query<CounterRow>(
      "SELECT last_seq::text, min_retained_seq::text FROM user_sync_counters WHERE owner_id = $1 FOR UPDATE",
      [ownerId],
    );
    if (!counter) return null;

    const changes = await eligibleChangeCount(client, ownerId, counter);
    const mutations = await eligibleMutations(client, ownerId);
    const conflicts = await eligibleConflicts(client, ownerId, mutations);
    const nextMinRetainedSeq = (BigInt(counter.min_retained_seq) + BigInt(changes)).toString();
    if (apply === true) {
      if (changes > 0) {
        const removed = await client.query(
          "DELETE FROM change_log WHERE owner_id = $1 AND seq >= $2::bigint AND seq < $3::bigint",
          [ownerId, counter.min_retained_seq, nextMinRetainedSeq],
        );
        if (removed.rowCount !== changes) throw new Error("The retained change prefix changed during cleanup.");
        await client.query("UPDATE user_sync_counters SET min_retained_seq = $2::bigint WHERE owner_id = $1", [
          ownerId, nextMinRetainedSeq,
        ]);
      }
      if (mutations.length > 0) {
        const removed = await client.query(
          `WITH pruned AS (
             DELETE FROM sync_mutations WHERE owner_id = $1 AND mutation_id = ANY($2::uuid[])
             RETURNING owner_id, mutation_id
           )
           INSERT INTO retired_sync_mutations (owner_id, mutation_id) SELECT owner_id, mutation_id FROM pruned`,
          [ownerId, mutations],
        );
        if (removed.rowCount !== mutations.length) throw new Error("The eligible mutation receipts changed during cleanup.");
      }
      if (conflicts.length > 0) {
        const removed = await client.query("DELETE FROM sync_conflicts WHERE owner_id = $1 AND id = ANY($2::uuid[])", [
          ownerId, conflicts,
        ]);
        if (removed.rowCount !== conflicts.length) throw new Error("The eligible conflicts changed during cleanup.");
      }
    }
    return {
      applied: apply === true,
      previousMinRetainedSeq: counter.min_retained_seq,
      nextMinRetainedSeq,
      changes,
      mutations: mutations.length,
      conflicts: conflicts.length,
    };
  });
}
