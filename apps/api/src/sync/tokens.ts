import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { epochSchema, highWaterSchema, signedTokenSchema, uuidSchema } from "@relaydesk/contracts";
import { z } from "zod";
import type { CommandGrant } from "../domain/types.js";
import { replayGrantTtlMs } from "./retention-policy.js";

const cursorTtlSeconds = 7 * 24 * 60 * 60;
const replayGrantTtlSeconds = replayGrantTtlMs / 1_000;
const tokenPattern = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const expirySchema = z.int().min(1).max(253_402_300_799);
const tokenClaims = {
  v: z.literal(1),
  ownerId: uuidSchema,
  epoch: epochSchema,
  exp: expirySchema,
};
const cursorClaimsSchema = z.strictObject({ ...tokenClaims, sequence: highWaterSchema });
const conflictCursorClaimsSchema = z.strictObject({
  ...tokenClaims,
  createdAt: z.iso.datetime({ precision: 6 }),
  conflictId: uuidSchema,
});
const replayGrantClaimsSchema = z.strictObject({
  ...tokenClaims,
  deviceId: uuidSchema,
  grantId: uuidSchema,
  iat: expirySchema,
}).refine(({ exp, iat }) => exp - iat === replayGrantTtlSeconds);

type CursorClaims = z.infer<typeof cursorClaimsSchema>;
type ConflictCursorClaims = z.infer<typeof conflictCursorClaimsSchema>;
type ConflictCursorPosition = Pick<ConflictCursorClaims, "createdAt" | "conflictId">;
type ReplayGrantClaims = z.infer<typeof replayGrantClaimsSchema>;
type TokenPurpose = "cursor" | "conflict-cursor" | "replay-grant";

export interface SyncTokens {
  issueCursor(scope: Pick<CursorClaims, "ownerId" | "epoch" | "sequence">, now?: Date): string;
  verifyCursor(token: string, ownerId: string, now?: Date): Pick<CursorClaims, "epoch" | "sequence"> | null;
  issueConflictCursor(scope: ConflictCursorPosition & Pick<ConflictCursorClaims, "ownerId" | "epoch">, now: Date): string;
  verifyConflictCursor(token: string, ownerId: string, epoch: string, now: Date): ConflictCursorPosition | null;
  issueReplayGrant(scope: Pick<ReplayGrantClaims, "ownerId" | "epoch" | "deviceId">, now?: Date): string;
  /** Retain signed expiry for receipt lookup and the canonical writer's database-clock check. */
  verifyReplayGrant(token: string, ownerId: string, deviceId: string): CommandGrant | null;
}

function epochSeconds(now: Date): number {
  return Math.floor(now.getTime() / 1_000);
}

export function createSyncTokens(secret: string): SyncTokens {
  if (Buffer.byteLength(secret) < 32 || !secret.trim()) {
    throw new Error("Sync requires a server signing secret of at least 32 bytes.");
  }

  function signature(purpose: TokenPurpose, body: string): string {
    return createHmac("sha256", secret).update(`relaydesk-sync-${purpose}-v1\0${body}`, "ascii").digest("base64url");
  }

  function issue(purpose: TokenPurpose, claims: CursorClaims | ConflictCursorClaims | ReplayGrantClaims): string {
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${body}.${signature(purpose, body)}`;
  }

  function read(purpose: TokenPurpose, token: string): unknown {
    if (!signedTokenSchema.safeParse(token).success) return null;
    const [, body, tag] = tokenPattern.exec(token) ?? [];
    if (body === undefined || tag === undefined) return null;
    const expected = signature(purpose, body);
    if (!timingSafeEqual(Buffer.from(tag, "ascii"), Buffer.from(expected, "ascii"))) return null;

    const decoded = Buffer.from(body, "base64url");
    if (decoded.toString("base64url") !== body) return null;
    try {
      return JSON.parse(decoded.toString("utf8")) as unknown;
    } catch {
      return null;
    }
  }

  return {
    issueCursor(scope, now = new Date()) {
      return issue("cursor", cursorClaimsSchema.parse({ ...scope, v: 1, exp: epochSeconds(now) + cursorTtlSeconds }));
    },
    verifyCursor(token, ownerId, now = new Date()) {
      const claims = cursorClaimsSchema.safeParse(read("cursor", token));
      const timestamp = epochSeconds(now);
      if (!claims.success || claims.data.ownerId !== ownerId
        || claims.data.exp <= timestamp || claims.data.exp > timestamp + cursorTtlSeconds) return null;
      const { epoch, sequence } = claims.data;
      return { epoch, sequence };
    },
    issueConflictCursor(scope, now) {
      return issue("conflict-cursor",
        conflictCursorClaimsSchema.parse({ ...scope, v: 1, exp: epochSeconds(now) + cursorTtlSeconds }));
    },
    verifyConflictCursor(token, ownerId, epoch, now) {
      const claims = conflictCursorClaimsSchema.safeParse(read("conflict-cursor", token));
      const timestamp = epochSeconds(now);
      if (!claims.success || claims.data.ownerId !== ownerId || claims.data.epoch !== epoch
        || claims.data.exp <= timestamp || claims.data.exp > timestamp + cursorTtlSeconds) return null;
      const { createdAt, conflictId } = claims.data;
      return { createdAt, conflictId };
    },
    issueReplayGrant(scope, now = new Date()) {
      const iat = epochSeconds(now);
      return issue("replay-grant", replayGrantClaimsSchema.parse({
        ...scope, v: 1, grantId: randomUUID(), iat, exp: iat + replayGrantTtlSeconds,
      }));
    },
    verifyReplayGrant(token, ownerId, deviceId) {
      const claims = replayGrantClaimsSchema.safeParse(read("replay-grant", token));
      if (!claims.success || claims.data.ownerId !== ownerId || claims.data.deviceId !== deviceId) return null;
      const { epoch, grantId, exp } = claims.data;
      return { deviceId, epoch, grantId, expiresAt: new Date(exp * 1_000).toISOString() };
    },
  };
}
