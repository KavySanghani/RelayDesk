import assert from "node:assert/strict";

export async function verifyAdapters(page) {
  const result = await page.evaluate(async () => {
    const {
      adapterRegistry, ContinuityController, OwnerDatabase, OwnerRepository, OwnerAccess, fixture,
    } = window.relayIndexedDbTest;
    const ownerId = crypto.randomUUID();
    const sessionInstance = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const access = new OwnerAccess(`relaydesk-adapter-${crypto.randomUUID()}`);
    const fence = await access.verifyOwner({ ownerId, role: "owner", sessionInstance });
    const db = new OwnerDatabase(ownerId);
    const repo = new OwnerRepository(db);
    const seeded = fixture(workspaceId);
    const operational = seeded.entities.find((row) => row.entityType === "operational");
    operational.state.documentSelection = { start: 3, end: 500, direction: "forward" };
    await repo.bootstrap(fence, seeded);
    const element = document.createElement("textarea");
    document.body.append(element);
    const controller = new ContinuityController(repo, fence, workspaceId);
    const read = () => ({
      body: element.value,
      selection: {
        start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection,
      },
    });
    const oldPort = controller.register("editor", { read: () => ({ body: "Old port" }) });
    controller.register("editor", {
      apply(value) {
        element.value = value.body;
        if (controller.capture("editor", { body: "Accidental restore event" })) {
          throw new Error("Restore-triggered event must not write a duplicate intent.");
        }
      },
      applyAfterRender(value) {
        if (value.selection) element.setSelectionRange(value.selection.start, value.selection.end, value.selection.direction);
      },
      read,
    });
    oldPort();
    let receiptDisplays = 0;
    controller.register("actionReceipt", {
      apply() { receiptDisplays += 1; },
      read: () => ({ receiptId: null, status: "outcome_unknown" }),
    });
    const restored = await controller.restore({
      datasetAvailable: false, receipt: { receiptId: null, status: "outcome_unknown" },
    });
    const nativeRestored = read();
    const noRestoreWrites = await repo.pendingCount(fence);
    const raw = "Unfinished text 🛰";
    controller.capture("editor", { body: raw });
    const volatile = controller.writes.status("editor");
    const failedWrite = () => { throw new DOMException("Synthetic quota failure", "QuotaExceededError"); };
    db.outbox.hook("creating", failedWrite);
    const refused = await controller.writes.flush();
    db.outbox.hook("creating").unsubscribe(failedWrite);
    const recoverableDraft = controller.writes.copyable("editor");
    const completed = await controller.writes.flush();
    controller.capture("editor", { body: "Unfinished text 🛰 plus selection" });
    controller.capture("editor", { selection: { start: 1, end: 3, direction: "forward" } });
    await controller.writes.flush();
    const persisted = (await repo.projection(fence, workspaceId)).entities.find((row) => row.entityType === "document");

    let release = () => {};
    let started = () => {};
    const flight = new Promise((resolve) => { started = resolve; });
    controller.register("editor", {
      async apply(value, signal) {
        started();
        await new Promise((resolve) => { release = resolve; });
        if (!signal.aborted) element.value = value.body;
      },
      read,
    });
    const stale = controller.restore({ datasetAvailable: false });
    await flight;
    controller.cancelRestore();
    element.value = "User interaction wins";
    release();
    const canceled = await stale;
    const migration = await controller.restore({ datasetAvailable: false, schemaVersion: 99 });
    const rejectedSecret = !controller.capture("editor", { body: "Draft", token: "must-not-capture" });
    const noActionCapture = !controller.capture("actionReceipt", { receiptId: null, status: "unsubmitted" });
    const fallback = adapterRegistry.chart.restore({
      ...fixture(workspaceId).entities.find((row) => row.entityType === "operational").state,
      selectedChartId: crypto.randomUUID(), style: null,
    }, { chartIds: [workspaceId] });
    controller.close();
    db.close();
    element.remove();
    return {
      restored: restored.fields, nativeRestored, noRestoreWrites, receiptDisplays, volatile, refused,
      recoverableDraft, completed, persisted: persisted.state.body, canceled: canceled.fields,
      userValue: element.value, migration: migration.recoverable.length, rejectedSecret, noActionCapture,
      fallback: fallback.value.selectedChartId === workspaceId,
    };
  });
  assert.equal(result.nativeRestored.body, "Original");
  assert.equal(result.nativeRestored.selection.end, 8);
  assert.ok(result.restored.some((field) => field.key === "editor.body" && field.status === "exact"));
  assert.ok(result.restored.some((field) => field.key === "editor.selection" && field.status === "adapted"));
  assert.equal(result.noRestoreWrites, 0);
  assert.equal(result.receiptDisplays, 1);
  assert.equal(result.volatile, "volatile");
  assert.equal(result.refused, false);
  assert.match(result.recoverableDraft, /Unfinished text/);
  assert.equal(result.completed, true);
  assert.equal(result.persisted, "Unfinished text 🛰 plus selection");
  assert.equal(result.userValue, "User interaction wins");
  assert.ok(result.canceled.some((field) => field.key === "editor.body" && field.status === "pending"));
  assert.ok(result.migration > 0);
  assert.equal(result.rejectedSecret, true);
  assert.equal(result.noActionCapture, true);
  assert.equal(result.fallback, true);
  console.log("Verified typed restore, native readback, invalid input preservation, cancellation, capture suppression, and durable save failure recovery.");
}
