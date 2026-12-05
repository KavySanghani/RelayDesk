export async function verifyRebootstrap(page) {
  await page.evaluate(async () => {
    const { Dexie, OwnerAccess, OwnerDatabase, OwnerRepository, OwnerSyncCoordinator, fixture } = window.relayIndexedDbTest;
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const rejected = (operation) => operation.then(() => false, () => true);
    const access = new OwnerAccess(`rebootstrap-${crypto.randomUUID()}`);
    const ownerId = crypto.randomUUID();
    const fence = await access.verifyOwner({ ownerId, role: "owner", sessionInstance: crypto.randomUUID() });
    const db = new OwnerDatabase(ownerId);
    const repo = new OwnerRepository(db);
    const workspaceId = crypto.randomUUID();
    const missingId = crypto.randomUUID();
    const missingDatasetId = crypto.randomUUID();
    const initial = fixture(workspaceId);
    const missingDatasetProjection = fixture(missingDatasetId);
    const epoch = crypto.randomUUID();
    const binding = { deviceId: await access.deviceId(), epoch, replayGrant: "grant.expired" };
    const snapshot = {
      workspaces: [initial, { ...missingDatasetProjection, workspace: { ...missingDatasetProjection.workspace, datasetVersion: 2 } }],
      epoch, highWater: "5", replayGrant: "grant.renewed", nextCursor: "cursor.rebootstrap",
    };
    const documentIntent = (id, body) => ({ workspaceId: id, entityId: id, entityType: "document", payload: { body } });
    const document = (projection) => projection.entities.find(({ entityType }) => entityType === "document");
    const change = (sequence, revision, body) => ({
      sequence, workspaceId, entityId: workspaceId, entityType: "document", revision,
      changedAt: document(initial).updatedAt, operation: "upsert",
      projection: { ...document(initial), revision, state: { body, format: "plain-text" } },
    });
    const firstMinute = Date.parse("2026-10-10T09:00:00.000Z");
    const toUtc = (minute) => new Date(firstMinute + 60_000 * minute).toISOString();
    const dataset = {
      version: 1, synthetic: true, id: "checkout-demo", bucketSeconds: 60, start: toUtc(0), end: toUtc(120),
      buckets: Array.from({ length: 240 }, (_, index) => ({
        id: String(index), timestamp: toUtc(Math.floor(index / 2)), service: index % 2 ? "payment" : "checkout",
        requests: index === 0 ? 24_000 : 0, failures: index === 0 ? 2_016 : 0, p95LatencyMs: 0,
      })),
      demoSlice: { service: "checkout", start: toUtc(0), end: toUtc(1), requests: 24_000, failures: 2_016 },
    };
    try {
      await repo.bootstrap(fence, initial, { ...binding, highWater: "2", cursor: "cursor.old" });
      await repo.bootstrap(fence, fixture(missingId));
      await repo.bootstrap(fence, missingDatasetProjection);
      await access.setOfflineOptIn(fence, true);
      await db.datasets.add({ version: 1, value: dataset });
      await db.meta.update("owner", { offlinePreparations: Object.fromEntries([workspaceId, missingId, missingDatasetId].map((id) => [id, {
        generation: fence.generation, version: "test-shell", datasetVersion: 1, preparedAt: Date.now(),
      }])) });
      await db.quarantine.add({ workspaceId, source: "outbox", raw: { body: "Unrecognized schema draft" } });
      const expired = await repo.enqueue(fence, documentIntent(workspaceId, "Original sealed draft"));
      const seal = await repo.seal(fence, expired.mutationId, binding);
      const missing = await repo.enqueue(fence, documentIntent(missingId, "Local-only text in missing workspace"));
      const coordinator = new OwnerSyncCoordinator(db, fence, { locks: null });
      const result = await coordinator.runIfAvailable(async ({ lease }) => {
        await repo.recordRecoveryDisposition(lease, expired.mutationId, "expired-unapplied");
        check(!(await repo.reviewRecovery(fence, expired.mutationId)).canReissue, "Reissue requires a new installed generation.");
        check(await rejected(repo.stageRebootstrap(lease, { ...snapshot, workspaces: [...snapshot.workspaces, initial] })),
          "Invalid snapshot must be rejected before staging.");
        const stale = await repo.stageRebootstrap(lease, { ...snapshot, highWater: "1" });
        check(await rejected(repo.installRebootstrap(lease, stale)), "A same-epoch snapshot cannot regress the cursor.");
        const beforeAuthorizedRead = await repo.stageRebootstrap(lease, snapshot);
        const advanced = {
          ...snapshot.workspaces[1],
          entities: snapshot.workspaces[1].entities.map((entity) => entity.entityType === "document"
            ? { ...entity, revision: "8", state: { ...entity.state, body: "Newer authorized read" } } : entity),
        };
        await repo.bootstrap(fence, advanced);
        check(await rejected(repo.installRebootstrap(lease, beforeAuthorizedRead)),
          "An authorized workspace read without a cursor must fence an older same-epoch staged revision.");
        check((await db.meta.get("owner")).cursor === "cursor.old" &&
          document(await repo.projection(fence, missingDatasetId)).state.body === "Newer authorized read",
          "A rejected stage must retain the canonical read and the old cursor.");
        snapshot.workspaces[1] = advanced;
        const staged = await repo.stageRebootstrap(lease, snapshot);
        const descendant = await repo.enqueue(fence, documentIntent(workspaceId, "Draft committed during staging"));
        const fault = () => { throw new DOMException("Synthetic cutover quota failure", "QuotaExceededError"); };
        db.projectedEntities.hook("creating", fault);
        try {
          check(await rejected(repo.installRebootstrap(lease, staged)), "The failed projection rebuild must abort the cutover.");
        } finally {
          db.projectedEntities.hook("creating").unsubscribe(fault);
        }
        check((await db.meta.get("owner")).cursor === "cursor.old" && await repo.projection(fence, missingId),
          "The old cursor and workspace must remain active after a cutover abort.");
        check(document(await repo.projection(fence, workspaceId)).state.body === "Draft committed during staging",
          "The old projection must still expose the durable edit after rollback.");
        return { descendant, next: await repo.installRebootstrap(lease, staged) };
      });
      coordinator.close();
      check(result.ran, "The recovery fixture needs the sync lease.");
      const { next, descendant } = result.result;
      check(await rejected(repo.projection(fence, workspaceId)), "The original fence must fail after the switch.");
      const metadata = await db.meta.get("owner");
      check(metadata.lastSequence === "5" && metadata.cursor === snapshot.nextCursor && metadata.generation === next.generation,
        "The recovery cursor and high-water mark must switch with the generation.");
      check((await db.workspaces.where("generation").equals(fence.generation).count()) === 0, "Clean up the obsolete shadow after cutover.");
      check(metadata.offlinePreparations[workspaceId]?.generation === next.generation &&
        !metadata.offlinePreparations[missingId] && !metadata.offlinePreparations[missingDatasetId],
      "Only prepared active workspaces with a matching cached dataset can remain prepared.");
      check((await repo.quarantined(next, workspaceId))[0]?.raw.body === "Unrecognized schema draft", "Cutover must preserve quarantine.");
      check(await repo.projection(next, missingId) === null && (await repo.pending(next, missingId))[0].status === "blocked" &&
        (await repo.conflictRecords(next, missingId))[0].local.state.body === missing.mutation.payload.body,
      "A missing canonical target must preserve a recoverable local copy without restoring the workspace.");
      check(document(await repo.projection(next, workspaceId)).state.body === "Draft committed during staging",
        "Cutover must rebuild using edits committed during staging.");
      const preserved = (await repo.pending(next)).find((entry) => entry.mutationId === expired.mutationId);
      check(preserved.seal.canonicalBytes === seal.canonicalBytes && preserved.seal.hash === seal.hash,
        "The held seal must preserve the original request and hash.");
      const review = await repo.reviewRecovery(next, expired.mutationId);
      check(review.canReissue && review.server.revision === "7", "An expired no-effect proof can be reviewed after same-epoch rebootstrap.");
      await repo.applyPull(next, snapshot.nextCursor, {
        epoch, changes: [change("6", "8", "Committed after high water")], replayGrant: "grant.current", nextCursor: "cursor.post", hasMore: false,
      });
      check(await rejected(repo.reissueRecovered(next, expired.mutationId, review)), "Reissue must reject a stale reviewed revision.");
      const replacement = await repo.reissueRecovered(next, expired.mutationId, await repo.reviewRecovery(next, expired.mutationId));
      const child = (await repo.pending(next)).find((entry) => entry.mutationId === descendant.mutationId);
      check(replacement.mutationId !== expired.mutationId && replacement.mutation.baseRevision === "8" &&
        child.dependsOn === replacement.mutationId && child.status === "unsealed",
      "Reissue must create a fresh ID at the reviewed revision and preserve its descendants.");
      const replacementSeal = await repo.seal(next, replacement.mutationId, { ...binding, replayGrant: "grant.current" });
      check(replacementSeal.wire.mutation.mutationId === replacement.mutationId, "The replacement seals independently.");
      await repo.applyAck(next, replacement.mutationId, {
        outcome: "applied", revision: "9", target: { entityType: "document", entityId: workspaceId },
        changes: [change("7", "9", "Original sealed draft")],
      });
      check((await repo.pending(next, workspaceId))[0].mutation.baseRevision === "9",
        "Descendants must receive the replacement's actual acknowledged revision.");

      const currentCoordinator = new OwnerSyncCoordinator(db, next, { locks: null });
      const restored = await currentCoordinator.runIfAvailable(async ({ lease }) => {
        const ambiguous = await repo.enqueue(next, {
          workspaceId, entityId: workspaceId, entityType: "context", payload: { hypothesis: "Potentially applied before restore" },
        });
        await repo.seal(next, ambiguous.mutationId, { ...binding, replayGrant: "grant.current" }, lease);
        await repo.recordRecoveryDisposition(lease, ambiguous.mutationId, "expired-unapplied");
        const resetEpoch = crypto.randomUUID();
        const staged = await repo.stageRebootstrap(lease, { ...snapshot, epoch: resetEpoch, highWater: "0", nextCursor: "cursor.reset" });
        return { ambiguous, resetEpoch, reset: await repo.installRebootstrap(lease, staged) };
      });
      currentCoordinator.close();
      const { ambiguous, resetEpoch, reset } = restored.result;
      const ambiguousReview = await repo.reviewRecovery(reset, ambiguous.mutationId);
      check(ambiguousReview.disposition === "epoch-mismatch" && !ambiguousReview.canReissue &&
        await rejected(repo.reissueRecovered(reset, ambiguous.mutationId, ambiguousReview)),
      "A proof from the prior epoch cannot authorize a replacement after a reset.");
      check((await repo.pending(reset)).find((entry) => entry.mutationId === descendant.mutationId).recovery.disposition === "epoch-mismatch",
        "A restored database cannot replay old unsealed intents even when it reuses revision numbers.");
      const { projection: _projection, ...tombstone } = change("1", "10", "Unused");
      await repo.applyPull(reset, "cursor.reset", {
        epoch: resetEpoch, changes: [{ ...tombstone, operation: "tombstone" }, change("2", "11", "Must not resurrect")],
        replayGrant: "grant.reset", nextCursor: "cursor.tombstone", hasMore: false,
      });
      check(!document(await repo.projection(reset, workspaceId)) &&
        await rejected(repo.enqueue(reset, documentIntent(workspaceId, "No resurrection"))),
      "A tombstone hides the projected target and prevents new local mutations or upsert resurrection.");
    } finally {
      db.close();
      access.close();
    }

    const legacyOwnerId = crypto.randomUUID();
    const legacy = new Dexie(`relaydesk-owner-${legacyOwnerId}`);
    legacy.version(3).stores({
      projectedEntities: "&[entityType+entityId],workspaceId", quarantine: "++id,workspaceId,source",
    });
    const legacyDocument = { ...document(initial), schemaVersion: 9, state: { body: "Unsupported v3 draft", format: "plain-text" } };
    const legacyContext = initial.entities.find(({ entityType }) => entityType === "context");
    await legacy.table("projectedEntities").bulkAdd([legacyDocument, legacyContext].map((entity) => ({
      workspaceId, entityType: entity.entityType, entityId: entity.entityId, entity, intentIds: [], generation: fence.generation,
    })));
    legacy.close();
    const upgraded = new OwnerDatabase(legacyOwnerId);
    try {
      const raw = (await upgraded.quarantine.where("workspaceId").equals(workspaceId).first())?.raw;
      check(raw?.entity.state.body === "Unsupported v3 draft" && !(await upgraded.projectedEntities.get(["document", workspaceId])) &&
        (await upgraded.projectedEntities.get(["context", workspaceId]))?.entity.state.objective === legacyContext.state.objective,
      "Migrating version 3 must quarantine the exact incompatible payload and preserve supported data.");
    } finally {
      upgraded.close();
    }
  });
  console.log("Verified native IndexedDB stage and rollback, late edits, cursor and fence cutover, quarantine, datasets, expired reissue and descendants, epoch reset, and no tombstone resurrection.");
}
