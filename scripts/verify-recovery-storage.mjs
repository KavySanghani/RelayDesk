import assert from "node:assert/strict";

export async function verifyRecoveryStorage(page) {
  const observed = await page.evaluate(async () => {
    const { OwnerAccess, OwnerDatabase, OwnerRepository, fixture } = window.relayIndexedDbTest;
    const ownerId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const access = new OwnerAccess(`relaydesk-recovery-${crypto.randomUUID()}`);
    const fence = await access.verifyOwner({ ownerId, role: "owner", sessionInstance: crypto.randomUUID() });
    const deviceId = await access.deviceId();
    const otherDevice = crypto.randomUUID();
    const epoch = crypto.randomUUID();
    const db = new OwnerDatabase(ownerId);
    const repository = new OwnerRepository(db);
    const canonical = fixture(workspaceId);
    await repository.bootstrap(fence, canonical, { epoch, highWater: "12", cursor: "signed.cursor" });
    const before = await repository.captureRecovery(fence, workspaceId, deviceId);
    const raw = { requests: "unfinished.", currentRateBps: "0", rollbackRateBps: "0", targetedMitigationRateBps: "0" };
    const [during, pending] = await Promise.all([
      repository.captureRecovery(fence, workspaceId, deviceId),
      repository.enqueue(fence, { workspaceId, entityId: workspaceId, entityType: "scenario", payload: { raw } }),
    ]);
    const newer = { ...canonical, entities: canonical.entities.map((entity) => ({ ...entity, revision: "8" })) };
    await repository.bootstrap(fence, newer, { epoch, highWater: "95" });
    const after = await repository.captureRecovery(fence, workspaceId, deviceId);
    const metadata = await db.meta.get("owner");
    const report = {
      fields: [
        { key: "calculator.raw.requests", status: "exact", source: after.fieldSources["calculator.raw.requests"] },
        { key: "editor.body", status: "blocked", reason: "Private draft", source: { source: "server", revision: "8" } },
      ],
      recoverable: [{ adapter: "editor", raw: "Private draft" }],
    };
    await repository.saveRecoveryReport(fence, workspaceId, deviceId, report);
    await repository.saveRecoveryReport(fence, workspaceId, otherDevice, { fields: [], recoverable: [] });
    await repository.saveRecoveryReport(fence, workspaceId, deviceId, {
      ...report, fields: [...report.fields, { key: "editor.selection", status: "pending" }],
    });
    const rows = await db.workspaceRecoveryReports.count();
    db.close();
    const reopened = new OwnerDatabase(ownerId);
    const secondRepository = new OwnerRepository(reopened);
    const stored = await secondRepository.readRecoveryReport(fence, workspaceId, deviceId);
    const other = await secondRepository.readRecoveryReport(fence, workspaceId, otherDevice);
    const output = (full, { highWater, ms, omit = [], absent = [] }) => {
      const canonical = { ...full, entities: full.entities.filter((row) =>
        !omit.includes(row.entityType) && !absent.includes(row.entityId)) };
      const rowFor = (type) => full.entities.find(({ entityType }) => entityType === type);
      const activity = rowFor("scenario");
      return { role: "owner", epoch, readAt: new Date(ms).toISOString(), canonical, manifest: {
        schemaVersion: 1, source: "server", workspaceId: full.workspace.id, highWater,
        dataset: { id: "checkout-demo", version: full.workspace.datasetVersion },
        refs: Object.fromEntries(["context", "document", "workflow", "scenario", "decision", "operational"]
          .map((type) => [type, rowFor(type).revision])),
        chartRefs: full.entities.filter(({ entityType, entityId }) => entityType === "chart" && !absent.includes(entityId))
          .map(({ entityId, revision }) => ({ id: entityId, revision })),
        route: rowFor("operational").state.route, stage: rowFor("workflow").state.stage,
        selectedChartId: rowFor("operational").state.selectedChartId, formulaVersion: omit.includes("scenario") ? null : 1,
        lastMeaningfulAction: "scenario_updated", nextAction: "Continue the investigation", receiptId: null,
        lastMeaningfulActionSource: {
          entityType: "scenario", entityId: activity.entityId, revision: activity.revision, occurredAt: activity.updatedAt,
        },
      } };
    };
    const chartId = newer.entities.find(({ entityType }) => entityType === "chart").entityId;
    const partial = output(newer, { highWater: "95", ms: 2000, omit: ["scenario"], absent: [chartId] });
    await secondRepository.bootstrapResume(fence, partial);
    const maskDb = new OwnerDatabase(ownerId);
    const maskRepository = new OwnerRepository(maskDb);
    const masked = await maskRepository.captureRecovery(fence, workspaceId, deviceId);
    const maskedProjection = await maskRepository.projection(fence, workspaceId);
    const maskedReport = await maskRepository.readRecoveryReport(fence, workspaceId, deviceId);
    const oldReadback = await maskRepository.saveRecoveryReport(fence, workspaceId, deviceId, report, after.visibilityKey)
      .then(() => null, (error) => error.code);
    const maskedEdit = await maskRepository.enqueue(fence, { workspaceId, entityId: workspaceId, entityType: "scenario", payload: { raw } })
      .then(() => null, (error) => error.code);
    await secondRepository.bootstrapResume(fence, output(newer, { highWater: "95", ms: 3000 }));
    await secondRepository.bootstrapResume(fence, partial);
    const unmasked = await maskRepository.captureRecovery(fence, workspaceId, deviceId);

    const streamWorkspaceId = crypto.randomUUID();
    const streamFixture = fixture(streamWorkspaceId);
    const streamChart = streamFixture.entities.find(({ entityType }) => entityType === "chart");
    await maskRepository.bootstrap(fence, streamFixture, { epoch });
    await maskRepository.bootstrapResume(fence, output(streamFixture, { highWater: "12", ms: 2000, absent: [streamChart.entityId] }));
    await maskRepository.applyPull(fence, "signed.cursor", { epoch, nextCursor: "signed.next", replayGrant: "signed.grant",
      hasMore: false, changes: [{ operation: "upsert", entityType: "chart", entityId: streamChart.entityId,
        workspaceId: streamWorkspaceId, revision: streamChart.revision, sequence: "13", changedAt: streamChart.updatedAt,
        projection: streamChart,
      }],
    });
    // The latest GET to finish is still older than the verified pull for this chart.
    await maskRepository.bootstrapResume(fence, output(streamFixture, { highWater: "12", ms: 3000, absent: [streamChart.entityId] }));
    const streamProjection = await maskRepository.projection(fence, streamWorkspaceId);
    maskDb.close();
    await access.lockActiveOwner();
    const [fencedRead, fencedReport] = await Promise.all([
      secondRepository.captureRecovery(fence, workspaceId, deviceId).then(() => null, (error) => error.code),
      secondRepository.readRecoveryReport(fence, workspaceId, deviceId).then(() => null, (error) => error.code),
    ]);
    reopened.close();
    access.close();
    const requests = (snapshot) => snapshot.projection.entities.find(({ entityType }) => entityType === "scenario").state.raw.requests;
    return {
      before: { manifest: before.manifest, requests: requests(before) },
      during: { pending: during.manifest.pendingIntentIds, requests: requests(during) },
      after: { manifest: after.manifest, requests: requests(after), sources: after.fieldSources, attention: after.needsAttentionCount },
      metadata: { cursor: metadata.cursor, sequence: metadata.lastSequence, generation: metadata.generation, epoch },
      mask: {
        entityTypes: maskedProjection.entities.map(({ entityType }) => entityType),
        hasScenarioSource: !!masked.fieldSources["calculator.raw.requests"],
        scenarioRef: masked.manifest.refs.scenario,
        pending: masked.manifest.pendingIntentIds,
        maskedReport, maskedEdit, oldReadback,
        maskedActivity: masked.acknowledgedActivity,
        unmaskedActivity: unmasked.acknowledgedActivity?.kind,
        unmaskedRequests: requests(unmasked),
        streamChartVisible: streamProjection.entities.some(({ entityId }) => entityId === streamChart.entityId),
      },
      mutationId: pending.mutationId, rows, stored, other, fencedRead, fencedReport,
    };
  });
  assert.deepEqual(observed.before.manifest.pendingIntentIds, []);
  assert.equal(observed.before.requests, "0");
  assert.equal(observed.during.requests, observed.during.pending.length === 0 ? "0" : "unfinished.");
  assert.deepEqual(observed.after.manifest.pendingIntentIds, [observed.mutationId]);
  assert.equal(observed.after.manifest.refs.scenario, "8");
  assert.equal(observed.after.manifest.localGeneration, observed.metadata.generation);
  assert.equal(observed.after.manifest.highWater, "12");
  assert.equal(observed.metadata.sequence, "12");
  assert.equal(observed.metadata.cursor, "signed.cursor");
  assert.equal(observed.after.requests, "unfinished.");
  assert.equal(observed.after.attention, 1);
  assert.deepEqual(observed.after.sources["calculator.raw.requests"], {
    source: "local", revision: null, mutationId: observed.mutationId,
  });
  assert.deepEqual(observed.after.sources["calculator.raw.currentRateBps"], { source: "server", revision: "7" });
  assert.deepEqual(observed.after.sources["editor.body"], { source: "server", revision: "8" });
  assert.equal(observed.rows, 2);
  assert.equal(observed.stored.generation, observed.metadata.generation);
  assert.equal(observed.stored.epoch, observed.metadata.epoch);
  assert.equal(observed.stored.counts.eligible, 2);
  assert.equal(observed.stored.counts.blocked, 1);
  assert.equal(observed.stored.counts.exactRatio, 0.5);
  assert.equal(observed.other.counts.exactRatio, null);
  assert.equal(JSON.stringify(observed.stored).includes("Private draft"), false);
  assert.equal(observed.stored.fields.find(({ status }) => status === "blocked").source, undefined);
  assert.equal(observed.fencedRead, "fenced");
  assert.equal(observed.fencedReport, "fenced");
  assert.equal(observed.mask.entityTypes.includes("scenario"), false);
  assert.equal(observed.mask.entityTypes.filter((type) => type === "chart").length, 2);
  assert.equal(observed.mask.hasScenarioSource, false);
  assert.equal(observed.mask.scenarioRef, null);
  assert.deepEqual(observed.mask.pending, [observed.mutationId]);
  assert.equal(observed.mask.maskedReport, null);
  assert.equal(observed.mask.maskedActivity, null);
  assert.equal(observed.mask.maskedEdit, "missing");
  assert.equal(observed.mask.oldReadback, "stale");
  assert.equal(observed.mask.unmaskedActivity, "scenario_updated");
  assert.equal(observed.mask.unmaskedRequests, "unfinished.");
  assert.equal(observed.mask.streamChartVisible, true);
  console.log("Verified the native IndexedDB manifest, pending projection field sources, cursor isolation, and one sanitized recovery report per workspace/device.");
}
