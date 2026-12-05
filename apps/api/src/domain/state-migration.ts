import { createHash } from "node:crypto";
import {
  canonicalEntitySchema,
  canonicalJson,
  completeWorkspaceProjectionSchema,
  rawScenarioInputsSchema,
  scenarioStateSchema,
  stateSchemaVersion,
  type TerminalMutationOutcome,
  uuidSchema,
} from "@relaydesk/contracts";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { readWorkspaceEntities, updateCanonicalEntity } from "../db/repository.js";
import { executeOwnerCommand } from "./executor.js";
import { lockWorkspaceEntities } from "./patches.js";
import type { CommandPrincipal } from "./types.js";

const legacyInput = rawScenarioInputsSchema.shape.requests.or(z.int().min(0).max(1_000_000_000));
const legacyScenarioSchema = scenarioStateSchema.extend({
  raw: z.strictObject({
    requests: legacyInput,
    currentRateBps: legacyInput,
    rollbackRateBps: legacyInput,
    targetedMitigationRateBps: legacyInput,
  }),
});

export async function findLegacyScenarioWorkspaces(
  client: PoolClient, workspaceIds: string[],
): Promise<string[]> {
  const { rows } = await client.query<{ workspace_id: string; state: unknown }>(
    `SELECT workspace_id, state FROM scenarios
     WHERE workspace_id = ANY($1::uuid[]) AND schema_version = $2
       AND (jsonb_typeof(state -> 'raw' -> 'requests') = 'number'
         OR jsonb_typeof(state -> 'raw' -> 'currentRateBps') = 'number'
         OR jsonb_typeof(state -> 'raw' -> 'rollbackRateBps') = 'number'
         OR jsonb_typeof(state -> 'raw' -> 'targetedMitigationRateBps') = 'number')`,
    [workspaceIds, stateSchemaVersion],
  );
  return rows.filter(({ state }) => legacyScenarioSchema.safeParse(state).success).map(({ workspace_id }) => workspace_id);
}

// Recover known unversioned numeric inputs into the current version-one raw draft format.
// Unknown document shapes remain recoverable data and require an explicit later migration.
export async function canonicalizeLegacyScenario(
  pool: Pool,
  principal: CommandPrincipal,
  workspaceIdInput: string,
  mutationIdInput: string,
) {
  const workspaceId = uuidSchema.parse(workspaceIdInput);
  const mutationId = uuidSchema.parse(mutationIdInput);
  const hash = createHash("sha256").update(canonicalJson({
    version: 1, command: "canonicalize_legacy_scenario", workspaceId, mutationId,
  })).digest("hex");

  return executeOwnerCommand<TerminalMutationOutcome>(
    pool, principal, { workspaceId, mutationId, hash }, async (context) => {
      const invalid = { terminal: true, result: { outcome: "validation_error", code: "VALIDATION_ERROR" } } as const;
      const workspace = context.workspace;
      if (!workspace) return invalid;
      await lockWorkspaceEntities(context.client, workspaceId);
      const stored = await context.client.query<{ schema_version: number; revision: string; state: unknown }>(
        "SELECT schema_version, revision::text AS revision, state FROM scenarios WHERE workspace_id = $1",
        [workspaceId],
      );
      const row = stored.rows[0];
      if (!row || row.schema_version !== stateSchemaVersion) return invalid;
      const legacy = legacyScenarioSchema.safeParse(row.state);
      if (!legacy.success) return invalid;
      const target = { entityType: "scenario", entityId: workspaceId } as const;
      if (scenarioStateSchema.safeParse(row.state).success) {
        return { terminal: true, result: { outcome: "applied", revision: row.revision, target, changes: [] } };
      }
      const raw = legacy.data.raw;
      const next = canonicalEntitySchema.parse({
        ...target,
        workspaceId,
        schemaVersion: stateSchemaVersion,
        revision: String(BigInt(row.revision) + 1n),
        updatedAt: new Date().toISOString(),
        state: {
          ...legacy.data,
          raw: {
            requests: String(raw.requests),
            currentRateBps: String(raw.currentRateBps),
            rollbackRateBps: String(raw.rollbackRateBps),
            targetedMitigationRateBps: String(raw.targetedMitigationRateBps),
          },
        },
      });
      const updated = await updateCanonicalEntity(context.client, next, row.revision);
      const { ownerId: _ownerId, ...wireWorkspace } = workspace;
      completeWorkspaceProjectionSchema.parse({
        workspace: wireWorkspace, entities: await readWorkspaceEntities(context.client, workspaceId),
      });
      const changes = await context.appendChanges(workspaceId, [{
        operation: "upsert", ...target, revision: updated.revision, projection: updated,
      }]);
      return { terminal: true, result: { outcome: "applied", revision: updated.revision, target, changes } };
    },
  );
}
