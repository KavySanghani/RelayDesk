import assert from "node:assert/strict";

export async function verifyStorage(context, page, harness) {
  const ids = await page.evaluate(async () => {
    const { OwnerAccess, OwnerDatabase, OwnerRepository, fixture } = window.relayIndexedDbTest;
    const check = (condition, message) => {
      if (!condition) throw new Error(message);
    };
    const ownerId = crypto.randomUUID();
    const sessionInstance = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const controlName = `relaydesk-verify-${crypto.randomUUID()}`;
    const access = new OwnerAccess(controlName);
    const fence = await access.verifyOwner({ ownerId, role: "owner", sessionInstance });
    check(fence?.ownerId === ownerId, "The verified owner must receive a fenced storage handle.");
    const db = new OwnerDatabase(ownerId);
    const repo = new OwnerRepository(db);
    const binding = { deviceId: await access.deviceId(), epoch: crypto.randomUUID(), replayGrant: "grant.fixture" };
    const snapshot = fixture(workspaceId);
    await repo.bootstrap(fence, snapshot, { epoch: binding.epoch, highWater: "0", cursor: "cursor.initial" });
    const doc = (body) => ({ workspaceId, entityId: workspaceId, entityType: "document", payload: { body } });
    const quota = () => { throw new DOMException("Synthetic quota exhaustion", "QuotaExceededError"); };
    db.outbox.hook("creating", quota);
    let refused = false;
    try {
      await repo.enqueue(fence, doc("Failed buffer"));
    } catch {
      refused = true;
    } finally {
      db.outbox.hook("creating").unsubscribe(quota);
    }
    check(refused, "Quota failure must reject the durable write.");
    check(await repo.pendingCount(fence) === 0, "A rolled-back write must leave the queue empty.");
    check((await repo.projection(fence, workspaceId)).entities.find((v) => v.entityType === "document").state.body === "Original",
      "Projection must roll back with the outbox.");

    const first = await repo.enqueue(fence, doc("First draft"));
    const coalesced = await repo.enqueue(fence, doc("Coalesced draft"));
    check(first.localSeq === 1 && (await db.meta.get("owner")).nextSeq === 3,
      "An aborted edit cannot consume the local sequence. Successful coalescing is still a durable edit.");
    check(first.mutationId === coalesced.mutationId && first.localSeq === coalesced.localSeq,
      "Only an unsealed tail can coalesce under its stable identity.");
    const seal = await repo.seal(fence, first.mutationId, binding);
    const descendant = await repo.enqueue(fence, doc("Later local draft"));
    check(first.mutationId !== descendant.mutationId && descendant.dependsOn === first.mutationId,
      "An edit following the seal must create a dependent intent.");
    const oldSeal = await repo.seal(fence, first.mutationId, binding);
    check(oldSeal.canonicalBytes === seal.canonicalBytes && oldSeal.hash === seal.hash,
      "The earlier sealed request must keep the exact bytes and hash.");

    const original = snapshot.entities.find((v) => v.entityType === "document");
    const atRevision = (sequence, revision, body) => ({
      operation: "upsert", sequence, workspaceId, entityId: workspaceId, entityType: "document",
      revision, changedAt: original.updatedAt,
      projection: { ...original, revision, state: { ...original.state, body } },
    });
    const acknowledged = atRevision("1", "8", "Canonical acknowledged draft");
    const outcome = { outcome: "applied", revision: "8", target: { entityType: "document", entityId: workspaceId }, changes: [acknowledged] };
    db.receipts.hook("creating", quota);
    refused = false;
    try {
      await repo.applyAck(fence, first.mutationId, outcome);
    } catch {
      refused = true;
    } finally {
      db.receipts.hook("creating").unsubscribe(quota);
    }
    check(refused && (await repo.pending(fence)).some((entry) => entry.mutationId === first.mutationId && entry.status === "sealed"),
      "A failed receipt write must leave the sealed request retryable.");
    await repo.applyAck(fence, first.mutationId, outcome);
    const surviving = (await repo.pending(fence)).find((entry) => entry.mutationId === descendant.mutationId);
    check(surviving.mutation.baseRevision === "8", "The descendant must use the actual predecessor revision.");
    await repo.applyPull(fence, "cursor.initial", {
      epoch: binding.epoch, nextCursor: "cursor.updated", replayGrant: "grant.updated", hasMore: false,
      changes: [acknowledged, atRevision("2", "9", "Newer remote draft")],
    });
    check((await repo.projection(fence, workspaceId)).entities.find((v) => v.entityType === "document").state.body === "Later local draft",
      "A newer pull must not erase the pending projection.");

    const chart = snapshot.entities.find((value) => value.entityType === "chart");
    const chartIntent = (payload) => ({ workspaceId, entityId: chart.entityId, entityType: "chart", payload });
    const noOp = await repo.enqueue(fence, chartIntent({ color: "blue" }));
    await repo.seal(fence, noOp.mutationId, { ...binding, replayGrant: "grant.updated" });
    const child = await repo.enqueue(fence, chartIntent({ title: "Pending title" }));
    await repo.applyAck(fence, noOp.mutationId, {
      outcome: "applied", revision: "8", target: { entityType: "chart", entityId: chart.entityId }, changes: [],
      acknowledgedEntity: {
        ...chart, revision: "8", titleChangedRevision: "8", state: { ...chart.state, title: "Previously changed" },
      },
    });
    const waiting = (await repo.pending(fence)).find((entry) => entry.mutationId === child.mutationId);
    check(waiting.mutation.baseRevision === "8" && waiting.baseEntity.state.title === "Previously changed",
      "A no-op receipt at a newer revision must retain the actual canonical predecessor.");

    const raw = { requests: "-", currentRateBps: "", rollbackRateBps: "01e", targetedMitigationRateBps: "0" };
    await repo.enqueue(fence, { workspaceId, entityId: workspaceId, entityType: "scenario", payload: { raw } });
    await access.setOfflineOptIn(fence, true);
    return { ownerId, workspaceId, controlName, raw, fence };
  });

  await page.reload();
  await page.getByText("IndexedDB test harness ready").waitFor({ timeout: 10_000 });
  await context.setOffline(true);
  const local = await page.evaluate(async (state) => {
    const { OwnerAccess, OwnerDatabase, OwnerRepository } = window.relayIndexedDbTest;
    const access = new OwnerAccess(state.controlName);
    const fence = await access.openOfflineOwner();
    if (!fence || fence.ownerId !== state.ownerId) throw new Error("Opted-in owner must open locally after reload.");
    const repo = new OwnerRepository(new OwnerDatabase(state.ownerId));
    const projection = await repo.projection(fence, state.workspaceId);
    return projection.entities.find((value) => value.entityType === "scenario").state.raw;
  }, ids);
  assert.deepEqual(local, ids.raw);
  await context.setOffline(false);

  const nextTab = await context.newPage();
  await nextTab.goto(harness);
  await nextTab.getByText("IndexedDB test harness ready").waitFor({ timeout: 10_000 });
  const enqueueAcrossTabs = (tab, entityType, payload) => tab.evaluate(async ({ state, entityType, payload }) => {
    const { OwnerDatabase, OwnerRepository } = window.relayIndexedDbTest;
    const repo = new OwnerRepository(new OwnerDatabase(state.ownerId));
    const added = await repo.enqueue(state.fence, {
      workspaceId: state.workspaceId, entityId: state.workspaceId, entityType, payload,
    });
    return added.localSeq;
  }, { state: ids, entityType, payload });
  const localSequences = await Promise.all([
    enqueueAcrossTabs(page, "decision", { recommendation: "Unfinished recommendation" }),
    enqueueAcrossTabs(nextTab, "operational", { activePanel: "calculator" }),
  ]);
  assert.equal(Math.abs(localSequences[0] - localSequences[1]), 1);
  await nextTab.evaluate(async (state) => {
    const { OwnerAccess, OwnerDatabase, OwnerRepository, fixture } = window.relayIndexedDbTest;
    const access = new OwnerAccess(state.controlName);
    const other = crypto.randomUUID();
    const sessionInstance = crypto.randomUUID();
    const newFence = await access.verifyOwner({ ownerId: other, role: "owner", sessionInstance });
    const repo = new OwnerRepository(new OwnerDatabase(other));
    if (await repo.projection(newFence, state.workspaceId) !== null) {
      throw new Error("Second account read data owned by the first.");
    }
    const newWorkspace = crypto.randomUUID();
    await repo.bootstrap(newFence, fixture(newWorkspace));
    await repo.enqueue(newFence, {
      workspaceId: newWorkspace, entityId: newWorkspace, entityType: "document", payload: { body: "Pending logout draft" },
    });
    const preview = await access.beginLogout(newFence, "check");
    const sync = await access.beginLogout(newFence, "sync-first");
    if (preview.status !== "needs-choice" || sync.status !== "sync-first" || sync.pendingCount !== 1) {
      throw new Error("Logout must expose pending work and keep it during sync-first.");
    }
    await access.setOfflineOptIn(newFence, true);
    const offlineFence = await access.openOfflineOwner();
    await access.setOfflineOptIn(newFence, false);
    await repo.projection(offlineFence, newWorkspace).then(
      () => { throw new Error("Opt-out left an old offline fence active."); },
      () => undefined,
    );
    const refreshed = await access.verifyOwner({ ownerId: other, role: "owner", sessionInstance });
    await access.setOfflineOptIn(refreshed, true);
    if (await access.openOfflineOwner(Date.now() + 24 * 60 * 60 * 1000 + 1) !== null) {
      throw new Error("Expired trust must block local access.");
    }
    const verified = await access.verifyOwner({ ownerId: other, role: "owner", sessionInstance });
    const discard = await access.beginLogout(verified, "discard");
    if (discard.status !== "locked" || !discard.purged || await access.openOfflineOwner() !== null ||
      !(await access.pendingRevocations()).some((entry) =>
        entry.ownerId === other && entry.sessionInstance === sessionInstance && entry.needsServerRevoke)) {
      throw new Error("Explicit discard must lock and purge locally while preserving the pending server revoke.");
    }
  }, ids);
  const stale = await page.evaluate(async (state) => {
    const { OwnerAccess, OwnerDatabase, OwnerRepository } = window.relayIndexedDbTest;
    const db = new OwnerDatabase(state.ownerId);
    const repo = new OwnerRepository(db);
    await repo.enqueue(state.fence, {
      workspaceId: state.workspaceId, entityId: state.workspaceId, entityType: "document", payload: { body: "Stale tab" },
    }).then(() => { throw new Error("A fenced tab committed old owner bytes."); }, () => undefined);
    const access = new OwnerAccess(state.controlName);
    const reviewerId = crypto.randomUUID();
    const reviewer = await access.verifyOwner({ ownerId: reviewerId, role: "reviewer", sessionInstance: crypto.randomUUID() });
    return reviewer === null && !(await indexedDB.databases()).some(({ name }) => name?.includes(reviewerId));
  }, ids);
  assert.equal(stale, true);

  const recovered = await page.evaluate(async () => {
    const { Dexie, OwnerDatabase, fixture } = window.relayIndexedDbTest;
    const ownerId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const legacy = new Dexie(`relaydesk-owner-${ownerId}`);
    legacy.version(1).stores({ projectedEntities: "&[entityType+entityId],workspaceId" });
    const legacyDraft = { body: "Original incompatible draft", format: "plain-text" };
    const original = fixture(workspaceId).entities.find(({ entityType }) => entityType === "document");
    await legacy.table("projectedEntities").put({
      workspaceId, entityType: "document", entityId: workspaceId, intentIds: [],
      entity: { ...original, schemaVersion: 9, state: legacyDraft },
    });
    legacy.close();
    const database = new OwnerDatabase(ownerId);
    const quarantined = await database.quarantine.where("workspaceId").equals(workspaceId).first();
    const removed = await database.projectedEntities.get(["document", workspaceId]);
    database.close();
    return { body: quarantined?.raw?.entity?.state?.body, removed: removed === undefined };
  });
  assert.deepEqual(recovered, { body: "Original incompatible draft", removed: true });
  console.log("Verified native IndexedDB capture and failed writes, seal and ACK, dirty pull, reload, concurrent tabs, account isolation, logout, trust expiry, reviewer exclusion and schema quarantine.");
}
