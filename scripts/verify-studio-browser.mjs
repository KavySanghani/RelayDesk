import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { observeRateWindow } from "./browser-rate-window.mjs";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const browser = await chromium.launch({ executablePath, headless: true });
const home = "http://127.0.0.1:18089";

async function persisted(page, workspaceId, submission = false, diagnostic = false) {
  return page.evaluate(async ({ id, submission, diagnostic }) => {
    const open = (name) => new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const deviceDatabase = await open("relaydesk-device");
    let identity;
    try {
      identity = await new Promise((resolve, reject) => {
        const request = deviceDatabase.transaction("identity").objectStore("identity").get("device");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { deviceDatabase.close(); }
    const dbInfo = (await indexedDB.databases()).find(({ name }) => name === `relaydesk-owner-${identity?.activeOwnerId}`);
    if (!dbInfo) throw new Error("Owner database missing");
    const db = await open(dbInfo.name);
    try {
      if (submission) return await new Promise((resolve, reject) => {
        const reading = db.transaction("submissions").objectStore("submissions").get(id);
        reading.onsuccess = () => resolve(reading.result);
        reading.onerror = () => reject(reading.error);
      });
      const tables = diagnostic ? ["projectedEntities", "outbox", "serverEntities", "receipts", "meta", "conflicts", "syncLeases"] : ["projectedEntities", "outbox"];
      const transaction = db.transaction(tables, "readonly");
      const read = (store) => new Promise((resolve, reject) => {
        const cursor = transaction.objectStore(store).index("workspaceId").getAll(id);
        cursor.onsuccess = () => resolve(cursor.result);
        cursor.onerror = () => reject(cursor.error);
      });
      const raw = (store, method, key) => new Promise((resolve, reject) => {
        const reading = transaction.objectStore(store)[method](key);
        reading.onsuccess = () => resolve(reading.result);
        reading.onerror = () => reject(reading.error);
      });
      const [rows, pending, shadow, receipts, meta, conflicts, lease] = await Promise.all([
        read("projectedEntities"), read("outbox"), diagnostic && raw("serverEntities", "getAll"),
        diagnostic && read("receipts"), diagnostic && raw("meta", "get", "owner"),
        diagnostic && read("conflicts"), diagnostic && raw("syncLeases", "get", "sync"),
      ]);
      return { entities: rows.map(({ entity }) => entity), pending, ...(diagnostic && {
        shadow: shadow.filter((row) => row.workspaceId === id && row.generation === meta.generation).map(({entityType, revision}) => ({entityType, revision})),
        receipts: receipts.map(({ mutationId, result }) => ({ mutationId, outcome: result.outcome, target: result.target?.entityType, revision: result.revision })),
        conflicts: conflicts.map(({ mutationId, serverConflictId, kind }) => ({ mutationId, serverConflictId, kind })),
        lease: lease && { leaseId: lease.leaseId, expiresAt: lease.expiresAt },
        retry: meta.serverRetry,
      }) };
    } finally {
      db.close();
    }
  }, { id: workspaceId, submission, diagnostic });
}

async function verifyInput(page, label, expected) {
  const field = page.getByLabel(label, { exact: true });
  await field.waitFor();
  assert.equal(await field.inputValue(), expected, label);
}

async function verifyActions(context, page, rate, { heldSuccessor = false } = {}) {
  const actions = [];
  page.on("request", (request) => {
    if (request.method() === "POST") actions.push(new URL(request.url()).pathname);
  });
  const stage = (key) => page.locator(`[data-workflow-stage="${key}"][aria-current=step]`);
  const step = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(`${home}/register`);
  await page.getByLabel("Email").fill(`actions-${randomUUID()}@example.invalid`);
  await page.getByLabel("Password").fill(randomUUID());
  await step("Create account").click();
  await page.waitForURL("**/app");
  await page.getByLabel("Name", { exact: true }).fill("Submission and reviewer verification");
  await page.getByLabel("Objective", { exact: true }).fill("Verify a reviewed internal report");
  await step("Create workspace").click();
  await page.waitForURL("**/app/w/*");
  const actionWorkspaceId = page.url().split("/").at(-1);
  const syncTrace = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/sync/push")) return;
    for (const mutation of request.postDataJSON().mutations) {
      if (mutation.workspaceId !== actionWorkspaceId) continue;
      const { mutationId, entityType, baseRevision, dependsOn, expectedRefs, payload } = mutation;
      syncTrace.push({ mutationId, entityType, baseRevision, dependsOn, expectedRefs, stage: entityType === "workflow" ? payload.stage : undefined });
    }
  });
  await page.getByRole("link", { name: "Open Studio" }).click();
  await step("Investigation notes").click();
  await page.getByLabel("Evidence reviewed", { exact: true }).check();
  await page.getByLabel("Observation", { exact: true }).fill("Synthetic failures concentrated during retries.");
  for (const [label, value] of [["Analyze", "analyze"], ["Compare", "compare"]]) {
    await step(label).click();
    await stage(value).waitFor();
  }
  await step("Scenario calculator").click();
  await step("Use dataset defaults").click();
  await page.getByLabel("Rollback failure rate (bps)").fill("200");
  await page.getByLabel("Targeted mitigation failure rate (bps)").fill("900");
  await page.getByLabel("Preferred option").selectOption("rollback");
  await page.getByLabel("Assumptions").fill("Hold demand constant");
  await step("Decide").click();
  await stage("decide").waitFor();
  await step("Decision draft").click();
  await page.getByLabel("Selected option").selectOption("rollback");
  await page.getByLabel("Recommendation").fill("Rollback the retry limit");
  await page.locator("[name=decision-rationale]").fill("Synthetic evidence supports rollback.");
  await page.getByLabel("Risks").fill("Monitor deferred traffic.");
  await page.getByLabel("I reviewed the decision and supporting evidence").check();
  await step("Review").click();
  await stage("review").waitFor();
  const recheck = step("Confirm review of current evidence");
  if (await recheck.isVisible()) await recheck.click();
  await step("Decision draft").click();
  const review = step("Review submission");
  await review.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll("button")]
    .some((element) => element.textContent === "Review submission" && element.getAttribute("aria-disabled") === "false"), null, { timeout: 45_000 }).catch(async (error) => {
    const { pending, shadow, receipts } = await persisted(page, actionWorkspaceId, false, true);
    console.error(JSON.stringify({ syncTrace, pending: pending.map(({ mutationId, localSeq, entityType, status, workflowBasis }) =>
      ({ mutationId, localSeq, entityType, status, workflowBasis })), shadow, receipts }));
    throw error;
  });

  const api = `${home}/api/v1`;
  const workspaceApi = `${api}/workspaces/${actionWorkspaceId}`;
  const ownerPanel = await context.newPage();
  if (!process.argv.includes("--lifecycle-only")) {
    // A genuine same-base conflict from a separate sync device must leave Review visible but block submission.
    const remoteDevice = randomUUID();
    const remotePull = await page.request.get(`${api}/sync/pull`, { headers: { "x-relaydesk-device-id": remoteDevice } });
    assert.equal(remotePull.status(), 200);
    const { data: { replayGrant } } = await remotePull.json();
    const csrfReply = await page.request.get(`${api}/auth/csrf`);
    const { data: { csrfToken } } = await csrfReply.json();
    let held;
    let publish;
    let release;
    const captured = new Promise((resolve) => { publish = resolve; });
    const heldUntilRemote = new Promise((resolve) => { release = resolve; });
    const pushPath = "**/api/v1/sync/push";
    await context.route(pushPath, async (route) => {
      const mutation = route.request().postDataJSON().mutations.find((item) => item.workspaceId === actionWorkspaceId
        && item.entityType === "operational" && item.payload.scrollRatio !== undefined);
      if (mutation && !held) {
        held = mutation;
        publish(mutation);
        await heldUntilRemote;
      }
      await route.continue();
    });
    let competing;
    let successor;
    try {
      await page.bringToFront();
      await page.evaluate(() => {
        window.fixtureNavigation = [];
        for (const type of ["wheel", "scroll", "focusin", "keydown", "visibilitychange"]) {
          window.addEventListener(type, (event) => window.fixtureNavigation.push({
            type, at: performance.now(), y: scrollY, key: event.key, trusted: event.isTrusted,
            anchor: event.target instanceof Element ? event.target.closest("[id]")?.id : undefined,
          }), true);
        }
      });
        await page.mouse.wheel(0, -440);
        const local = await Promise.race([captured, new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("Studio did not seal its actual scroll edit.")), 12_000);
          timer.unref();
        })]);
      if (heldSuccessor) {
        await page.mouse.wheel(0, -240);
        await expect.poll(async () => {
          const { pending } = await persisted(page, actionWorkspaceId);
          return pending.filter(({ mutation }) => mutation.dependsOn === local.mutationId).length;
        }).toBe(1);
        const { pending } = await persisted(page, actionWorkspaceId);
        successor = pending.find(({ mutation }) => mutation.dependsOn === local.mutationId);
        assert.equal(successor.entityType, "operational");
        assert.equal(successor.status, "unsealed");
        assert.ok(Number.isFinite(successor.mutation.payload.scrollRatio));
        assert.notEqual(successor.mutation.payload.scrollRatio, local.payload.scrollRatio);
      }
        const scrollRatio = [0.18, 0.71, 0.46].find((ratio) => ratio !== local.baseValue.scrollRatio && ratio !== local.payload.scrollRatio);
        const result = await page.request.post(`${api}/sync/push`, {
          headers: { origin: home, "x-csrf-token": csrfToken },
          data: { deviceId: remoteDevice, replayGrant, mutations: [{
            workspaceId: actionWorkspaceId, entityType: "operational", entityId: actionWorkspaceId, operation: "patch",
            mutationId: randomUUID(), baseRevision: local.baseRevision,
            baseWorkspaceRevision: local.baseWorkspaceRevision, baseValue: local.baseValue, payload: { scrollRatio },
          }] },
        });
        assert.equal(result.status(), 200);
        assert.equal((await result.json()).data.results[0].result.outcome, "applied");
        const localAck = page.waitForResponse((response) => response.url().endsWith("/sync/push")
          && response.request().postDataJSON().mutations.some(({ mutationId }) => mutationId === local.mutationId));
        release();
        competing = (await (await localAck).json()).data.results.find(({ mutationId }) => mutationId === local.mutationId).result;
    } finally {
      release();
      await context.unroute(pushPath);
    }
    assert.equal(competing.outcome, "conflict");
    await page.getByRole("region", { name: "Report submission" }).getByText("Resolve the outstanding workspace changes before submitting.").waitFor();
    assert.equal(await review.isDisabled(), true);
    await review.focus();
    assert.equal(await review.evaluate((element) => element === document.activeElement), true);
    await review.press("Enter");
    assert.equal(await step("Confirm submission").count(), 0);
    assert.equal(actions.some((path) => path.endsWith("/submit")), false);
    const { data: current } = await (await page.request.get(`${workspaceApi}/resume`)).json();
    const denied = await page.request.post(`${workspaceApi}/submit`, {
      headers: { origin: home, "x-csrf-token": csrfToken },
      data: { actionId: randomUUID(), workspaceId: actionWorkspaceId, epoch: current.epoch, confirmed: true,
        expectedRefs: current.canonical.entities.map(({ entityType, entityId, revision }) => ({ entityType, entityId, revision })) },
    });
    assert.equal(denied.status(), 422);
    assert.equal((await denied.json()).error.code, "DEPENDENCY_BLOCKED");

    const beforeResolution = await persisted(page, actionWorkspaceId, false, true);
    assert.ok(beforeResolution.conflicts.some(({ serverConflictId }) => serverConflictId === competing.conflictId));
    assert.equal(beforeResolution.pending.length, heldSuccessor ? 2 : 1);
    if (beforeResolution.pending.length > 1) {
      console.log(JSON.stringify({ navigation: await page.evaluate(() => window.fixtureNavigation),
        queue: beforeResolution.pending.map(({ localSeq, mutationId, status, mutation }) =>
          ({ localSeq, mutationId, status, base: mutation.baseRevision, predecessor: mutation.dependsOn, patch: mutation.payload })) }));
    }
    await ownerPanel.goto(`${home}/app/conflicts/${competing.conflictId}`);
    await ownerPanel.getByRole("button", { name: "Keep Server", exact: true }).click();
    const resolution = ownerPanel.waitForResponse((response) => response.url().endsWith(`${competing.conflictId}/resolve`));
    await ownerPanel.getByRole("button", { name: "Confirm Keep Server", exact: true }).click();
    assert.equal((await resolution).status(), 200);
    await ownerPanel.getByText("This conflict is resolved.", { exact: true }).waitFor();
    await page.bringToFront();
    if (heldSuccessor) {
      const kept = await persisted(page, actionWorkspaceId, false, true);
      assert.equal(kept.pending.length, 1);
      const [candidate] = kept.pending;
      assert.equal(candidate.mutationId, successor.mutationId);
      assert.equal(candidate.localSeq, successor.localSeq);
      assert.equal(candidate.status, "blocked");
      assert.equal(candidate.heldAfterConflictId, competing.conflictId);
      assert.deepEqual(candidate.mutation, successor.mutation);
      await expect(review).toBeDisabled();
      await ownerPanel.getByRole("link", { name: "Sync Center", exact: true }).click();
      await ownerPanel.getByText("Review held operational edit", { exact: true }).click();
      await ownerPanel.getByRole("button", { name: "Compare held edit", exact: true }).click();
      const localText = await ownerPanel.getByLabel("Local candidate", { exact: true }).inputValue();
      assert.equal(JSON.parse(localText).scrollRatio, candidate.mutation.payload.scrollRatio);
      const serverText = await ownerPanel.getByLabel("Last verified server value", { exact: true }).inputValue();
      assert.notEqual(JSON.parse(serverText).scrollRatio, candidate.mutation.payload.scrollRatio);
      if (process.env.RELAYDESK_VISUAL_DIR) {
        const directory = process.env.RELAYDESK_VISUAL_DIR;
        await mkdir(directory, { recursive: true });
        await ownerPanel.setViewportSize({ width: 390, height: 844 });
        const heldPanel = ownerPanel.getByRole("region", { name: "Edits held after conflict resolution" });
        assert.ok(await heldPanel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
        await heldPanel.screenshot({ path: join(directory, "13-mobile-held-edit-review.png"), animations: "disabled" });
      }
      await ownerPanel.getByRole("button", { name: "Discard this held edit", exact: true }).click();
      await ownerPanel.getByText("Review held operational edit", { exact: true }).waitFor({ state: "hidden" });
      await page.bringToFront();
      console.log(JSON.stringify({ successorSequence: candidate.localSeq, base: candidate.mutation.baseRevision,
        predecessor: candidate.mutation.dependsOn, patch: candidate.mutation.payload, explicitDisposition: "discarded after comparison" }));
    }
    await page.waitForFunction(() => [...document.querySelectorAll("button")]
      .some((element) => element.textContent === "Review submission" && element.getAttribute("aria-disabled") === "false")).catch(async (error) => {
      const { pending, shadow, conflicts, lease, retry } = await persisted(page, actionWorkspaceId, false, true);
      const readiness = await page.getByRole("region", { name: "Offline readiness" }).allTextContents();
      const submission = await page.getByRole("region", { name: "Report submission" }).allTextContents();
      const navigation = await page.evaluate(() => window.fixtureNavigation);
      console.error(JSON.stringify({ pending: pending.map(({ mutationId, localSeq, entityType, status, dependsOn, heldAfterConflictId, mutation }) =>
        ({ mutationId, localSeq, entityType, status, dependsOn, heldAfterConflictId, base: mutation.baseRevision, patch: mutation.payload })),
        shadow, conflicts, lease, retry, readiness, submission, syncTrace, navigation }));
      throw error;
    });
    const afterResolution = await persisted(page, actionWorkspaceId, false, true);
    assert.deepEqual(afterResolution.pending, []);
    assert.deepEqual(afterResolution.conflicts, []);
    console.log("Verified Keep Server committed in a second tab and the original tab observed the cleared conflict, canonical shadow and empty outbox.");
    if (heldSuccessor) return;
  }

  const statusPath = "**/api/v1/workspaces/*/actions/*";
  await context.route(statusPath, (route) => route.fulfill({ status: 503 }));
  const pullPath = /\/api\/v1\/sync\/pull(?:\?|$)/u;
  let submitted = 0;
  let upstream;
  await context.route("**/api/v1/workspaces/*/submit", async (route) => {
    submitted += 1;
    const wire = route.request().postDataJSON();
    assert.equal(wire.expectedRefs.length, 9);
    const db = await persisted(page, actionWorkspaceId, true);
    assert.deepEqual(db.request, wire);
    upstream = await route.fetch();
    await route.abort();
  });
  await page.bringToFront();
  await review.scrollIntoViewIfNeeded();
  await review.click();
  await context.route(pullPath, (route) => route.fulfill({ status: 503 }));
  await step("Confirm submission").click();
  await page.getByRole("alert").filter({ hasText: "Submission is unconfirmed" }).waitFor();
  assert.equal(upstream?.status(), 200);
  assert.equal(submitted, 1);
  await context.unroute(statusPath);
  await context.unroute(pullPath);
  await page.reload();
  await page.getByRole("link", { name: "Open submitted report" }).waitFor();
  let recoveredReceipt = await persisted(page, actionWorkspaceId, true);
  for (let check = 0; check < 20 && recoveredReceipt?.status !== "committed"; check += 1) {
    await page.waitForTimeout(250);
    recoveredReceipt = await persisted(page, actionWorkspaceId, true);
  }
  assert.equal(recoveredReceipt?.status, "committed");
  assert.equal(recoveredReceipt.receipt.actionId, recoveredReceipt.request.actionId);
  assert.equal(submitted, 1);
  await page.getByRole("link", { name: "Open submitted report" }).click();
  const report = page.getByRole("article", { name: "Submitted report" });
  await report.getByText("Rollback the retry limit", { exact: true }).waitFor();
  const viewerContext = await browser.newContext();
  const viewer = await viewerContext.newPage();
  const email = `reviewer-${randomUUID()}@example.invalid`;
  await viewer.goto(`${home}/register`);
  await viewer.getByLabel("Email").fill(email);
  await viewer.getByLabel("Password").fill(randomUUID());
  await viewer.getByRole("button", { name: "Create account" }).click();
  await viewer.waitForURL("**/app");
  const sharedPath = `${home}/review/${actionWorkspaceId}`;
  await viewer.goto(sharedPath);
  await viewer.getByText("Access to this shared workspace is unavailable.", { exact: true }).waitFor();
  const overviewPath = `${home}/app/w/${actionWorkspaceId}/resume`;
  await rate.navigate(ownerPanel, overviewPath, ownerPanel.getByText("Share workspace", { exact: true }));
  await ownerPanel.getByText("Share workspace", { exact: true }).click();
  await ownerPanel.getByLabel("Existing account email").fill(email);
  const revoke = ownerPanel.getByRole("button", { name: `Revoke reviewer access for ${email}` });
  if (process.argv.includes("--lifecycle-only")) {
    const lifecycleState = async () => {
      const response = await ownerPanel.request.get(`${workspaceApi}/resume`);
      assert.equal(response.status(), 200);
      const { data } = await response.json();
      return { workspace: data.canonical.workspace, receipt: data.manifest.receiptId };
    };
    const initial = await lifecycleState();
    assert.equal(initial.receipt, recoveredReceipt.receipt.actionId);
    await context.route(pullPath, (route) => route.fulfill({ status: 503 }));
    try {
      await ownerPanel.getByRole("button", { name: "Grant reviewer access" }).click();
      await revoke.waitFor();
      const afterGrant = await lifecycleState();
      assert.ok(BigInt(afterGrant.workspace.revision) > BigInt(initial.workspace.revision));
      assert.equal(afterGrant.receipt, initial.receipt);
      const lifecycleCsrf = await ownerPanel.request.get(`${api}/auth/csrf`);
      assert.equal(lifecycleCsrf.status(), 200);
      const { data: { csrfToken: verifiedCsrf } } = await lifecycleCsrf.json();
      const stale = await ownerPanel.request.post(`${workspaceApi}/archive`, {
        headers: { origin: home, "x-csrf-token": verifiedCsrf },
        data: { baseRevision: initial.workspace.revision, mutationId: randomUUID(), confirmed: true },
      });
      assert.equal(stale.status(), 409);
      assert.equal((await stale.json()).error.code, "REVISION_CONFLICT");
      assert.equal((await lifecycleState()).workspace.status, "active");

      for (const [operation, status] of [["archive", "archived"], ["restore", "active"]]) {
        const observed = await lifecycleState();
        const label = operation === "archive" ? "Archive workspace" : "Restore workspace";
        await ownerPanel.getByText(label, { exact: true }).click();
        const reply = ownerPanel.waitForResponse((response) => response.request().method() === "POST" && response.url() === `${workspaceApi}/${operation}`);
        await ownerPanel.getByRole("button", { name: `Confirm ${operation}`, exact: true }).click();
        const actual = await reply;
        const base = actual.request().postDataJSON().baseRevision;
        console.log(JSON.stringify({ operation, base, authoritative: observed.workspace.revision, receiptPresent: Boolean(observed.receipt), status: actual.status() }));
        assert.equal(base, observed.workspace.revision);
        assert.equal(actual.status(), 200);
        const committed = await lifecycleState();
        assert.equal(committed.workspace.status, status);
        assert.equal(committed.receipt, initial.receipt);
        await ownerPanel.locator(`[data-status="${status}"]`).waitFor();
      }
    } finally {
      await context.unroute(pullPath);
    }
  } else {
    await ownerPanel.getByRole("button", { name: "Grant reviewer access" }).click();
    await revoke.waitFor();
  }
  await viewer.reload();
  await viewer.getByText(/Reviewer view · Read only/).waitFor();
  await viewer.getByRole("heading", { name: "Decision draft", exact: true }).locator("..").getByText("Rollback the retry limit", { exact: true }).waitFor();
  await viewer.getByRole("article", { name: "Submitted report" }).getByText("Rollback the retry limit", { exact: true }).waitFor();
  assert.equal(await viewer.locator("textarea, input, select").count(), 0);
  const workspaceCached = await viewer.evaluate(async (id) => {
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith("relaydesk-owner-")) continue;
      const db = await new Promise((resolve, reject) => {
        const opening = indexedDB.open(name);
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
      });
      try {
        const exists = await new Promise((resolve, reject) => {
          const request = db.transaction("workspaces").objectStore("workspaces").getAll();
          request.onsuccess = () => resolve(request.result.some((row) => row.id === id));
          request.onerror = () => reject(request.error);
        });
        if (exists) return true;
      } finally { db.close(); }
    }
    return false;
  }, actionWorkspaceId);
  assert.equal(workspaceCached, false);

  await viewer.reload();
  await viewer.getByRole("article", { name: "Submitted report" }).waitFor();
  await revoke.click();
  await viewer.bringToFront();
  await viewer.getByText("Access to this shared workspace is unavailable.", { exact: true }).waitFor({ timeout: 20_000 });
  assert.equal(await viewer.getByRole("article", { name: "Submitted report" }).count(), 0);
  await viewer.reload();
  await viewer.getByText("Access to this shared workspace is unavailable.", { exact: true }).waitFor();
  await viewerContext.close();
  console.log("Verified native sealed submission before POST, lost response recovery, immutable report, online reviewer access and revocation.");
}

async function verifyStudio(context, rate) {
  await context.route("**/api/v1/sync/push", (route) => route.fulfill({ status: 503 }));
  const page = await context.newPage();
  await page.goto(`${home}/register`);
  await page.getByLabel("Email").fill(`studio-${randomUUID()}@example.invalid`);
  await page.getByLabel("Password").fill(randomUUID());
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/app");
  await page.getByLabel("Name", { exact: true }).fill("Checkout investigation");
  await page.getByLabel("Objective").fill("Evaluate mitigations for the synthetic checkout incident");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL("**/app/w/*");
  const workspaceId = page.url().split("/").at(-1);
  await page.getByRole("link", { name: "Open Studio" }).click();
  await page.waitForURL("**/studio");
  await page.getByRole("heading", { name: "Investigation & Decision Studio" }).waitFor();
  await page.getByRole("button", { name: "Prepare offline" }).click();
  await page.getByText("Offline ready", { exact: true }).waitFor({ timeout: 20_000 });
  const beforeLayoutScroll = (await persisted(page, workspaceId)).entities.find(({ entityType }) => entityType === "operational").state.scrollRatio;
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await page.waitForTimeout(350);
  const afterLayoutScroll = (await persisted(page, workspaceId)).entities.find(({ entityType }) => entityType === "operational").state.scrollRatio;
  assert.equal(afterLayoutScroll, beforeLayoutScroll, "Layout scroll must not publish a new cross-device intent.");

  await page.getByLabel("Chart", { exact: true }).selectOption({ label: "P95 latency" });
  await page.locator(".recharts-surface").first().waitFor();
  await page.getByLabel("Chart title", { exact: true }).fill("Observed checkout latency");
  await page.getByLabel("Chart color", { exact: true }).selectOption("teal");
  await page.getByLabel("Service", { exact: true }).selectOption("checkout");
  await page.getByLabel("Highlight P95 series", { exact: true }).selectOption("checkout");
  await page.getByLabel("Show grid", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Incident window", exact: true }).click();
  await page.getByLabel("Use zoom range", { exact: true }).check();
  await page.getByLabel("Zoom start (UTC)", { exact: true }).fill("2026-10-10T09:38");
  await page.getByLabel("Zoom end (UTC)", { exact: true }).fill("2026-10-10T09:58");
  await page.getByText("Studio changes saved locally", { exact: true }).waitFor();
  const chartId = await page.getByLabel("Chart", { exact: true }).inputValue();
  const beforeReload = await persisted(page, workspaceId);
  const chosen = beforeReload.entities.find((row) => row.entityId === chartId);
  assert.equal(chosen.kind, "latency");
  assert.equal(chosen.state.title, "Observed checkout latency");
  assert.equal(chosen.state.color, "teal");
  assert.equal(chosen.state.toggles.showGrid, false);
  const view = beforeReload.entities.find((row) => row.entityType === "operational");
  assert.equal(view.state.selectedChartId, chartId);
  assert.equal(view.state.filters.service, "checkout");
  assert.equal(view.state.selectedSeries, "checkout");
  assert.equal(view.state.filters.start, "2026-10-10T09:36:00.000Z");
  assert.equal(view.state.zoom.start, "2026-10-10T09:38:00.000Z");
  assert.equal(view.state.zoom.end, "2026-10-10T09:58:00.000Z");
  assert.ok(beforeReload.pending.some((row) => row.mutation.entityId === chartId));
  await page.reload();
  await verifyInput(page, "Chart", chartId);
  await verifyInput(page, "Chart title", "Observed checkout latency");
  await verifyInput(page, "Chart color", "teal");
  await verifyInput(page, "Service", "checkout");
  await verifyInput(page, "Highlight P95 series", "checkout");
  assert.equal(await page.getByLabel("Show grid", { exact: true }).isChecked(), false);
  await verifyInput(page, "Zoom start (UTC)", "2026-10-10T09:38");
  await verifyInput(page, "Zoom end (UTC)", "2026-10-10T09:58");

  await page.getByRole("button", { name: "Scenario calculator" }).click();
  await verifyInput(page, "Request count", "");
  await page.getByRole("button", { name: "Use dataset defaults" }).click();
  await verifyInput(page, "Request count", "24000");
  await verifyInput(page, "Current failure rate (bps)", "840");
  await page.getByLabel("Rollback failure rate (bps)", { exact: true }).fill("200");
  await page.getByLabel("Targeted mitigation failure rate (bps)", { exact: true }).fill("900");
  await page.getByLabel("Preferred option", { exact: true }).selectOption("rollback");
  await page.getByLabel("Assumptions", { exact: true }).fill("Compare fixed request volume");
  await page.locator("#scenario-editor").getByText(/1,536 failures avoided/).waitFor();
  await page.locator("#scenario-editor").getByText(/-144 failures avoided/).waitFor();
  await page.getByText("Studio changes saved locally", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Evidence charts" }).click();
  await page.getByLabel("Service", { exact: true }).selectOption("payment");
  await page.getByRole("button", { name: "Scenario calculator" }).click();
  await verifyInput(page, "Request count", "24000");
  await verifyInput(page, "Current failure rate (bps)", "840");
  await page.getByText("Studio changes saved locally", { exact: true }).waitFor();
  await page.reload();
  await verifyInput(page, "Request count", "24000");
  await verifyInput(page, "Rollback failure rate (bps)", "200");
  await verifyInput(page, "Assumptions", "Compare fixed request volume");
  await verifyInput(page, "Preferred option", "rollback");
  await page.locator("#scenario-editor").getByText(/1,536/).first().waitFor();

  await context.setOffline(true);
  await page.getByLabel("Request count", { exact: true }).fill("24e");
  await page.getByRole("button", { name: "Evidence charts" }).click();
  await page.getByLabel("Chart color", { exact: true }).selectOption("rose");
  await page.getByRole("button", { name: "Scenario calculator" }).click();
  await page.getByText("Studio changes saved locally", { exact: true }).waitFor();
  await page.reload();
  await verifyInput(page, "Request count", "24e");
  await verifyInput(page, "Current failure rate (bps)", "840");
  assert.equal(await page.getByText(/1,536/).count(), 0);
  await page.getByText(/Offline · changes saved locally · [1-9]/).waitFor();
  const stored = await persisted(page, workspaceId);
  const scenario = stored.entities.find((row) => row.entityType === "scenario");
  assert.equal(scenario.state.raw.requests, "24e");
  assert.equal(scenario.state.raw.targetedMitigationRateBps, "900");
  assert.ok(stored.pending.some((row) => row.mutation.entityType === "scenario" && row.mutation.payload.raw.requests === "24e"));
  assert.equal(stored.entities.find((row) => row.entityId === chartId).state.color, "rose");
  assert.equal(await page.getByLabel("Chart color", { exact: true }).inputValue(), "rose");

  await context.setOffline(false);
  await context.route("**/api/v1/datasets/1", (route) => route.fulfill({ status: 404 }));
  await page.reload();
  await page.getByText(/Dataset v1 is unavailable/).waitFor();
  await verifyInput(page, "Request count", "24e");
  assert.equal(await page.getByRole("button", { name: "Use dataset defaults" }).count(), 0);
  await page.getByRole("button", { name: "Evidence charts" }).click();
  assert.equal(await page.getByLabel("Chart", { exact: true }).isEnabled(), false);
  await page.setViewportSize({ width: 375, height: 850 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  console.log("Verified native Studio chart controls and UTC zoom, exact calculator estimates, scoped defaults, invalid values, durable outbox, offline refresh, and missing dataset recovery.");

  if (process.argv.includes("--context")) {
    await context.unroute("**/api/v1/datasets/1");
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.reload();
    await page.getByRole("button", { name: "Investigation notes" }).click();
    const editor = page.locator("#document-editor");
    const body = "A😀BC <b>literal markup</b>";
    await page.getByLabel("Observation", { exact: true }).fill("Retries concentrated in checkout.");
    await page.getByLabel("Hypothesis", { exact: true }).fill("Retry amplification");
    await page.getByLabel("Next action override", { exact: true }).fill("Compare retry budgets");
    await page.getByLabel("Evidence reviewed", { exact: true }).check();
    await page.getByText("Context changes are pending server acknowledgement.", { exact: true }).waitFor();
    await editor.fill(body);
    await editor.evaluate((element) => element.setSelectionRange(0, 0));
    await editor.press("ArrowRight");
    await editor.press("ArrowRight");
    await editor.press("Shift+ArrowLeft");
    assert.deepEqual(await editor.evaluate(({ selectionStart, selectionEnd, selectionDirection }) =>
      [selectionStart, selectionEnd, selectionDirection]), [1, 3, "backward"]);
    await page.getByText("Draft saved locally", { exact: true }).waitFor();
    const draft = await persisted(page, workspaceId);
    const savedContext = draft.entities.find((row) => row.entityType === "context");
    const viewState = draft.entities.find((row) => row.entityType === "operational").state;
    assert.equal(savedContext.state.observation, "Retries concentrated in checkout.");
    assert.equal(savedContext.state.evidenceReviewed, true);
    assert.equal(savedContext.state.lastEvent.type, "workspace_created");
    assert.equal(viewState.route, "studio");
    assert.equal(viewState.focus, "document-editor");
    assert.equal(viewState.anchor, "document-editor");
    assert.deepEqual(viewState.documentSelection, { start: 1, end: 3, direction: "backward" });

    await context.setOffline(true);
    await page.reload();
    await editor.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === "document-editor");
    assert.equal(await editor.inputValue(), body);
    assert.deepEqual(await editor.evaluate(({ selectionStart, selectionEnd, selectionDirection }) =>
      [selectionStart, selectionEnd, selectionDirection]), [1, 3, "backward"]);
    assert.equal(await page.locator("b").filter({ hasText: "literal markup" }).count(), 0);
    assert.equal(await page.getByLabel("Observation", { exact: true }).inputValue(), "Retries concentrated in checkout.");
    assert.deepEqual((await persisted(page, workspaceId)).pending, draft.pending);

    const oversized = "😀".repeat(4097);
    await editor.fill(oversized);
    await page.getByRole("alert").filter({ hasText: "The draft exceeds 16 KiB" }).waitFor();
    assert.equal(await editor.inputValue(), oversized);
    const priorDocument = (await persisted(page, workspaceId)).entities.find((row) => row.entityType === "document");
    assert.equal(priorDocument.state.body, body);
    await page.getByRole("link", { name: "Workspace overview" }).click();
    await page.getByRole("alert").filter({ hasText: "Resolve the local save problem" }).waitFor();
    assert.ok(page.url().endsWith("/studio"));
    await editor.fill(body);
    await page.getByRole("link", { name: "Workspace overview" }).click();
    await page.waitForURL("**/resume");
    await page.waitForFunction(() => document.activeElement?.id === "document-editor");
    assert.equal(await page.locator("#document-editor").inputValue(), body);
    const afterNavigation = await persisted(page, workspaceId);
    assert.equal(afterNavigation.entities.find((row) => row.entityType === "operational").state.route, "resume");
    await page.getByRole("link", { name: "Open Studio" }).click();
    await page.waitForURL("**/studio");
    await page.getByRole("button", { name: "Evidence charts" }).click();
    await page.locator("#chart-data").focus();
    await page.getByRole("link", { name: "Workspace overview" }).click();
    await page.waitForURL("**/resume");
    await page.waitForFunction(() => document.activeElement?.id === "objective");
    assert.equal(await page.locator("#document-editor").inputValue(), body);
    console.log("Verified native context autosave, committed provenance, UTF-16 selection and semantic focus, literal rendering, byte limits, guarded navigation, and offline reload.");
  }

  if (process.argv.includes("--workflow")) {
    const actions = [];
    page.on("request", (request) => {
      if (request.method() === "POST") actions.push(new URL(request.url()).pathname);
    });
    const stage = (key) => page.locator(`[data-workflow-stage="${key}"][aria-current=step]`);
    const step = (name) => page.getByRole("button", { name, exact: true });
    await page.getByRole("link", { name: "Open Studio" }).click();
    await stage("collect").waitFor();
    await step("Investigation notes").click();
    await page.getByLabel("Evidence reviewed", { exact: true }).uncheck();
    assert.equal(await step("Analyze").isEnabled(), false);
    await page.getByText("Mark the sample evidence as reviewed", { exact: true }).waitFor();
    await page.getByLabel("Evidence reviewed", { exact: true }).check();
    await step("Analyze").click();
    await stage("analyze").waitFor();
    await step("Compare").click();
    await stage("compare").waitFor();
    assert.equal(await step("Decide").isEnabled(), false);

    await step("Decision draft").click();
    await page.getByLabel("Selected option", { exact: true }).selectOption("rollback");
    await page.getByLabel("Recommendation", { exact: true }).fill("Rollback the retry limit");
    await page.locator("[name=decision-rationale]").fill("   ");
    const acknowledge = page.getByLabel("I reviewed the decision and supporting evidence");
    await acknowledge.check();
    await page.getByText("Studio changes saved locally", { exact: true }).waitFor();
    await page.reload();
    await stage("compare").waitFor();
    await verifyInput(page, "Selected option", "rollback");
    await verifyInput(page, "Recommendation", "Rollback the retry limit");
    assert.equal(await page.locator("[name=decision-rationale]").inputValue(), "   ");
    assert.equal(await acknowledge.isChecked(), true);
    await page.getByText("Local workspace changes are pending server acknowledgement.", { exact: true }).waitFor();
    const durable = await persisted(page, workspaceId);
    const decision = durable.entities.find((row) => row.entityType === "decision");
    assert.equal(decision.state.rationale, "   ");
    assert.ok(durable.pending.some((row) => row.entityType === "workflow" && row.mutation.payload.stage === "compare"));
    assert.ok(durable.pending.some((row) => row.entityType === "decision" && row.mutation.payload.reviewed === true));

    await step("Scenario calculator").click();
    await page.getByLabel("Request count", { exact: true }).fill("24000");
    await step("Decide").click();
    await stage("decide").waitFor();
    assert.equal(await step("Review").isEnabled(), false);
    await step("Decision draft").click();
    await page.locator("[name=decision-rationale]").fill("The synthetic sample favors rollback.");
    await page.getByLabel("Risks", { exact: true }).fill("Watch for deferred checkout work.");
    await step("Review").click();
    await stage("review").waitFor();
    await step("Analyze").click();
    await stage("analyze").waitFor();
    await verifyInput(page, "Recommendation", "Rollback the retry limit");
    await verifyInput(page, "Risks", "Watch for deferred checkout work.");
    assert.equal(await acknowledge.isChecked(), true);
    assert.deepEqual(actions, []);
    console.log("Verified every local workflow stage, gated progression, backward preservation, offline decision restoration and no submit side effect.");

    if (process.argv.includes("--actions")) {
      await context.unroute("**/api/v1/sync/push");
      await context.setOffline(false);
      await verifyActions(context, page, rate);
    }
  }
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const rate = observeRateWindow(context);
  context.setDefaultTimeout(12_000);
  context.setDefaultNavigationTimeout(20_000);
  if (process.argv.some((argument) => ["--actions-only", "--lifecycle-only", "--held-successor"].includes(argument))) {
    await verifyActions(context, await context.newPage(), rate, { heldSuccessor: process.argv.includes("--held-successor") });
  }
  else await verifyStudio(context, rate);
} finally {
  await browser.close();
}
