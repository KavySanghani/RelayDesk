import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSyncTokens } from "../src/sync/tokens.js";

const secret = "unit-test-sync-token-secret-at-least-32-bytes";
const ownerId = "00000000-0000-4000-8000-000000000001";
const otherOwner = "00000000-0000-4000-8000-000000000002";
const deviceId = "00000000-0000-4000-8000-000000000003";
const otherDevice = "00000000-0000-4000-8000-000000000004";
const epoch = "00000000-0000-4000-8000-000000000005";
const issuedAt = new Date("2026-11-30T00:00:00.000Z");
const expiresAt = new Date("2026-12-07T00:00:00.000Z");
const tokens = createSyncTokens(secret);

function sign(purpose: "cursor" | "replay-grant", payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const tag = createHmac("sha256", secret).update(`relaydesk-sync-${purpose}-v1\0${body}`, "ascii").digest("base64url");
  return `${body}.${tag}`;
}

describe("signed sync tokens", () => {
  it("binds a lossless cursor to the owner, epoch, and seven-day absolute expiry", () => {
    const sequence = "9223372036854775807";
    const cursor = tokens.issueCursor({ ownerId, epoch, sequence }, issuedAt);
    const justBeforeExpiry = new Date(expiresAt.getTime() - 1);
    expect(tokens.verifyCursor(cursor, ownerId, justBeforeExpiry)).toEqual({ epoch, sequence });
    expect(tokens.verifyCursor(cursor, ownerId, expiresAt)).toBeNull();
    expect(tokens.verifyCursor(cursor, otherOwner, issuedAt)).toBeNull();
    expect(tokens.verifyCursor(`${cursor}x`, ownerId, issuedAt)).toBeNull();
    expect(tokens.verifyCursor(`A${cursor}`, ownerId, issuedAt)).toBeNull();
    expect(createSyncTokens(`${secret}-different`).verifyCursor(cursor, ownerId, issuedAt)).toBeNull();
  });

  it("rejects signed malformed claims and requires the cursor HMAC purpose", () => {
    const claims = { v: 1, ownerId, epoch, sequence: "0", exp: expiresAt.getTime() / 1_000 };
    expect(tokens.verifyCursor(sign("cursor", claims), ownerId, issuedAt)).toEqual({ epoch, sequence: "0" });
    expect(tokens.verifyCursor(sign("replay-grant", claims), ownerId, issuedAt)).toBeNull();
    for (const sequence of ["00", "-1", "+1", "1e3", "1\n", "9223372036854775808", 1]) {
      expect(tokens.verifyCursor(sign("cursor", { ...claims, sequence }), ownerId, issuedAt)).toBeNull();
    }
    expect(tokens.verifyCursor(sign("cursor", { ...claims, v: 2 }), ownerId, issuedAt)).toBeNull();
    expect(tokens.verifyCursor(sign("cursor", { ...claims, deviceId }), ownerId, issuedAt)).toBeNull();
  });

  it("binds a replay grant to owner, device and epoch, and exposes its signed expiry for receipt reconciliation", () => {
    const grant = tokens.issueReplayGrant({ ownerId, deviceId, epoch }, issuedAt);
    const another = tokens.issueReplayGrant({ ownerId, deviceId, epoch }, issuedAt);
    expect(tokens.verifyReplayGrant(grant, ownerId, deviceId)).toEqual({
      deviceId, epoch, grantId: expect.any(String), expiresAt: expiresAt.toISOString(),
    });
    expect(tokens.verifyReplayGrant(another, ownerId, deviceId)?.grantId)
      .not.toBe(tokens.verifyReplayGrant(grant, ownerId, deviceId)?.grantId);
    expect(tokens.verifyReplayGrant(grant, ownerId, otherDevice)).toBeNull();
    expect(tokens.verifyReplayGrant(grant, otherOwner, deviceId)).toBeNull();
    expect(tokens.verifyReplayGrant(`A${grant}`, ownerId, deviceId)).toBeNull();
    const claims = {
      v: 1, epoch, ownerId, deviceId, grantId: otherDevice,
      iat: issuedAt.getTime() / 1_000, exp: expiresAt.getTime() / 1_000,
    };
    expect(tokens.verifyReplayGrant(sign("cursor", claims), ownerId, deviceId)).toBeNull();
    expect(tokens.verifyReplayGrant(sign("replay-grant", { ...claims, exp: claims.exp + 1 }), ownerId, deviceId))
      .toBeNull();
  });
});
