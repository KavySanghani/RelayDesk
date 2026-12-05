import type { ResumeResponse } from "@relaydesk/contracts";
import type { OwnerDatabase } from "./database.js";
import type { ResumeVisibility, ShadowEntity, WorkspaceRecord } from "./types.js";

type RecoveryTarget = Pick<ShadowEntity, "entityType" | "entityId" | "revision" | "verifiedThrough">;

function targetKey({ entityType, entityId }: RecoveryTarget): string {
  return `${entityType}:${entityId}`;
}

export function resumeVisibility({ canonical, manifest, readAt }: ResumeResponse): ResumeVisibility {
  const unavailable: ResumeVisibility["unavailable"] = {};
  for (const type of ["context", "document", "workflow", "scenario", "decision", "operational"] as const) {
    if (!canonical.entities.some(({ entityType }) => entityType === type)) unavailable[type] = manifest.refs[type];
  }
  const charts = manifest.chartRefs.map(({ id, revision }) =>
    canonical.entities.some(({ entityType, entityId }) => entityType === "chart" && entityId === id)
      ? { id } : { id, unavailableRevision: revision });
  const kind = manifest.lastMeaningfulAction;
  const source = manifest.lastMeaningfulActionSource;
  const activity = kind && source && (source.entityType === "workspace" || canonical.entities.some((row) =>
    row.entityType === source.entityType && row.entityId === source.entityId)) ? { kind, source } : undefined;
  return { highWater: manifest.highWater, readAt, unavailable, charts, ...(activity && { activity }) };
}

export function isLaterResume(incoming: ResumeVisibility, existing: ResumeVisibility): boolean {
  const sequence = BigInt(incoming.highWater) - BigInt(existing.highWater);
  return sequence > 0n || sequence === 0n && Date.parse(incoming.readAt) > Date.parse(existing.readAt);
}

export function isRecoveryVisible(visibility: ResumeVisibility | undefined, target: RecoveryTarget): boolean {
  if (!visibility || target.verifiedThrough !== undefined && BigInt(target.verifiedThrough) > BigInt(visibility.highWater)) {
    return true;
  }
  const { entityType, entityId, revision } = target;
  let unavailableRevision: string | null | undefined;
  if (entityType === "chart") {
    const chart = visibility.charts.find(({ id }) => id === entityId);
    unavailableRevision = chart ? chart.unavailableRevision : null;
  } else {
    unavailableRevision = visibility.unavailable[entityType];
  }
  return unavailableRevision === undefined || unavailableRevision !== null && BigInt(revision) > BigInt(unavailableRevision);
}

export function hiddenRecoveryTargets(visibility: ResumeVisibility | undefined, shadows: readonly ShadowEntity[]): Set<string> {
  return new Set(shadows.filter((row) => row.entity && !isRecoveryVisible(visibility, row)).map(targetKey));
}

export function recoveryShadows(db: OwnerDatabase, workspace: WorkspaceRecord): Promise<ShadowEntity[]> {
  return db.serverEntities.where("[generation+workspaceId]").equals([workspace.generation, workspace.id]).toArray();
}

export function recoveryVisibilityKey(hidden: ReadonlySet<string>): string {
  return [...hidden].sort().join(";");
}

export function isHiddenRecoveryTarget(hidden: ReadonlySet<string>, target: RecoveryTarget): boolean {
  return hidden.has(targetKey(target));
}
