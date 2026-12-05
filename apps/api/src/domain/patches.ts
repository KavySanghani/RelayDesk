import { createHash } from "node:crypto";
import {
  type CanonicalEntity,
  canonicalEntitySchema,
  canonicalJson,
  completeWorkspaceProjectionSchema,
  entityRegistry,
  evaluateWorkflowTransition,
  type Mutation,
  mutationSchema,
  serializeMutationHashInput,
  terminalMutationOutcomeSchema,
  type TerminalMutationOutcome,
  workflowDependenciesChanged,
  type WorkflowTransition,
} from "@relaydesk/contracts";
import type { Pool, PoolClient } from "pg";
import { readWorkspaceEntities, singletonTables, updateCanonicalEntity } from "../db/repository.js";
import { oldestReplayPredecessor } from "../sync/retention-policy.js";
import { executeOwnerCommand } from "./executor.js";
import type { ChangeDraft, CommandDecision, CommandPrincipal, CommandRequest, OwnerCommandContext, ResumeActivity } from "./types.js";
import { checkoutDatasetV1 } from "./workspaces.js";

type PatchOutcome = TerminalMutationOutcome | { outcome: "blocked_dependency"; dependsOn: string };
type MutationDecision = CommandDecision<PatchOutcome>;

const invalid = (): MutationDecision => ({
  terminal: true, result: { outcome: "validation_error", code: "VALIDATION_ERROR" },
});

const tables = ["chart_configs", ...Object.values(singletonTables).sort()] as const;
const patchActivity = {
  context: "context_updated",
  document: "document_updated",
  chart: "chart_updated",
  scenario: "scenario_updated",
  decision: "decision_updated",
  workflow: undefined,
  operational: undefined,
} as const satisfies Record<CanonicalEntity["entityType"], ResumeActivity | undefined>;

export async function lockWorkspaceEntities(client: PoolClient, workspaceId: string): Promise<void> {
  for (const table of tables) {
    const order = table === "chart_configs" ? "ORDER BY id" : "";
    await client.query(`SELECT workspace_id FROM ${table} WHERE workspace_id = $1 ${order} FOR UPDATE`, [workspaceId]);
  }
}

async function predecessorDecision(
  context: OwnerCommandContext,
  mutation: Mutation,
  grant?: CommandRequest["grant"],
): Promise<MutationDecision | null> {
  if (!mutation.dependsOn) return null;
  const found = await context.client.query<{ terminal_result: unknown; workspace_id: string | null }>(
    `SELECT terminal_result, workspace_id FROM sync_mutations
     WHERE owner_id = $1 AND mutation_id = $2
       AND ($3::timestamptz IS NULL OR committed_at >= $3::timestamptz)`,
    [context.ownerId, mutation.dependsOn, grant ? oldestReplayPredecessor(grant.expiresAt) : null],
  );
  const predecessor = found.rows[0];
  const outcome = terminalMutationOutcomeSchema.safeParse(predecessor?.terminal_result);
  if (!predecessor || (outcome.success && outcome.data.outcome !== "applied")) {
    return { terminal: false, result: { outcome: "blocked_dependency", dependsOn: mutation.dependsOn } };
  }
  if (
    predecessor.workspace_id !== mutation.workspaceId || !outcome.success ||
    outcome.data.outcome !== "applied" || outcome.data.target?.entityType !== mutation.entityType ||
    outcome.data.target.entityId !== mutation.entityId || outcome.data.revision !== mutation.baseRevision
  ) {
    return invalid();
  }
  return null;
}

function chartCanMerge(entity: CanonicalEntity, mutation: Mutation): boolean {
  if (entity.entityType !== "chart" || mutation.entityType !== "chart") return false;
  const base = BigInt(mutation.baseRevision);
  return Object.keys(mutation.payload).every((key) => {
    if (key === "title") return BigInt(entity.titleChangedRevision) <= base;
    if (key === "color") return BigInt(entity.colorChangedRevision) <= base;
    return false;
  });
}

async function persistConflict(
  { ownerId, client }: OwnerCommandContext,
  mutation: Mutation,
  state: CanonicalEntity | undefined,
  target: "active" | "archived" | "missing",
): Promise<MutationDecision> {
  const candidate = mutation.baseValue == null
    ? null
    : entityRegistry[mutation.entityType].full.safeParse({ ...mutation.baseValue, ...mutation.payload });
  const local = candidate?.success
    ? { kind: "state", state: candidate.data }
    : { kind: "patch", patch: mutation.payload };
  const result = await client.query<{ id: string }>(
    `INSERT INTO sync_conflicts
      (owner_id, workspace_id, source_mutation_id, entity_type, entity_id,
       base_value, local_value, server_value, reviewed_revision, target)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [
      ownerId, mutation.workspaceId, mutation.mutationId, mutation.entityType, mutation.entityId,
      mutation.baseValue == null ? null : JSON.stringify(mutation.baseValue),
      JSON.stringify(local), state ? JSON.stringify(state.state) : null, state?.revision ?? null, target,
    ],
  );
  const conflictId = result.rows[0]?.id;
  if (!conflictId) throw new Error("Conflict insert did not return an ID.");
  return { terminal: true, result: { outcome: "conflict", conflictId } };
}

function referencesCurrent(mutation: Mutation, entities: CanonicalEntity[]): boolean {
  return (mutation.expectedRefs ?? []).every((ref) => entities.some(
    (row) => row.entityType === ref.entityType && row.entityId === ref.entityId && row.revision === ref.revision,
  ));
}

function referencesComplete(mutation: Mutation, transition: WorkflowTransition): boolean {
  const provided = mutation.expectedRefs ?? [];
  return provided.length === transition.requiredRefs.length && transition.requiredRefs.every((required) =>
    provided.some((ref) => ref.entityType === required.entityType && ref.entityId === required.entityId),
  );
}

async function applyPatch(
  context: OwnerCommandContext,
  mutation: Mutation,
  grant?: CommandRequest["grant"],
): Promise<MutationDecision> {
  const predecessor = await predecessorDecision(context, mutation, grant);
  if (predecessor) return predecessor;
  await lockWorkspaceEntities(context.client, mutation.workspaceId);
  const entities = await readWorkspaceEntities(context.client, mutation.workspaceId);
  const entity = entities.find(
    (row) => row.entityType === mutation.entityType && row.entityId === mutation.entityId,
  );
  const workspace = context.workspace;
  if (!workspace) return invalid();
  if (workspace.status === "archived") return persistConflict(context, mutation, entity, "archived");
  if (!entity) return persistConflict(context, mutation, undefined, "missing");
  if (BigInt(mutation.baseRevision) > BigInt(entity.revision) ||
    BigInt(mutation.baseWorkspaceRevision) > BigInt(workspace.revision)) return invalid();
  if (mutation.baseWorkspaceRevision !== workspace.revision) return persistConflict(context, mutation, entity, "active");
  if (!referencesCurrent(mutation, entities)) return persistConflict(context, mutation, entity, "active");
  if (mutation.baseRevision !== entity.revision && !chartCanMerge(entity, mutation)) {
    return persistConflict(context, mutation, entity, "active");
  }

  const { ownerId: _ownerId, ...wireWorkspace } = workspace;
  const currentProjection = { workspace: wireWorkspace, entities };
  const transition = mutation.entityType === "workflow"
    ? evaluateWorkflowTransition(currentProjection, checkoutDatasetV1, mutation.payload.stage) : undefined;
  if (transition && (!transition.allowed || !referencesComplete(mutation, transition))) return invalid();

  const written = await writeCanonicalPatch(context, workspace, entities, entity, mutation.payload, transition);
  if (!written) return invalid();
  const changes = await context.appendChanges(mutation.workspaceId, written.drafts, written.activity);
  return { terminal: true, result: { outcome: "applied", ...written.acknowledgement, changes } };
}

export async function writeCanonicalPatch(
  { client }: OwnerCommandContext,
  workspace: NonNullable<OwnerCommandContext["workspace"]>,
  entities: CanonicalEntity[],
  entity: CanonicalEntity,
  payload: Mutation["payload"],
  transition?: WorkflowTransition,
) {
  const { ownerId: _ownerId, ...wireWorkspace } = workspace;
  const currentProjection = { workspace: wireWorkspace, entities };
  const target = { entityType: entity.entityType, entityId: entity.entityId };
  const patch = transition
    ? { ...payload, reviewRequired: transition.reviewRequired }
    : payload;
  const fields = { ...entity.state, ...patch };
  if (canonicalJson(fields) === canonicalJson(entity.state)) {
    return {
      drafts: [],
      activity: undefined,
      acknowledgement: { revision: entity.revision, target, acknowledgedEntity: entity },
    };
  }

  const revision = String(BigInt(entity.revision) + 1n);
  const updatedAt = new Date().toISOString();
  const next = canonicalEntitySchema.safeParse({
    ...entity,
    revision,
    updatedAt,
    state: entity.entityType === "context"
      ? { ...fields, lastEvent: { type: "context_updated", sourceRevision: revision, occurredAt: updatedAt } }
      : fields,
  });
  if (!next.success) return null;
  if (entity.entityType === "chart" && next.data.entityType === "chart") {
    if (next.data.state.title !== entity.state.title) next.data.titleChangedRevision = revision;
    if (next.data.state.color !== entity.state.color) next.data.colorChangedRevision = revision;
  }

  const updated = [next.data];
  if (transition?.reason === "forward" && entity.entityType === "workflow" && entity.state.stage !== "submitted") {
    const contextRow = entities.find((row) => row.entityType === "context");
    if (!contextRow) return null;
    updated.push({
      ...contextRow,
      revision: String(BigInt(contextRow.revision) + 1n),
      updatedAt,
      state: {
        ...contextRow.state,
        lastCompleted: entity.state.stage,
        lastEvent: { type: "workflow_advanced", sourceRevision: revision, occurredAt: updatedAt },
      },
    });
  }

  const projection = {
    workspace: wireWorkspace,
    entities: entities.map((row) => updated.find(
      (changed) => changed.entityId === row.entityId && changed.entityType === row.entityType,
    ) ?? row),
  };
  if (entity.entityType !== "workflow") {
    const workflow = entities.find((row) => row.entityType === "workflow");
    if (workflow && workflow.state.stage !== "submitted" && !workflow.state.reviewRequired
      && workflowDependenciesChanged(workflow.state.stage, currentProjection, projection)) {
      const marked = {
        ...workflow,
        revision: String(BigInt(workflow.revision) + 1n),
        updatedAt,
        state: { ...workflow.state, reviewRequired: true },
      };
      updated.push(marked);
      projection.entities = projection.entities.map((row) => row.entityType === "workflow" ? marked : row);
    }
  }
  if (!completeWorkspaceProjectionSchema.safeParse(projection).success) return null;

  const drafts: ChangeDraft[] = [];
  for (const row of updated) {
    const saved = await updateCanonicalEntity(client, row, String(BigInt(row.revision) - 1n));
    drafts.push({
      operation: "upsert", entityType: saved.entityType, entityId: saved.entityId,
      revision: saved.revision, projection: saved,
    });
  }
  const activity = transition?.reason === "forward" ? "workflow_advanced" : patchActivity[entity.entityType];
  return { drafts, activity, acknowledgement: { revision, target } } as const;
}

export async function patchWorkspace(
  pool: Pool,
  principal: CommandPrincipal,
  input: Mutation,
  grant?: CommandRequest["grant"],
) {
  const mutation = mutationSchema.parse(input);
  const hash = createHash("sha256").update(serializeMutationHashInput(mutation)).digest("hex");
  return executeOwnerCommand<PatchOutcome>(pool, principal, {
    mutationId: mutation.mutationId,
    workspaceId: mutation.workspaceId,
    hash,
    ...(grant ? { grant } : {}),
  }, (context) => applyPatch(context, mutation, grant));
}
