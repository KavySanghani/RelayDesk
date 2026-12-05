import assert from "node:assert/strict";

export async function verifyCoordination(context, harness) {
  const a = await context.newPage();
  const b = await context.newPage();
  for (const page of [a, b]) {
    await page.goto(harness);
    await page.getByText("IndexedDB test harness ready").waitFor();
  }
  const owner = await a.evaluate(async () => {
    const { OwnerAccess } = window.relayIndexedDbTest;
    const ownerId = crypto.randomUUID();
    const access = new OwnerAccess(`leader-${crypto.randomUUID()}`);
    return access.verifyOwner({ ownerId, role: "owner", sessionInstance: crypto.randomUUID() });
  });
  assert.ok(owner);

  const setup = (page, native) => page.evaluate(({ owner, native }) => {
    const { OwnerDatabase, OwnerSyncCoordinator } = window.relayIndexedDbTest;
    window.coordinationDb = new OwnerDatabase(owner.ownerId);
    window.coordination = new OwnerSyncCoordinator(window.coordinationDb, owner, {
      ...(native ? {} : { locks: null }), leaseMs: 1_200,
    });
    window.changed = 0;
    window.coordination.subscribe((event) => { if (event === "changed") window.changed += 1; });
  }, { owner, native });

  async function hold(page) {
    await page.evaluate(() => {
      window.activeWorker = null;
      window.workerJob = window.coordination.runIfAvailable(async (worker) => {
        window.activeWorker = worker;
        await new Promise((resolve) => { window.releaseWorker = resolve; });
      });
    });
    await page.waitForFunction(() => window.activeWorker !== null);
  }

  await setup(a, true);
  await setup(b, false);
  await hold(a);
  assert.deepEqual(await b.evaluate(() => window.coordination.runIfAvailable(async () => "unexpected")), { ran: false });
  await a.evaluate(() => window.activeWorker.notifyChanged());
  await b.waitForFunction(() => window.changed > 0);
  await a.evaluate(async () => { window.releaseWorker(); await window.workerJob; window.coordination.close(); });

  await setup(a, false);
  await hold(a);
  assert.deepEqual(await b.evaluate(() => window.coordination.runIfAvailable(async () => "unexpected")), { ran: false });
  await b.evaluate(async () => {
    await window.coordinationDb.syncLeases.update("sync", { expiresAt: Date.now() - 1 });
  });
  await hold(b);
  const stale = await a.evaluate(async () => {
    const { OwnerRepository } = window.relayIndexedDbTest;
    const repo = new OwnerRepository(window.coordinationDb).worker(window.activeWorker.lease);
    try {
      await repo.applyPull(null, {
        epoch: crypto.randomUUID(), nextCursor: "stale.cursor", hasMore: false,
        replayGrant: "synthetic.grant", changes: [],
      });
      return "unexpected";
    } catch (error) {
      return error.code;
    }
  });
  assert.equal(stale, "lease");
  await a.evaluate(async () => { window.releaseWorker(); await window.workerJob; });
  await b.evaluate(() => window.activeWorker.assertCurrent());
  await b.close();

  await a.waitForFunction(async () => {
    const result = await window.coordination.runIfAvailable(async (worker) => {
      await worker.assertCurrent();
      return "resumed";
    });
    return result.ran && result.result === "resumed";
  }, null, { polling: 100, timeout: 8_000 });
  await a.evaluate(() => window.coordination.close());
  await a.close();
  console.log("Verified Web Locks and fallback exclusivity, BroadcastChannel notification, stale-lease write rejection, successor safety, and takeover after tab exit.");
}
