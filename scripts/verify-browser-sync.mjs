import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { observeRateWindow } from "./browser-rate-window.mjs";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const browser = await chromium.launch({ executablePath, headless: true });
const home = "http://127.0.0.1:18089";
const email = `two-devices-${randomUUID()}@example.invalid`;
const password = randomUUID();
const pushPath = "**/api/v1/sync/push";
const baseline = "Previously acknowledged checkout evidence";
const offlineEdit = "New evidence written entirely offline 🛰";
const heldDraft = "First edit whose response will be lost";
const descendant = "Later edit while the first write is in flight";
async function synchronized(page) {
  await page.bringToFront();
  await page.getByText("Synced on this device · 0 pending changes", { exact: true }).waitFor({ timeout: 75_000 }).catch(async (error) => {
    const view = await page.getByRole("region", { name: "Offline readiness" }).allTextContents();
    const visible = await page.evaluate(() => document.visibilityState);
    throw new Error(`Sync did not drain in a ${visible} document. ${view.join(" / ")}`, { cause: error });
  });
}

async function profile() {
  const context = await browser.newContext();
  context.setDefaultTimeout(18_000);
  context.setDefaultNavigationTimeout(22_000);
  return context;
}

async function authenticate(page, mode, credentials = { email, password }) {
  await page.goto(`${home}/${mode}`);
  await page.getByLabel("Email").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: mode === "register" ? "Create account" : "Sign in", exact: true }).click();
  await page.waitForURL("**/app");
}

function note(page) {
  return page.locator("#document-editor");
}

async function showsNote(page, value, timeout = 28_000) {
  await page.waitForFunction((expected) => document.getElementById("document-editor")?.value === expected, value, { timeout });
}

async function readbackState(page, workspaceId) {
  return page.evaluate(async (id) => {
    const entry = (await indexedDB.databases()).find(({ name }) => name?.startsWith("relaydesk-owner-"));
    if (!entry) throw new Error("The browser profile has no owner database.");
    function result(request) {
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    const database = await result(indexedDB.open(entry.name));
    try {
      const tx = database.transaction(["meta", "outbox", "serverEntities", "syncLeases"]);
      const [meta, outbox, lease] = await Promise.all([
        result(tx.objectStore("meta").get("owner")),
        result(tx.objectStore("outbox").index("workspaceId").getAll(id)),
        result(tx.objectStore("syncLeases").get("sync")),
      ]);
      const shadows = await result(tx.objectStore("serverEntities").index("[generation+workspaceId]").getAll([meta.generation, id]));
      const document = shadows.find((row) => row.entityType === "document");
      return {
        body: document?.entity?.state.body,
        revision: document?.revision,
        retryAt: meta.serverRetry?.retryAt,
        lastSequence: meta.lastSequence,
        leaseUntil: lease?.expiresAt,
        outbox: outbox.map(({ entityType, status, mutationId, dependsOn }) => ({ entityType, status, mutationId, dependsOn })),
      };
    } finally {
      database.close();
    }
  }, workspaceId);
}

async function verifyDocumentReadback(page, workspaceId, value) {
  await page.bringToFront();
  // The ordinary foreground assertion stays short. A measured 429 deadline
  // may extend it, but only by one bounded server window.
  const started = Date.now();
  const maximum = started + 95_000;
  let deadline = started + 28_000;
  for (;;) {
    const state = await readbackState(page, workspaceId);
    const rendered = await note(page).evaluateAll((nodes) => nodes[0]?.value);
    if (state.body === value && rendered === value) return state;
    deadline = Math.min(maximum, Math.max(deadline, (state.retryAt ?? 0) + 12_000));
    if (Date.now() >= deadline) {
      const { body: _body, ...diagnostics } = state;
      throw new Error(`Canonical document did not reach the DOM. ${JSON.stringify({ ...diagnostics, editorPresent: rendered !== undefined, editorMatches: rendered === value })}`);
    }
    await delay(250);
  }
}

async function edit(page, value) {
  await note(page).fill(value);
  await note(page).blur();
  await page.getByText("Draft saved locally", { exact: true }).waitFor();
}

async function queue(page, workspaceId, ownerDatabase) {
  return page.evaluate(async ({ id, ownerDatabase: requested }) => {
    const metadata = (await indexedDB.databases()).find(({ name }) =>
      requested ? name === requested : name?.startsWith("relaydesk-owner-"));
    if (!metadata) throw new Error("The browser profile has no owner database.");
    const db = await new Promise((resolve, reject) => {
      const opening = indexedDB.open(metadata.name);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const read = db.transaction("outbox").objectStore("outbox").index("workspaceId").getAll(id);
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
    } finally {
      db.close();
    }
  }, { id: workspaceId, ownerDatabase });
}

async function waitForQueuedDocument(page, workspaceId, status, body) {
  let latest;
  const deadline = Date.now() + 75_000;
  while (Date.now() < deadline) {
    latest = (await queue(page, workspaceId)).find((row) => row.entityType === "document" && row.mutation.payload.body === body);
    if (latest?.status === status) return latest;
    await page.waitForTimeout(250);
  }
  throw new Error(`The document intent did not reach ${status}. Actual status: ${latest?.status ?? "absent"}.`);
}

function deferred() {
  let resolve;
  const promise = new Promise((ready) => { resolve = ready; });
  return { promise, resolve };
}

async function rateLimitedReadback(a, b, deviceA, deviceB, workspaceId) {
  const mine = "Device A's candidate for the review";
  const theirs = "A separately committed draft on device B";
  await synchronized(a);
  await synchronized(b);
  await deviceA.setOffline(true);
  await deviceB.setOffline(true);
  await edit(a, mine);
  await edit(b, theirs);
  await deviceB.setOffline(false);
  await synchronized(b);
  const before = await readbackState(b, workspaceId);
  assert.equal(before.body, theirs);
  await deviceA.setOffline(false);
  await a.bringToFront();
  await waitForQueuedDocument(a, workspaceId, "conflict", mine);
  await a.getByRole("link", { name: "Sync Center" }).click();
  await a.getByRole("link", { name: "Review conflicts" }).click();
  const operational = a.getByRole("link", { name: "Review operational conflict", exact: true });
  await operational.waitFor();
  const operationalUrl = await operational.getAttribute("href");
  const operationalEntry = (await queue(a, workspaceId)).find((row) => row.entityType === "operational" && row.status === "conflict");
  assert.ok(operationalEntry, "The unrelated operational conflict must be durable before resolution.");
  await a.getByRole("link", { name: "Review document conflict", exact: true }).click();
  await a.getByRole("button", { name: "Use Mine", exact: true }).click();

  const retrySeconds = 5;
  const sessionPath = "**/api/v1/auth/me";
  const attempts = [];
  const rejected = b.waitForResponse((reply) => reply.url().endsWith("/api/v1/auth/me") && reply.status() === 429);
  await deviceB.route(sessionPath, async (route) => {
    if (!route.request().headers()["x-relaydesk-expected-session"]) return route.continue();
    attempts.push(Date.now());
    if (attempts.length !== 1) return route.continue();
    return route.fulfill({
      status: 429,
      headers: { "Retry-After": String(retrySeconds) },
      json: { error: { code: "RATE_LIMITED", message: "Too many account requests.", requestId: "readback-rate-limit",
        details: { retryAfterSeconds: retrySeconds } } },
    });
  });
  try {
    await b.bringToFront();
    await rejected;
    const retryDeadline = attempts[0] + retrySeconds * 1_000;
    let deferredState;
    while (Date.now() < retryDeadline) {
      const state = await readbackState(b, workspaceId);
      if (state.retryAt) {
        deferredState = state;
        break;
      }
      await delay(50);
    }
    assert.ok(deferredState?.retryAt >= retryDeadline, "The native worker must persist the advertised retry bound.");
    const acknowledged = a.waitForResponse((reply) => reply.url().endsWith("/resolve") && reply.request().method() === "POST");
    await a.getByRole("button", { name: "Confirm Use Mine", exact: true }).click();
    const response = await acknowledged;
    assert.equal(response.status(), 200);
    const { data } = await response.json();
    const committed = data.changes.find((entry) => entry.entityType === "document" && entry.operation === "upsert");
    assert.equal(committed?.projection.state.body, mine);
    assert.ok(BigInt(committed.revision) > BigInt(before.revision));
    await a.getByText("This conflict is resolved.", { exact: true }).waitFor();
    assert.ok((await queue(a, workspaceId)).some((entry) => entry.mutationId === operationalEntry.mutationId && entry.status === "conflict"));
    await a.goto(new URL(operationalUrl, home).toString());
    await a.getByRole("heading", { name: "Review operational conflict", exact: true }).waitFor();
    assert.equal(await a.getByText("This conflict is resolved.", { exact: true }).count(), 0);

    const after = await verifyDocumentReadback(b, workspaceId, mine);
    assert.equal(after.revision, committed.revision);
    assert.ok(BigInt(after.lastSequence) >= BigInt(data.changes.at(-1).sequence));
    assert.ok(after.outbox.every(({ entityType }) => entityType !== "document"));
    assert.ok(attempts[1] >= deferredState.retryAt, "No scoped session retry may precede the persisted deadline.");
    console.log(`Verified Retry-After ${retrySeconds}s, scoped session retry after ${attempts[1] - attempts[0]}ms, and document shadow/DOM convergence to revision ${after.revision} while the operational conflict remained open.`);
  } finally {
    await deviceB.unroute(sessionPath);
  }
}

async function verifySessionIsolation(b, deviceB, workspaceId, rateB) {
  const blockedDraft = "Keep this after the session is rejected";
  await rateB.wait();
  await synchronized(b);
  const oldDatabase = await b.evaluate(async () => (await indexedDB.databases()).find(({ name }) => name?.startsWith("relaydesk-owner-"))?.name);
  const previousSession = await b.evaluate(async () => {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch("/api/v1/auth/me", { cache: "no-store" });
      const retryAfter = Number(response.headers.get("retry-after"));
      if (response.status === 429 && attempt < 2 && retryAfter > 0 && retryAfter <= 60) {
        await new Promise((resolve) => setTimeout(resolve, Math.ceil(retryAfter * 1000) + 100));
        continue;
      }
      if (!response.ok) throw new Error(`Expected current session, received HTTP ${response.status}`);
      const { data } = await response.json();
      return { ownerId: data.user.id, sessionInstance: data.sessionInstance };
    }
  });
  await rateB.wait();
  let denied = 0;
  const denial = b.waitForResponse(
    (response) => response.url().endsWith("/api/v1/sync/push") && response.status() === 401,
    { timeout: 75_000 },
  );
  await deviceB.route(pushPath, async (route) => {
    const { mutations } = route.request().postDataJSON();
    if (!mutations.some((mutation) => mutation.payload.body === blockedDraft)) {
      await route.continue();
      return;
    }
    denied += 1;
    await route.fulfill({ status: 401, json: { error: { code: "AUTH_REQUIRED", message: "Session expired.", requestId: "controlled-expiry" } } });
  });
  await edit(b, blockedDraft);
  await denial;
  assert.ok((await queue(b, workspaceId, oldDatabase)).some((row) => row.status === "sealed" && row.mutation.payload.body === blockedDraft));
  await authenticate(b, "register", { email: `other-${randomUUID()}@example.invalid`, password: randomUUID() });
  const wrongScope = await b.evaluate(async ({ ownerId, sessionInstance }) =>
    Promise.all(["me", "csrf"].map(async (endpoint) => {
      const response = await fetch(`/api/v1/auth/${endpoint}`, {
        headers: { "x-relaydesk-expected-owner": ownerId, "x-relaydesk-expected-session": sessionInstance },
      });
      return response.status;
    })), previousSession);
  assert.deepEqual(wrongScope, [403, 403]);
  const nextOwnerPulled = b.waitForResponse(
    (response) => response.url().includes("/api/v1/sync/pull") && response.ok(),
    { timeout: 75_000 },
  );
  await nextOwnerPulled;
  assert.equal(denied, 1);
  assert.ok((await queue(b, workspaceId, oldDatabase)).some((row) => row.mutation.payload.body === blockedDraft));
  await deviceB.unroute(pushPath);
  console.log("Verified 401 preserves the exact sealed work and account switch prevents cross-account upload.");
}

async function verify() {
  const deviceA = await profile();
  const deviceB = await profile();
  const rateA = observeRateWindow(deviceA);
  const rateB = observeRateWindow(deviceB);
  const a = await deviceA.newPage();
  const b = await deviceB.newPage();
  await authenticate(a, "register");
  await a.getByLabel("Name", { exact: true }).fill("Synchronizing checkout");
  await a.getByLabel("Objective").fill("Prove continuity in independent browser profiles");
  await a.getByRole("button", { name: "Create workspace" }).click();
  await a.waitForURL("**/app/w/*");
  const workspace = a.url();
  const workspaceId = workspace.split("/").at(-1);
  await a.getByRole("button", { name: "Prepare offline" }).click();
  await a.getByText("Offline ready", { exact: true }).waitFor();
  await edit(a, baseline);
  await authenticate(b, "login");
  await b.goto(workspace);
  await b.getByRole("button", { name: "Prepare offline" }).click();
  await b.getByText("Offline ready", { exact: true }).waitFor();
  await showsNote(b, baseline);
  if (process.argv.includes("--session-isolation")) {
    await deviceA.close();
    await verifySessionIsolation(b, deviceB, workspaceId, rateB);
    return;
  }
  if (process.argv.includes("--rate-limited-readback")) {
    await rateLimitedReadback(a, b, deviceA, deviceB, workspaceId);
    return;
  }

  await deviceA.setOffline(true);
  await edit(a, offlineEdit);
  await a.reload();
  await showsNote(a, offlineEdit);
  assert.ok((await queue(a, workspaceId)).some((row) => row.mutation.payload.body === offlineEdit));
  const oldView = b.waitForResponse((response) => response.url().includes("/api/v1/sync/pull") && response.ok());
  await oldView;
  assert.equal(await note(b).inputValue(), baseline);
  const reconnectAt = performance.now();
  await deviceA.setOffline(false);
  await showsNote(b, offlineEdit);
  console.log(`Verified reconnect propagation across two browser profiles in ${Math.round(performance.now() - reconnectAt)} ms.`);

  const firstRequest = deferred();
  const release = deferred();
  let transmission;
  let replayed = false;
  let intercepted = 0;
  await deviceA.route(pushPath, async (route) => {
    const body = route.request().postData();
    const input = JSON.parse(body);
    if (!input.mutations.some((mutation) => mutation.payload.body === heldDraft)) {
      await route.continue();
      return;
    }
    intercepted += 1;
    if (intercepted === 1) {
      transmission = body;
      firstRequest.resolve();
      await release.promise;
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort("failed");
    } else {
      replayed = replayed || transmission === body;
      await route.continue();
    }
  });
  try {
    await edit(a, heldDraft);
    await Promise.race([firstRequest.promise, a.waitForTimeout(18_000).then(() => { throw new Error("The first sealed edit was never sent."); })]);
    await edit(a, descendant);
    const durable = (await queue(a, workspaceId)).filter((row) => row.entityType === "document");
    const first = durable.find((row) => row.mutation.payload.body === heldDraft);
    const later = durable.find((row) => row.mutation.payload.body === descendant);
    assert.equal(first?.status, "sealed");
    assert.equal(later?.dependsOn, first?.mutationId);
    const sameProfile = await deviceA.newPage();
    await sameProfile.goto(workspace);
    await showsNote(sameProfile, descendant);
    assert.equal(intercepted, 1);
    release.resolve();
    await showsNote(b, descendant);
    assert.equal(await note(sameProfile).inputValue(), descendant);
    await sameProfile.close();
  } finally {
    release.resolve();
    await deviceA.unroute(pushPath);
  }
  assert.ok(replayed, "Lost response must retry the exact sealed HTTP request.");
  console.log("Verified byte-identical lost-response replay, a real same-entity successor, and one active worker across two tabs.");

  const interruptedAck = "Database committed before browser acknowledgement failed";
  const ackReplays = [];
  await deviceA.route(pushPath, async (route) => {
    const { mutations } = route.request().postDataJSON();
    if (mutations.some((mutation) => mutation.payload.body === interruptedAck)) ackReplays.push(route.request().postData());
    await route.continue();
  });
  await a.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "receipts") {
        IDBObjectStore.prototype.put = original;
        throw new DOMException("Controlled transaction failure", "QuotaExceededError");
      }
      return original.apply(this, args);
    };
  });
  await edit(a, interruptedAck);
  await a.getByText(/Storage needs attention · [1-9]/).waitFor();
  await waitForQueuedDocument(a, workspaceId, "sealed", interruptedAck);
  await synchronized(a);
  await showsNote(b, interruptedAck);
  assert.equal(ackReplays.length, 2);
  assert.equal(ackReplays[0], ackReplays[1]);
  await deviceA.unroute(pushPath);
  console.log("Verified real IndexedDB acknowledgement rollback and exact replay through the client worker.");

  const transientDraft = "Durable through throttling and service failure";
  const attempts = [];
  await deviceA.route(pushPath, async (route) => {
    const { mutations } = route.request().postDataJSON();
    if (!mutations.some((mutation) => mutation.payload.body === transientDraft)) {
      await route.continue();
      return;
    }
    attempts.push(performance.now());
    if (attempts.length === 1) {
      await route.fulfill({ status: 429, headers: { "Retry-After": "1" }, json: { error: { code: "RATE_LIMITED", message: "Retry after one second.", requestId: "controlled-rate-limit" } } });
    } else if (attempts.length === 2) {
      await route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE", message: "Temporarily unavailable.", requestId: "controlled-outage" } } });
    } else {
      await route.continue();
    }
  });
  await edit(a, transientDraft);
  await showsNote(b, transientDraft);
  assert.equal(attempts.length, 3);
  assert.ok(attempts[1] - attempts[0] >= 975, "The worker must honor Retry-After.");
  assert.ok(attempts[2] - attempts[1] >= 900, "A 503 should back off before replay.");
  await deviceA.unroute(pushPath);

  const reassignedDraft = "Write queued while the sync lease changes during CSRF";
  const csrfWaiting = deferred();
  const finishCsrf = deferred();
  let heldCsrf = false;
  const csrfPath = "**/api/v1/auth/csrf";
  const postTimes = [];
  await deviceA.route(pushPath, async (route) => {
    if (route.request().postDataJSON().mutations.some((change) => change.payload.body === reassignedDraft)) postTimes.push(Date.now());
    await route.continue();
  });
  await deviceA.route(csrfPath, async (route) => {
    if (heldCsrf || !route.request().headers()["x-relaydesk-expected-session"]) {
      await route.continue();
      return;
    }
    heldCsrf = true;
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    csrfWaiting.resolve();
    await finishCsrf.promise;
    await route.fulfill({ response });
  });
  try {
    await edit(a, reassignedDraft);
    await Promise.race([csrfWaiting.promise, a.waitForTimeout(18_000).then(() => { throw new Error("The expected CSRF request was never sent."); })]);
    const successorDeadline = await a.evaluate(async () => {
      const { name } = (await indexedDB.databases()).find(({ name }) => name?.startsWith("relaydesk-owner-"));
      const database = await new Promise((resolve, reject) => {
        const opening = indexedDB.open(name);
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const transaction = database.transaction("syncLeases", "readwrite");
          const store = transaction.objectStore("syncLeases");
          const deadline = Date.now() + 2_200;
          const reading = store.get("sync");
          reading.onsuccess = () => {
            if (!reading.result) { transaction.abort(); return; }
            store.put({ ...reading.result, leaseId: crypto.randomUUID(), expiresAt: deadline });
          };
          transaction.oncomplete = () => resolve(deadline);
          transaction.onabort = () => reject(new Error("No active lease to replace."));
        });
      } finally {
        database.close();
      }
    });
    finishCsrf.resolve();
    await showsNote(b, reassignedDraft);
    assert.equal(postTimes.length, 1);
    assert.ok(postTimes[0] >= successorDeadline, "The replaced worker must not issue a mutation POST.");
  } finally {
    finishCsrf.resolve();
    await deviceA.unroute(csrfPath);
    await deviceA.unroute(pushPath);
  }
  console.log("Verified the old worker cannot send after a native lease replacement during CSRF.");

  await a.getByRole("link", { name: "Open Studio" }).click();
  await a.getByRole("button", { name: "Investigation notes" }).click();
  await synchronized(a);
  const oversizedArchiveBuffer = "😀".repeat(4097);
  await note(a).fill(oversizedArchiveBuffer);
  await a.getByRole("alert").filter({ hasText: "The draft exceeds 16 KiB" }).waitFor();
  async function confirmWorkspaceStatus(operation, expectedStatus) {
    await b.bringToFront();
    const summary = b.getByText(`${operation} workspace`, { exact: true });
    const confirm = b.getByRole("button", { name: `Confirm ${operation.toLowerCase()}`, exact: true });
    if (!(await confirm.isVisible())) await summary.click();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await Promise.all([rateA.wait(), rateB.wait()]);
      let refreshThrottled = false;
      const observeRefresh = (response) => {
        if (response.status() !== 429 || response.request().method() !== "GET") return;
        const path = new URL(response.url()).pathname;
        refreshThrottled ||= path === "/api/v1/auth/me" || path === `/api/v1/workspaces/${workspaceId}` ||
          path === `/api/v1/workspaces/${workspaceId}/resume`;
      };
      b.on("response", observeRefresh);
      try {
        const reply = b.waitForResponse((response) => {
          const path = new URL(response.url()).pathname;
          return (response.request().method() === "POST" && path === `/api/v1/workspaces/${workspaceId}/${operation.toLowerCase()}`)
            || (response.status() === 429 && path === "/api/v1/auth/csrf");
        });
        await confirm.click();
        const response = await reply;
        if (response.status() === 429 && attempt === 0) {
          await b.getByRole("alert").filter({ hasText: /workspace could not be updated/ }).waitFor();
          continue;
        }
        assert.equal(response.status(), 200, `${operation} must succeed on the server`);
        const status = b.locator(`[data-status="${expectedStatus}"]`);
        try {
          await status.waitFor();
        } catch (error) {
          if (!refreshThrottled) throw error;
          // The server already committed the action. Retry only the throttled read.
          await rateB.navigate(b, workspace, status);
        }
        return;
      } finally {
        b.off("response", observeRefresh);
      }
    }
  }
  await confirmWorkspaceStatus("Archive", "archived");
  await a.bringToFront();
  await a.getByText("Archived workspace · read only", { exact: true }).waitFor({ timeout: 75_000 });
  assert.equal(await note(a).evaluate((element) => element.readOnly), true);
  assert.equal(await note(a).inputValue(), oversizedArchiveBuffer);
  await confirmWorkspaceStatus("Restore", "active");
  await a.bringToFront();
  await a.waitForFunction(() => document.getElementById("document-editor")?.readOnly === false, undefined, { timeout: 75_000 });
  await edit(a, reassignedDraft);
  await synchronized(a);
  await a.goto(workspace);
  console.log("Verified a remote archive makes the open Studio read-only while preserving a volatile editor buffer.");

  await deviceA.setOffline(true);
  await deviceB.setOffline(true);
  await edit(a, "Local draft from device A");
  await edit(b, "Committed draft from device B");
  const bAck = b.waitForResponse(async (response) => {
    if (!response.url().endsWith("/api/v1/sync/push") || !response.ok()) return false;
    return (await response.json()).data.results.some(({ result }) => result.outcome === "applied" &&
      result.changes.some(({ projection }) => projection?.state?.body === "Committed draft from device B"));
  }, { timeout: 75_000 });
  await b.bringToFront();
  await deviceB.setOffline(false);
  await bAck;
  await deviceA.setOffline(false);
  await a.bringToFront();
  await a.getByRole("link", { name: "Sync Center" }).click();
  await a.getByRole("heading", { name: "Sync Center" }).waitFor();
  await a.getByText(/Changes need review|Needs attention/).first().waitFor({ timeout: 75_000 });
  const conflict = await waitForQueuedDocument(a, workspaceId, "conflict", "Local draft from device A");
  assert.equal(conflict?.mutation.payload.body, "Local draft from device A");
  assert.equal(await note(b).inputValue(), "Committed draft from device B");
  await rateA.navigate(a, workspace, note(a));
  await showsNote(a, "Local draft from device A");
  console.log("Verified 429/503 backoff and incompatible cross-device drafts preserved on each device.");

  if (process.argv.includes("--conflicts")) {
    function acknowledgedText(page, body) {
      return page.waitForResponse(async (response) => {
        if (!response.url().endsWith("/api/v1/sync/push") || !response.ok()) return false;
        return (await response.json()).data.results.some(({ result }) => result.outcome === "applied" &&
          result.changes.some(({ projection }) => projection?.state?.body === body));
      }, { timeout: 75_000 });
    }
    async function settledDocument(page, body) {
      for (let attempt = 0; attempt < 90; attempt += 1) {
        if (!(await queue(page, workspaceId)).some((row) => row.entityType === "document" &&
          row.mutation.payload.body === body)) return;
        await page.waitForTimeout(150);
      }
      throw new Error("The acknowledged document is still in the browser outbox.");
    }
    async function openConflict() {
      await Promise.all([rateA.wait(), rateB.wait()]);
      await a.getByRole("link", { name: "Sync Center" }).click();
      await a.getByRole("link", { name: "Review conflicts" }).click();
      await a.getByRole("link", { name: "Review document conflict", exact: true }).first().click();
      await a.getByRole("heading", { name: "Review document conflict" }).waitFor();
    }
    async function conflictPair(mine, theirs) {
      await Promise.all([rateA.wait(), rateB.wait()]);
      await rateA.navigate(a, workspace, note(a));
      const base = await note(a).inputValue();
      await b.bringToFront();
      await rateB.navigate(b, workspace, note(b));
      await showsNote(b, base);
      await deviceA.setOffline(true);
      await deviceB.setOffline(true);
      await edit(a, mine);
      await edit(b, theirs);
      assert.ok((await queue(b, workspaceId)).some((row) => row.entityType === "document" && row.mutation.payload.body === theirs));
      const committed = acknowledgedText(b, theirs);
      await b.bringToFront();
      await deviceB.setOffline(false);
      await committed.catch(async (error) => {
        const entry = (await queue(b, workspaceId)).find((row) => row.entityType === "document" && row.mutation.payload.body === theirs);
        const view = await b.getByRole("region", { name: "Offline readiness" }).allTextContents();
        throw new Error(`Device B did not acknowledge the competing draft. Outbox: ${entry?.status ?? "absent"}. ${view.join(" / ")}`, { cause: error });
      });
      await settledDocument(b, theirs);
      await deviceA.setOffline(false);
      await a.bringToFront();
      await waitForQueuedDocument(a, workspaceId, "conflict", mine);
      await openConflict();
    }
    async function choose(label) {
      await Promise.all([rateA.wait(), rateB.wait()]);
      await a.getByRole("button", { name: label, exact: true }).click();
      await a.getByRole("button", { name: `Confirm ${label}`, exact: true }).click();
    }

    await openConflict();
    await a.getByRole("heading", { name: "Base from client" }).waitFor();
    await a.getByText("Unverified reference value").waitFor();
    await a.getByText("Local draft from device A", { exact: true }).waitFor();
    const advanced = "Server updated after the conflict review opened";
    const advancedAck = acknowledgedText(b, advanced);
    await edit(b, advanced);
    await advancedAck;
    await settledDocument(b, advanced);
    await choose("Keep Server");
    await a.getByText(/The server value changed/).waitFor();
    await a.getByText(advanced, { exact: true }).waitFor();
    assert.equal(await a.getByRole("button", { name: "Confirm Keep Server", exact: true }).count(), 0);
    await choose("Keep Server");
    await a.getByText("This conflict is resolved.", { exact: true }).waitFor();
    await rateA.navigate(a, workspace, note(a));
    await showsNote(a, advanced);

    const chosen = "Preserve device A’s explicitly selected draft";
    await conflictPair(chosen, "An independent device B candidate");
    const resolutionPath = "**/api/v1/sync/conflicts/*/resolve";
    const resolutionBodies = [];
    await deviceA.route(resolutionPath, async (route) => {
      resolutionBodies.push(route.request().postData());
      if (resolutionBodies.length === 1) {
        const committed = await route.fetch();
        assert.equal(committed.status(), 200);
        await route.abort("failed");
      } else {
        await route.continue();
      }
    });
    await choose("Use Mine");
    await a.getByRole("button", { name: "Retry saved resolution" }).click();
    await a.getByText("This conflict is resolved.", { exact: true }).waitFor();
    await deviceA.unroute(resolutionPath);
    assert.equal(resolutionBodies.length, 2);
    assert.equal(resolutionBodies[0], resolutionBodies[1]);
    await verifyDocumentReadback(b, workspaceId, chosen);

    const markup = "Keep <strong>this markup</strong> as plain text";
    await conflictPair(markup, "A separate server candidate for manual merge");
    await a.getByText(markup, { exact: true }).waitFor();
    assert.equal(await a.locator("strong").filter({ hasText: "this markup" }).count(), 0);
    await a.getByRole("button", { name: "Manual merge", exact: true }).click();
    const merged = "An explicitly reviewed merge of both drafts";
    await a.getByLabel("Merged document", { exact: true }).fill(merged);
    await a.getByRole("button", { name: "Confirm Manual merge", exact: true }).click();
    await a.getByText("This conflict is resolved.", { exact: true }).waitFor();
    await verifyDocumentReadback(b, workspaceId, merged);
    await rateA.navigate(a, workspace, note(a));
    await showsNote(a, merged);
    console.log("Verified browser Keep Server, stale review and reconfirmation, exact Use Mine retry, literal text, manual merge, and two-profile convergence.");

    const archivedCopy = "Keep this candidate when the workspace is archived";
    await conflictPair(archivedCopy, "Competing text before archive");
    await confirmWorkspaceStatus("Archive", "archived");
    await a.reload();
    await a.getByText(/This workspace is archived/).waitFor();
    await a.getByRole("button", { name: "Select local copy" }).click();
    assert.equal(await a.evaluate(() => getSelection()?.toString()), archivedCopy);
    assert.equal(await a.getByRole("button", { name: "Use Mine", exact: true }).count(), 0);
    assert.equal(await a.getByRole("button", { name: "Manual merge", exact: true }).count(), 0);
    await choose("Keep Server");
    await a.getByText("This conflict is resolved.", { exact: true }).waitFor();
    await confirmWorkspaceStatus("Restore", "active");
    await b.waitForFunction(() => document.getElementById("document-editor")?.readOnly === false);
    console.log("Verified an archived conflict exposes its local copy without offering mutation or resurrecting the workspace.");
  }

  await verifySessionIsolation(b, deviceB, workspaceId, rateB);
}

try {
  await verify();
} finally {
  await browser.close();
}
