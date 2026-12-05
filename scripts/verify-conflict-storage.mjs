export async function verifyConflictResolution(browser, page, harness) {
  const fixtureData = await page.evaluate(async () => {
    const { OwnerAccess, OwnerDatabase, OwnerRepository, fixture } = window.relayIndexedDbTest;
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const rejected = (operation) => operation.then(() => false, () => true);
    const ownerId = crypto.randomUUID();
    const epoch = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const snapshot = fixture(workspaceId);
    const sessionInstance = crypto.randomUUID();
    const controlName = `conflict-${crypto.randomUUID()}`;
    const access = new OwnerAccess(controlName);
    const fence = await access.verifyOwner({ ownerId, role: "owner", sessionInstance });
    let db = new OwnerDatabase(ownerId);
    let repo = new OwnerRepository(db);
    const cursor = "cursor.initial";
    const replayGrant = "grant.initial";
    const binding = { deviceId: await access.deviceId(), epoch, replayGrant };
    const scenario = snapshot.entities.find(({ entityType }) => entityType === "scenario");
    const scenarioIntent = (payload) => ({ workspaceId, entityId: scenario.entityId, entityType: "scenario", payload });
    const upsert = (sequence, revision, assumptions) => ({
      operation: "upsert", sequence, workspaceId, entityId: scenario.entityId, entityType: scenario.entityType,
      revision, changedAt: scenario.updatedAt, projection: { ...scenario, revision, state: { ...scenario.state, assumptions } },
    });
    const raw = { ...scenario.state.raw, requests: "-" };
    const activeScenario = async () => (await repo.projection(fence, workspaceId)).entities
      .find(({ entityType }) => entityType === "scenario");

    try {
      await repo.bootstrap(fence, snapshot, { epoch, cursor, replayGrant, highWater: "0" });
      const first = await repo.enqueue(fence, scenarioIntent({ assumptions: "Original local draft" }));
      await repo.seal(fence, first.mutationId, binding);
      const descendant = await repo.enqueue(fence, scenarioIntent({ raw }));
      const unrelated = await repo.enqueue(fence, {
        workspaceId, entityId: workspaceId, entityType: "document", payload: { body: "Unrelated newer notes" },
      });
      const conflictId = crypto.randomUUID();
      const request = {
        resolutionId: crypto.randomUUID(), reviewedRevision: "8", reviewedWorkspaceRevision: "1", decision: "manualMerge",
        replacement: { entityType: "scenario", payload: { assumptions: "Reviewed manual edit" } },
      };
      await repo.rememberConflictResolution(fence, conflictId, request);
      db.close();
      db = new OwnerDatabase(ownerId);
      repo = new OwnerRepository(db);
      const retry = await repo.rememberConflictResolution(fence, conflictId, { ...request, resolutionId: crypto.randomUUID() });
      check(JSON.stringify(retry) === JSON.stringify(await repo.readConflictResolution(fence, conflictId)) &&
        retry.resolutionId === request.resolutionId && retry.replacement.payload.assumptions === "Reviewed manual edit",
      "A reopened database must reuse the same reviewed resolution ID and body.");
      await repo.markConflictResolutionStale(fence, conflictId, crypto.randomUUID());
      check((await repo.readConflictResolution(fence, conflictId)).resolutionId === request.resolutionId,
        "An unrelated stale response cannot invalidate the current pending request.");
      await repo.markConflictResolutionStale(fence, conflictId, request.resolutionId);
      check(await repo.readConflictResolution(fence, conflictId) === undefined &&
        (await db.conflictResolutions.get(conflictId)).request.resolutionId === request.resolutionId &&
        await rejected(repo.rememberConflictResolution(fence, conflictId, { ...request, resolutionId: crypto.randomUUID() })),
      "Known stale requests remain durable until a newly reviewed revision and ID replace them.");
      const rejectedChoice = { ...request, resolutionId: crypto.randomUUID(), reviewedRevision: "9" };
      await repo.rememberConflictResolution(fence, conflictId, rejectedChoice);
      await repo.markConflictResolutionStale(fence, conflictId, rejectedChoice.resolutionId, "rejected");
      check(await repo.readConflictResolution(fence, conflictId) === undefined &&
        (await db.conflictResolutions.get(conflictId)).request.resolutionId === rejectedChoice.resolutionId,
      "An authoritative no-effect rejection preserves the request and allows a new explicit choice.");
      const confirmed = { ...rejectedChoice, resolutionId: crypto.randomUUID() };
      await repo.rememberConflictResolution(fence, conflictId, confirmed);
      check(await rejected(repo.readConflictResolution({ ...fence, token: crypto.randomUUID() }, conflictId)),
        "Reading a pending command must check the owner fence.");

      const resolved = upsert("3", "10", "Reviewed manual edit");
      const marker = {
        operation: "conflictResolved", sequence: "4", workspaceId, conflictId, entityId: conflictId,
        sourceMutationId: first.mutationId, changedAt: scenario.updatedAt, revision: resolved.revision,
      };
      const changes = [upsert("1", "8", "Remote edit"), upsert("2", "9", "Newer remote edit"), resolved, marker];
      const pageInput = { epoch, replayGrant, nextCursor: "cursor.resolved", hasMore: false, changes };
      const fault = () => { throw new DOMException("Synthetic resolution receipt failure", "QuotaExceededError"); };
      db.receipts.hook("creating", fault);
      try {
        check(await rejected(repo.applyPull(fence, cursor, pageInput)), "Failed receipt persistence must abort the pull.");
      } finally {
        db.receipts.hook("creating").unsubscribe(fault);
      }
      check((await db.meta.get("owner")).cursor === cursor && (await db.outbox.get(first.mutationId)).status === "sealed" &&
        (await repo.readConflictResolution(fence, conflictId)).resolutionId === confirmed.resolutionId,
      "A failed reconciliation must retain the cursor, sealed source and exact resolution request.");
      await repo.applyPull(fence, cursor, pageInput);
      await repo.applyAck(fence, first.mutationId, { outcome: "conflict", conflictId });
      const queue = await repo.pending(fence, workspaceId);
      check(queue.length === 2 && queue[0].mutationId === descendant.mutationId && queue[0].status === "blocked" &&
        queue[0].heldAfterConflictId === conflictId && queue[0].mutation.payload.raw.requests === "-" && queue[1].mutationId === unrelated.mutationId &&
        queue[1].status === "unsealed" && await rejected(repo.seal(fence, descendant.mutationId, binding)),
      "The pull must hold the exact partial descendant for review and leave unrelated drafts alone.");
      const [copy] = await repo.conflictRecords(fence, workspaceId);
      check(copy.mutationId === descendant.mutationId && copy.heldAfterConflictId === conflictId && copy.local.state.assumptions === "Original local draft" &&
        copy.local.state.raw.requests === "-" && copy.server.state.assumptions === "Reviewed manual edit" &&
        (await activeScenario()).state.raw.requests === "-" && await repo.readConflictResolution(fence, conflictId) === undefined,
      "The surviving review must include both the local draft and the committed server state.");
      const earlierReview = await repo.reviewHeldEdit(fence, descendant.mutationId);
      check(earlierReview.local.state.raw.requests === "-" && earlierReview.server.revision === "10",
        "A held draft review must show the exact partial local edit and current server revision.");
      await repo.applyPull(fence, pageInput.nextCursor, { ...pageInput, changes: [upsert("5", "11", "After resolution")] });
      const ack = { conflictId, resolutionId: confirmed.resolutionId, changes: [resolved, marker] };
      await repo.applyConflictResolution(fence, ack);
      await repo.applyConflictResolution(fence, ack);
      check((await db.serverEntities.get([fence.generation, "scenario", scenario.entityId])).revision === "11" &&
        (await repo.pending(fence, workspaceId)).length === 2,
      "Repeated immediate acknowledgements cannot regress a newer shadow or remove held drafts.");

      const later = await repo.enqueue(fence, scenarioIntent({ assumptions: "A separate later local edit" }));
      check(await rejected(repo.discardHeldEdit(fence, earlierReview)), "Reject discard after the reviewed server value advances.");
      const latestReview = await repo.reviewHeldEdit(fence, descendant.mutationId);
      check(await rejected(repo.discardHeldEdit({ ...fence, token: crypto.randomUUID() }, latestReview)),
        "Reject discard from a replaced owner fence.");
      await repo.discardHeldEdit(fence, latestReview);
      const remaining = await repo.pending(fence, workspaceId);
      check(remaining.length === 2 && remaining[0].mutationId === unrelated.mutationId && remaining[1].mutationId === later.mutationId &&
        remaining[1].status === "blocked", "Discard only the reviewed candidate and preserve unrelated and later intents.");
      const laterReview = await repo.reviewHeldEdit(fence, later.mutationId);
      check(laterReview.local.state.raw.requests === "-" && laterReview.local.state.assumptions === "A separate later local edit",
        "Preserve the local baseline of the later partial candidate.");
      await repo.discardHeldEdit(fence, laterReview);
      check((await repo.pending(fence, workspaceId)).length === 1 && (await activeScenario()).revision === "11" &&
        (await repo.syncSummary(fence)).needsAttentionCount === 0,
      "Only explicit discard of the remaining candidate restores the clean canonical projection.");
      return { ownerId, sessionInstance, workspaceId, scenarioId: scenario.entityId, snapshot, epoch, cursor, replayGrant, pageInput };
    } finally {
      await db.delete();
      await window.relayIndexedDbTest.Dexie.delete(controlName);
    }
  });

  const second = await browser.newContext();
  try {
    const other = await second.newPage();
    await other.goto(harness);
    await other.getByText("IndexedDB test harness ready").waitFor({ timeout: 10_000 });
    await other.evaluate(async ({ ownerId, sessionInstance, workspaceId, scenarioId, snapshot, epoch, cursor, replayGrant, pageInput }) => {
      const { OwnerAccess, OwnerDatabase, OwnerRepository } = window.relayIndexedDbTest;
      const access = new OwnerAccess(`conflict-peer-${crypto.randomUUID()}`);
      const fence = await access.verifyOwner({ ownerId, role: "owner", sessionInstance });
      const db = new OwnerDatabase(ownerId);
      try {
        const repo = new OwnerRepository(db);
        await repo.bootstrap(fence, snapshot, { epoch, cursor, replayGrant, highWater: "0" });
        await repo.applyPull(fence, cursor, pageInput);
        const projected = (await repo.projection(fence, workspaceId)).entities.find(({ entityId, entityType }) =>
          entityId === scenarioId && entityType === "scenario");
        if (projected.revision !== "10" || projected.state.assumptions !== "Reviewed manual edit" ||
          (await repo.syncSummary(fence)).needsAttentionCount !== 0) throw new Error("The clean peer must converge on the committed revision.");
      } finally {
        await db.delete();
      }
    }, fixtureData);
  } finally {
    await second.close();
  }
  console.log("Chromium IndexedDB conflict resolution verified with durable retry, rollback, held descendants and peer convergence");
}
