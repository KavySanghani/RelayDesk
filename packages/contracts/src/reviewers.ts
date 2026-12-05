import { z } from "zod";
import {
  chartKindSchema, chartStateSchema, contextStateSchema, decisionStateSchema, documentStateSchema,
  scenarioStateSchema, workflowStateSchema, workspaceInfoSchema,
} from "./entities.js";
import { limits, utcTimestampSchema, uuidSchema } from "./scalars.js";

export const accountEmailSchema = z.string().max(320).trim().toLowerCase().pipe(z.email().max(254));
export const reviewerPageSize = 30;

export const reviewerCommandSchema = z.strictObject({
  mutationId: uuidSchema,
  operation: z.enum(["grant", "revoke"]),
  email: accountEmailSchema,
});

export const reviewerCommandAckSchema = z.strictObject({
  email: accountEmailSchema,
  operation: reviewerCommandSchema.shape.operation,
});

export const reviewerListSchema = z.strictObject({
  reviewers: z.strictObject({ email: accountEmailSchema, grantedAt: utcTimestampSchema }).array().max(reviewerPageSize),
  nextCursor: uuidSchema.nullable(),
});

const workspaceLinkFields = workspaceInfoSchema.pick({ id: true, name: true, status: true }).shape;
export const reviewerWorkspaceLinkSchema = z.strictObject({ ...workspaceLinkFields, role: z.literal("reviewer") });
export const workspaceListSchema = z.strictObject({
  workspaces: workspaceInfoSchema.array().max(limits.ownedWorkspaces),
  shared: reviewerWorkspaceLinkSchema.array().max(reviewerPageSize),
  nextSharedCursor: uuidSchema.nullable(),
});

export const reviewerWorkspaceSchema = z.strictObject({
  workspace: reviewerWorkspaceLinkSchema,
  context: contextStateSchema.pick({ objective: true, rationale: true, observation: true, hypothesis: true }),
  document: documentStateSchema,
  charts: z.strictObject({ kind: chartKindSchema, configuration: chartStateSchema }).array().length(3),
  scenario: scenarioStateSchema,
  workflow: workflowStateSchema,
  decision: decisionStateSchema,
});

export type ReviewerCommand = z.infer<typeof reviewerCommandSchema>;
export type ReviewerWorkspace = z.infer<typeof reviewerWorkspaceSchema>;
export type ReviewerWorkspaceLink = z.infer<typeof reviewerWorkspaceLinkSchema>;
