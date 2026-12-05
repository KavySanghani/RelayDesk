export async function verifyWorkflowQueue(page) {
  await page.evaluate(async () => {
    const { OwnerAccess, OwnerDatabase, OwnerRepository, fixture } = window.relayIndexedDbTest;
    const check = (condition, message) => {
      if (!condition) throw new Error(message);
    };
    const ownerId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const access = new OwnerAccess(`relaydesk-workflow-${crypto.randomUUID()}`);
    const fence = await access.verifyOwner({ ownerId, role: "owner", sessionInstance: crypto.randomUUID() });
    const db = new OwnerDatabase(ownerId);
    const repository = new OwnerRepository(db);
    const binding = { deviceId: await access.deviceId(), epoch: crypto.randomUUID(), replayGrant: "fixture.workflow" };
    const projection = fixture(workspaceId);
    const operational = projection.entities.find((row) => row.entityType === "operational");
    const selectedChart = projection.entities.find((row) => row.entityType === "chart");
    operational.state.selectedChartId = selectedChart.entityId;
    const workflowDataset = { version: 1, start: operational.state.filters.start, end: operational.state.filters.end };
    const originalContext = projection.entities.find((row) => row.entityType === "context");
    const originalWorkflow = projection.entities.find((row) => row.entityType === "workflow");
    const enqueue = (entityType, payload) => repository.enqueue(fence, {
      workspaceId, entityId: workspaceId, entityType, payload,
      ...(entityType === "workflow" ? { workflowDataset } : {}),
    });
    const seal = (entry) => repository.seal(fence, entry.mutationId, binding);
    const rejected = async (attempt, code) => {
      try {
        await attempt();
      } catch (error) {
        if (error.code === code) return;
        throw error;
      }
      throw new Error(`The operation should reject with ${code}.`);
    };
    let sequence = 0;
    const change = (entity) => ({
      operation: "upsert", sequence: String(++sequence), workspaceId, entityId: entity.entityId,
      entityType: entity.entityType, revision: entity.revision, changedAt: entity.updatedAt, projection: entity,
    });
    const ack = (entry, entity, sideEffects = []) => repository.applyAck(fence, entry.mutationId, {
      outcome: "applied", target: { entityType: entity.entityType, entityId: entity.entityId },
      revision: entity.revision, changes: [change(entity), ...sideEffects.map(change)],
    });

    try {
      await repository.bootstrap(fence, projection, { epoch: binding.epoch });
      await rejected(() => enqueue("workflow", { stage: "analyze" }), "invalid");
      const observation = await enqueue("context", { evidenceReviewed: true, observation: "Collected synthetic evidence" });
      const analyze = await enqueue("workflow", { stage: "analyze" });
      const priorNavigation = await enqueue("operational", { activePanel: "notes" });
      const compare = await enqueue("workflow", { stage: "compare" });
      const laterNavigation = await enqueue("operational", { activePanel: "calculator" });
      const later = await enqueue("context", { observation: "Later local commentary" });
      check(later.mutationId !== observation.mutationId, "A workflow witness must stop edits from coalescing into checked work.");
      check(laterNavigation.mutationId !== priorNavigation.mutationId, "Navigation after Compare must remain a separate edit.");
      check(analyze.mutation.expectedRefs === undefined, "Capture must not guess an acknowledgement revision.");
      await rejected(() => seal(analyze), "blocked");
      await rejected(() => seal(later), "blocked");

      await seal(priorNavigation);
      const beforeCompare = {
        ...operational, revision: String(BigInt(operational.revision) + 1n),
        state: { ...operational.state, activePanel: "notes" },
      };
      await ack(priorNavigation, beforeCompare);
      await rejected(() => seal(compare), "blocked");
      await rejected(() => seal(laterNavigation), "blocked");

      await seal(observation);
      const checked = {
        ...originalContext, revision: "8",
        state: { ...originalContext.state, ...observation.mutation.payload },
      };
      await ack(observation, checked);
      const analyzeSeal = await seal(analyze);
      check(analyzeSeal.wire.mutation.expectedRefs[0].revision === "8", "The first stage needs the exact context ACK.");
      const analyzeWorkflow = { ...originalWorkflow, revision: "8", state: { stage: "analyze", reviewRequired: false } };
      const analyzed = { ...checked, revision: "9", state: { ...checked.state, lastCompleted: "collect" } };
      await ack(analyze, analyzeWorkflow, [analyzed]);

      const compareSeal = await seal(compare);
      check(compareSeal.wire.mutation.expectedRefs[0].revision === "9", "The second stage needs the context row emitted by the prior stage.");
      check(compareSeal.wire.mutation.expectedRefs.find((ref) => ref.entityType === "operational")?.revision === beforeCompare.revision,
        "Compare must use the exact acknowledgement for the earlier navigation edit.");
      check(compareSeal.wire.mutation.baseRevision === "8", "The stage uses its same-entity predecessor revision.");
      await rejected(() => seal(laterNavigation), "blocked");
      const compareWorkflow = { ...originalWorkflow, revision: "9", state: { stage: "compare", reviewRequired: false } };
      const compared = { ...analyzed, revision: "10", state: { ...analyzed.state, lastCompleted: "analyze" } };
      await ack(compare, compareWorkflow, [compared]);
      const navigationSeal = await seal(laterNavigation);
      check(navigationSeal.wire.mutation.dependsOn === priorNavigation.mutationId
        && navigationSeal.wire.mutation.baseRevision === beforeCompare.revision,
        "Navigation after Compare should drain using its own predecessor receipt.");
      const laterSeal = await seal(later);
      check(laterSeal.wire.mutation.baseRevision === "10", "Both causal context receipts must rebase the later edit.");
      check(laterSeal.wire.mutation.dependsOn === undefined, "The sealed context base must not cite an older same-target receipt.");
      check((await seal(later)).canonicalBytes === laterSeal.canonicalBytes, "The reconstructed witness vector must freeze at seal.");
      check((await repository.conflictRecords(fence, workspaceId)).length === 0, "Causal stage writes must not create a self-conflict.");
    } finally {
      db.close();
    }
  });
  console.log("Verified native workflow capture guards, acknowledged witnesses, later navigation ordering, and immutable seals.");
}
