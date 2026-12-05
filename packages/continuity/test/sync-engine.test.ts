import {
  canonicalJson, limits, pushRequestSchema, sealedMutationSchema, type PullResponse, type PushResponse,
} from "@relaydesk/contracts";
import { afterEach, expect, test, vi } from "vitest";
import type { OwnerSyncCoordinator, SyncWorker } from "../src/coordination/coordinator.js";
import type { OwnerRepository } from "../src/storage/repository.js";
import type { OutboxEntry, SealBinding } from "../src/storage/types.js";
import { OwnerSyncEngine } from "../src/sync/engine.js";
import { type SyncTransport, SyncTransportError } from "../src/sync/transport.js";

const id = (part: number) => `00000000-0000-4000-8000-${String(part).padStart(12, "0")}`;
const owner = { ownerId: id(1), token: id(2), generation: id(3) };
const deviceId = id(5);
const epoch = id(6);
const binding = { deviceId, epoch, replayGrant: "original-grant" };
const applied: Extract<PushResponse["results"][number]["result"], { outcome: "applied" }> = {
  outcome: "applied", revision: "2", changes: [],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function edit(number: number, transport?: SealBinding, body = "Pending\nédit"): OutboxEntry {
  const workspaceId = id(number + 100);
  const mutation = {
    mutationId: id(number + 200), workspaceId, entityId: workspaceId, entityType: "document", operation: "patch",
    baseRevision: "1", baseWorkspaceRevision: "1", payload: { body },
  } as const;
  return {
    mutationId: mutation.mutationId, workspaceId, entityId: workspaceId, entityType: "document",
    localSeq: number, status: transport ? "sealed" : "unsealed", mutation,
    baseEntity: {
      workspaceId, entityId: workspaceId, entityType: "document", schemaVersion: 1,
      revision: "1", updatedAt: "2026-11-30T12:00:00.000Z", state: { body: "", format: "plain-text" },
    },
    ...(transport && { seal: seal(mutation, transport) }),
  };
}

function seal(mutation: OutboxEntry["mutation"], transport: SealBinding) {
  return {
    wire: sealedMutationSchema.parse({ ...transport, mutation }),
    canonicalBytes: canonicalJson(mutation),
    hash: "a".repeat(64),
  };
}

function setup(initial: OutboxEntry[] = []) {
  const queue = new Map(initial.map((entry) => [entry.mutationId, entry]));
  const events: string[] = [];
  let cursor: string | null = null;
  let retry: { retryAt: number; code?: string } | undefined;
  let active: AbortController;
  const storage = {
    readQueue: vi.fn(async () => ({
      cursor, sealed: [...queue.values()].filter((item) => item.status === "sealed"),
      unsealed: [...queue.values()].filter((item) => item.status === "unsealed"),
      recoveryPending: [...queue.values()].some((item) => item.recovery?.generation === owner.generation),
    })),
    readServerRetry: vi.fn(async () => retry && retry.retryAt > Date.now() ? retry : undefined),
    deferServerRetry: vi.fn(async (next: typeof retry) => { retry = next; }),
    seal: vi.fn(async (mutationId: string, transport: SealBinding) => {
      const entry = queue.get(mutationId);
      if (!entry) throw new Error("Missing fixture entry.");
      const persisted = entry.seal ?? seal(entry.mutation, transport);
      queue.set(mutationId, { ...entry, status: "sealed", seal: persisted });
      return persisted;
    }),
    applyAck: vi.fn(async (mutationId: string, _result: PushResponse["results"][number]["result"]) => {
      queue.delete(mutationId);
    }),
    applyPull: vi.fn(async (sentCursor: string | null, page: PullResponse) => {
      expect(sentCursor).toBe(cursor);
      cursor = page.nextCursor;
    }),
  };
  const coordinator = {
    async runIfAvailable<Result>(work: (worker: SyncWorker) => Promise<Result>) {
      active = new AbortController();
      return {
        ran: true as const,
        result: await work({
          lease: { ...owner, leaseId: id(4) },
          signal: active.signal,
          assertCurrent: async () => { active.signal.throwIfAborted(); },
          notifyChanged: vi.fn(),
        }),
      };
    },
  };
  const sent: string[] = [];
  const committed = new Set<string>();
  const transport = {
    verifyOwner: vi.fn<SyncTransport["verifyOwner"]>().mockImplementation(async (ownerId) => {
      expect(ownerId).toBe(owner.ownerId);
      events.push("verify");
    }),
    pull: vi.fn<SyncTransport["pull"]>().mockImplementation(async ({ cursor }) => {
      events.push(`pull:${cursor}`);
      return { changes: [], hasMore: false, epoch, replayGrant: "fresh-grant", nextCursor: `cursor-${events.length}` };
    }),
    push: vi.fn<SyncTransport["push"]>().mockImplementation(async ({ body }) => {
      const decoded = pushRequestSchema.parse(JSON.parse(body));
      events.push(`push:${decoded.replayGrant}`);
      sent.push(body);
      return {
        results: decoded.mutations.map(({ mutationId }) => {
          if (committed.has(mutationId)) return { mutationId, result: { outcome: "duplicate", original: applied } };
          committed.add(mutationId);
          return { mutationId, result: applied };
        }),
      };
    }),
  };
  const newEngine = () => new OwnerSyncEngine(
    { worker: () => storage } as unknown as OwnerRepository, coordinator as unknown as OwnerSyncCoordinator,
    owner, deviceId, transport,
  );
  return { engine: newEngine(), newEngine, storage, queue, events, transport, sent, revoke: () => active.abort() };
}

test("lost responses replay canonical bytes and the sealed grant before refreshing the cursor", async () => {
  const pending = edit(1);
  const { engine, queue, events, transport, sent } = setup([pending]);
  let original: string | undefined;
  transport.push.mockImplementationOnce(async ({ body }) => {
    original = body;
    throw new SyncTransportError(0);
  });
  expect(await engine.run()).toMatchObject({ state: "offline" });
  expect(queue.get(pending.mutationId)?.status).toBe("sealed");
  expect(await engine.run()).toEqual({ state: "idle" });
  expect(sent).toEqual([original]);
  expect(events).toEqual(["verify", "pull:null", "verify", "push:fresh-grant", "pull:cursor-2"]);
  expect(queue.size).toBe(0);
});

test("reconciles binding groups, applies partial results and uploads independent work", async () => {
  const first = edit(1, binding);
  const retryable = edit(2, binding);
  const otherGrant = edit(3, { ...binding, replayGrant: "later-grant" });
  const fresh = edit(4);
  const { engine, queue, events, transport, storage } = setup([first, retryable, otherGrant, fresh]);
  transport.push.mockImplementationOnce(async ({ body }) => {
    const decoded = pushRequestSchema.parse(JSON.parse(body));
    expect(decoded.replayGrant).toBe(binding.replayGrant);
    expect(decoded.mutations.map(({ mutationId }) => mutationId)).toEqual([first.mutationId, retryable.mutationId]);
    events.push(`push:${decoded.replayGrant}`);
    return {
      results: [
        { mutationId: first.mutationId, result: { outcome: "duplicate", original: applied } },
        { mutationId: retryable.mutationId, result: { outcome: "retryable", code: "UNAVAILABLE" } },
      ],
    };
  });
  expect(await engine.run()).toMatchObject({ state: "retrying", code: "UNAVAILABLE" });
  expect(events).toEqual([
    "verify", "push:original-grant", "push:later-grant", "pull:null", "push:fresh-grant", "pull:cursor-4",
  ]);
  expect([...queue.keys()]).toEqual([retryable.mutationId]);
  expect(storage.applyAck).toHaveBeenCalledTimes(3);
});

test("retains only unknown results when a success response omits a batch item", async () => {
  const first = edit(1, binding);
  const second = edit(2, binding);
  const { engine, queue, transport } = setup([first, second]);
  transport.push.mockResolvedValueOnce({ results: [{ mutationId: second.mutationId, result: applied }] });
  expect(await engine.run()).toMatchObject({ state: "retrying", code: "INVALID_SYNC_RESPONSE" });
  expect([...queue.keys()]).toEqual([first.mutationId]);
});

test("retryable sealed groups do not starve groups behind the reconciliation bound", async () => {
  const entries = Array.from({ length: 5 }, (_, index) => edit(index + 1, { ...binding, replayGrant: `grant-${index}` }));
  const last = entries.at(-1);
  const { engine, queue, transport } = setup(entries);
  transport.push.mockImplementation(async ({ body }) => {
    const decoded = pushRequestSchema.parse(JSON.parse(body));
    return {
      results: decoded.mutations.map(({ mutationId }) => ({
        mutationId, result: mutationId === last?.mutationId ? applied : { outcome: "retryable", code: "UNAVAILABLE" },
      })),
    };
  });
  expect(await engine.run()).toMatchObject({ state: "retrying" });
  expect(transport.push).toHaveBeenCalledTimes(4);
  expect(queue.size).toBe(5);
  expect(await engine.run()).toMatchObject({ state: "retrying" });
  expect(queue.size).toBe(4);
  expect([...queue.values()]).not.toContain(last);
});

test("an aborted ACK write leaves immutable bytes for a duplicate retry", async () => {
  const pending = edit(1, binding);
  const { engine, queue, sent, storage } = setup([pending]);
  storage.applyAck.mockRejectedValueOnce(new DOMException("Write transaction aborted.", "AbortError"));
  expect(await engine.run()).toEqual({ state: "storage-error" });
  expect(queue.has(pending.mutationId)).toBe(true);
  expect(await engine.run()).toEqual({ state: "idle" });
  expect(sent).toEqual([sent[0], sent[0]]);
  expect(storage.applyAck).toHaveBeenLastCalledWith(pending.mutationId, { outcome: "duplicate", original: applied });
  expect(queue.size).toBe(0);
});

test("a reopened worker still pauses for an interrupted same-generation recovery", async () => {
  const sealed = edit(1, binding);
  const held: OutboxEntry = {
    ...sealed,
    status: "blocked",
    recovery: { generation: owner.generation, disposition: "expired-unapplied" },
  };
  const { engine, transport } = setup([held]);
  expect(await engine.run()).toEqual({ state: "resync-required", code: "RECOVERY_PENDING" });
  expect(transport.verifyOwner).toHaveBeenCalledOnce();
  expect(transport.pull).not.toHaveBeenCalled();
  expect(transport.push).not.toHaveBeenCalled();
});

test("lease loss stops ACK writes and leaves the sealed item for another worker", async () => {
  const pending = edit(1, binding);
  const { engine, transport, storage, queue, revoke } = setup([pending]);
  transport.push.mockImplementationOnce(async () => {
    revoke();
    return { results: [{ mutationId: pending.mutationId, result: applied }] };
  });
  expect(await engine.run()).toEqual({ state: "busy" });
  expect(storage.applyAck).not.toHaveBeenCalled();
  expect(queue.has(pending.mutationId)).toBe(true);
  expect(await engine.run()).toEqual({ state: "idle" });
  expect(queue.size).toBe(0);
});

test("does not push across auth, permission or resync boundaries, and honors rate limits across workers", async () => {
  vi.useFakeTimers();
  const now = Date.parse("2026-11-30T12:00:00Z");
  vi.setSystemTime(now);
  vi.spyOn(Math, "random").mockReturnValue(0);
  const { engine, newEngine, queue, transport } = setup([edit(1, binding)]);
  transport.push.mockRejectedValueOnce(new SyncTransportError(429, 8_000, "RATE_LIMITED"));
  expect(await engine.run()).toEqual({ state: "retrying", retryAt: now + 8_000, code: "RATE_LIMITED" });
  expect(await newEngine().run()).toEqual({ state: "retrying", retryAt: now + 8_000, code: "RATE_LIMITED" });
  expect(transport.verifyOwner).toHaveBeenCalledTimes(1);
  vi.setSystemTime(now + 8_000);
  transport.push.mockRejectedValueOnce(new SyncTransportError(503, undefined, "UNAVAILABLE"));
  expect(await engine.run()).toEqual({ state: "retrying", retryAt: now + 10_000, code: "UNAVAILABLE" });
  transport.verifyOwner.mockRejectedValueOnce(new SyncTransportError(401, undefined, "AUTH_REQUIRED"));
  expect(await engine.run()).toEqual({ state: "auth-required", code: "AUTH_REQUIRED" });
  transport.verifyOwner.mockRejectedValueOnce(new SyncTransportError(403, undefined, "FORBIDDEN"));
  expect(await engine.run()).toEqual({ state: "needs-attention", code: "FORBIDDEN" });
  transport.push.mockRejectedValueOnce(new SyncTransportError(410, undefined, "EPOCH_MISMATCH"));
  expect(await engine.run()).toEqual({ state: "resync-required", code: "EPOCH_MISMATCH" });
  expect(transport.push).toHaveBeenCalledTimes(3);
  expect(transport.pull).not.toHaveBeenCalled();
  expect(queue.size).toBe(1);
});

test("bounds each pull pass and resumes from the last durably applied cursor", async () => {
  const { engine, transport, storage } = setup();
  const projection = edit(1).baseEntity;
  let page = 0;
  transport.pull.mockImplementation(async ({ cursor, limit }) => {
    expect(cursor).toBe(page ? `page-${page}` : null);
    expect(limit).toBe(limits.pullItems);
    page += 1;
    return {
      changes: [{
        operation: "upsert", entityId: projection.entityId, entityType: projection.entityType,
        workspaceId: projection.workspaceId, revision: projection.revision, sequence: String(page),
        changedAt: projection.updatedAt, projection,
      }],
      hasMore: page < 5, epoch, replayGrant: "grant", nextCursor: `page-${page}`,
    };
  });
  expect(await engine.run()).toEqual({ state: "more" });
  expect(storage.applyPull).toHaveBeenCalledTimes(4);
  expect(await engine.run()).toEqual({ state: "idle" });
  expect(storage.applyPull).toHaveBeenCalledTimes(5);
});

test("uses actual UTF-8 push bytes to split independent items before the API cap", async () => {
  const escaped = "\u001f".repeat(16 * 1024);
  const { engine, sent, queue } = setup([edit(1, undefined, escaped), edit(2, undefined, escaped), edit(3, undefined, escaped)]);
  expect(await engine.run()).toEqual({ state: "more" });
  expect(await engine.run()).toEqual({ state: "idle" });
  expect(sent.map((body) => pushRequestSchema.parse(JSON.parse(body)).mutations.length)).toEqual([2, 1]);
  expect(queue.size).toBe(0);
});
