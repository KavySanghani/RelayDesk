import { type Change, limits } from "@relaydesk/contracts";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { pullChanges } from "../src/sync/pull.js";
import { createSyncTokens } from "../src/sync/tokens.js";

const ownerId = "00000000-0000-4000-8000-000000000001";
const sessionId = "00000000-0000-4000-8000-000000000002";
const deviceId = "00000000-0000-4000-8000-000000000003";
const epoch = "00000000-0000-4000-8000-000000000004";
const workspaceId = "00000000-0000-4000-8000-000000000005";
const now = new Date("2026-11-30T00:00:00.000Z");
const principal = { userId: ownerId, sessionId };
const options = { deviceId, requestId: "x".repeat(100) };
const tokens = createSyncTokens("unit-test-sync-pull-secret-at-least-32-bytes");

function documentChange(sequence: number, body = ""): Change {
  return {
    operation: "upsert",
    entityType: "document",
    entityId: workspaceId,
    workspaceId,
    revision: "1",
    sequence: String(sequence),
    changedAt: now.toISOString(),
    projection: {
      entityType: "document",
      entityId: workspaceId,
      workspaceId,
      revision: "1",
      schemaVersion: 1,
      updatedAt: now.toISOString(),
      state: { body, format: "plain-text" },
    },
  };
}

function database(changes: { change: Change; commandId: string }[], minimum = 1, live = true) {
  const last = changes.at(-1)?.change.sequence ?? String(minimum - 1);
  const query = vi.fn(async (statement: string, params?: [string, string, string, number]) => {
    if (statement.includes("FROM auth_sessions")) {
      return { rows: live ? [{ epoch, last_seq: last, min_retained_seq: String(minimum), now }] : [] };
    }
    if (statement.includes("FROM change_log") && params) {
      const [, start, end, amount] = params;
      const rows = changes.filter(({ change }) => BigInt(change.sequence) >= BigInt(start)
        && BigInt(change.sequence) <= BigInt(end)).slice(0, amount);
      return {
        rows: rows.map(({ change, commandId }) => ({
          seq: change.sequence,
          workspace_id: change.workspaceId,
          command_id: commandId,
          entity_type: change.operation === "upsert" ? change.entityType : "workspace",
          entity_id: change.entityId,
          revision: change.revision,
          operation: change.operation,
          projection: change.operation === "upsert" ? change.projection : null,
          changed_at: now,
        })),
      };
    }
    return { rows: [] };
  });
  const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
  return { pool, query };
}

function cursorAfter(sequence: string) {
  return tokens.issueCursor({ ownerId, epoch, sequence }, now);
}

describe("ordered pull pages", () => {
  it("ends before a command that does not fit, then advances after its complete group", async () => {
    const { pool, query } = database([
      { change: documentChange(1), commandId: "one" },
      { change: documentChange(2), commandId: "two" },
      { change: documentChange(3), commandId: "two" },
    ]);
    const first = await pullChanges(pool, principal, tokens, { ...options, limit: 2 });
    expect(first).toMatchObject({ kind: "page", data: { hasMore: true, nextCursor: cursorAfter("1") } });
    if (first.kind !== "page") throw new Error("Expected first page.");
    expect(first.data.changes.map(({ sequence }) => sequence)).toEqual(["1"]);
    const second = await pullChanges(pool, principal, tokens, { ...options, limit: 2, cursor: first.data.nextCursor });
    if (second.kind !== "page") throw new Error("Expected second page.");
    expect(second.data.changes.map(({ sequence }) => sequence)).toEqual(["2", "3"]);
    expect(second.data).toMatchObject({ hasMore: false, nextCursor: cursorAfter("3") });
    await expect(pullChanges(pool, principal, tokens, { ...options, limit: 1, cursor: first.data.nextCursor }))
      .resolves.toEqual({ kind: "rejected", code: "VALIDATION_ERROR" });
    await expect(pullChanges(pool, principal, tokens, { ...options, cursor: cursorAfter("2") }))
      .resolves.toEqual({ kind: "rejected", code: "RESYNC_REQUIRED" });
    expect(query).toHaveBeenCalledWith("BEGIN ISOLATION LEVEL REPEATABLE READ");
    expect(query).toHaveBeenCalledWith(expect.stringContaining("FROM auth_sessions"), [sessionId, ownerId]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("FROM change_log"), [ownerId, "1", "3", 4]);
  });

  it("accepts the exact retention boundary and rejects older, future, and wrong-epoch cursors", async () => {
    const { pool } = database([{ change: documentChange(5), commandId: "only" }], 5);
    await expect(pullChanges(pool, principal, tokens, { ...options, cursor: cursorAfter("4") }))
      .resolves.toMatchObject({ kind: "page", data: { hasMore: false, nextCursor: cursorAfter("5") } });
    await expect(pullChanges(pool, principal, tokens, { ...options, cursor: cursorAfter("5") }))
      .resolves.toMatchObject({ kind: "page", data: { changes: [], hasMore: false, nextCursor: cursorAfter("5") } });
    for (const cursor of [undefined, cursorAfter("3"), cursorAfter("6")]) {
      await expect(pullChanges(pool, principal, tokens, { ...options, ...(cursor === undefined ? {} : { cursor }) }))
        .resolves.toEqual({ kind: "rejected", code: "RESYNC_REQUIRED" });
    }
    const wrongEpoch = tokens.issueCursor({ ownerId, sequence: "4", epoch: deviceId }, now);
    await expect(pullChanges(pool, principal, tokens, { ...options, cursor: wrongEpoch }))
      .resolves.toEqual({ kind: "rejected", code: "EPOCH_MISMATCH" });
    const signedOut = database([], 1, false);
    await expect(pullChanges(signedOut.pool, principal, tokens, options))
      .resolves.toEqual({ kind: "rejected", code: "AUTH_REQUIRED" });
  });

  it("checks the serialized UTF-8 response envelope at the exact byte limit", async () => {
    const escaped = String.fromCharCode(1);
    const changes = Array.from({ length: 5 }, (_, index) => documentChange(index + 1, escaped.repeat(16_384)));
    const baseline = Buffer.byteLength(JSON.stringify({
      data: {
        changes: [...changes, documentChange(6)],
        nextCursor: cursorAfter("6"), hasMore: true, epoch,
        replayGrant: tokens.issueReplayGrant({ ownerId, epoch, deviceId }, now),
      },
      meta: { requestId: options.requestId },
    }));
    const free = limits.pullBytes - baseline;
    const exactBody = escaped.repeat(Math.floor(free / 6)) + "a".repeat(free % 6);
    for (const extra of ["", "雪"]) {
      const candidates = [...changes, documentChange(6, exactBody + extra), documentChange(7)];
      const { pool } = database(candidates.map((change) => ({ change, commandId: change.sequence })));
      const page = await pullChanges(pool, principal, tokens, options);
      if (page.kind !== "page") throw new Error("Expected a page within the byte cap.");
      const length = Buffer.byteLength(JSON.stringify({ data: page.data, meta: { requestId: options.requestId } }));
      expect(length).toBeLessThanOrEqual(limits.pullBytes);
      expect(page.data).toMatchObject({ hasMore: true, nextCursor: cursorAfter(extra ? "5" : "6") });
      if (!extra) expect(length).toBe(limits.pullBytes);
    }
  });
});
