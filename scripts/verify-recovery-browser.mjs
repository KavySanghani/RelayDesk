import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const browser = await chromium.launch({ executablePath, headless: true });
const home = "http://127.0.0.1:18089";
const resetDraft = "Preserve this draft after uncertain original delivery";

async function localState(page, ownerId) {
  return page.evaluate(async (owner) => {
    const db = await new Promise((resolve, reject) => {
      const opening = indexedDB.open(`relaydesk-owner-${owner}`);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    const read = (store, key) => new Promise((resolve, reject) => {
      const table = db.transaction(store).objectStore(store);
      const request = key ? table.get(key) : table.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const [meta, entries] = await Promise.all([read("meta", "owner"), read("outbox")]);
      return { generation: meta.generation, entries };
    } finally {
      db.close();
    }
  }, ownerId);
}

async function waitForCutover(page, ownerId, generation) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = await localState(page, ownerId);
    if (state.generation !== generation) return state;
    await page.waitForTimeout(100);
  }
  throw new Error("The active generation did not change.");
}

try {
  const context = await browser.newContext();
  context.setDefaultTimeout(18_000);
  const page = await context.newPage();
  await page.goto(`${home}/register`);
  await page.getByLabel("Email").fill(`recovery-${randomUUID()}@example.invalid`);
  await page.getByLabel("Password").fill(randomUUID());
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/app");
  const ownerId = await page.evaluate(async () => (await (await fetch("/api/v1/auth/me")).json()).data.user.id);
  assert.match(ownerId, /^[0-9a-f-]{36}$/);
  await page.getByLabel("Name", { exact: true }).fill("Epoch recovery");
  await page.getByLabel("Objective").fill("Keep offline work through a server reset");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL("**/app/w/*");
  const workspace = page.url();
  await page.getByRole("button", { name: "Prepare offline" }).click();
  await page.getByText("Offline ready", { exact: true }).waitFor();

  const push = "**/api/v1/sync/push";
  let injectedReset = false;
  let originalMutationId;
  let postRecoverySends = 0;
  let recovered = false;
  await context.route(push, async (route) => {
    const mutation = route.request().postDataJSON().mutations.find(({ payload }) => payload.body === resetDraft);
    if (!mutation) {
      await route.continue();
      return;
    }
    if (recovered) postRecoverySends += 1;
    if (injectedReset) {
      await route.continue();
      return;
    }
    injectedReset = true;
    originalMutationId = mutation.mutationId;
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    const receipt = (await committed.json()).data.results.find((item) => item.mutationId === originalMutationId);
    assert.equal(receipt.result.outcome, "applied");
    execFileSync("docker", ["compose", "--project-name", process.env.RELAYDESK_OFFLINE_TEST_PROJECT ?? "relaydesk-m09-check", "exec", "-T", "postgres",
      "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "relaydesk", "-d", "relaydesk", "-c",
      `UPDATE user_sync_counters SET epoch = gen_random_uuid() WHERE owner_id = '${ownerId}'::uuid`],
    { stdio: "ignore" });
    await route.abort("failed");
  });
  await page.locator("#document-editor").fill(resetDraft);
  await page.locator("#document-editor").blur();
  await page.getByText("Draft saved locally", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Sync Center" }).click();
  await page.getByText(/server was reset/i).waitFor({ timeout: 25_000 });
  const before = await localState(page, ownerId);
  const original = before.entries.find((row) => row.mutationId === originalMutationId);
  assert.equal(original.status, "sealed");

  const rebootstrap = "**/api/v1/sync/rebootstrap";
  await context.route(rebootstrap, (route) => route.fulfill({
    status: 200, json: { data: { workspaces: [] }, meta: { requestId: "controlled-invalid-snapshot" } },
  }));
  await page.getByRole("button", { name: "Recover workspace data" }).click();
  await page.getByText(/Recovery could not finish/).waitFor();
  assert.equal((await localState(page, ownerId)).generation, before.generation);
  assert.equal((await localState(page, ownerId)).entries.find((row) => row.mutationId === originalMutationId).seal.canonicalBytes,
    original.seal.canonicalBytes);
  await context.unroute(rebootstrap);
  await page.getByRole("button", { name: "Recover workspace data" }).click();
  const installed = await waitForCutover(page, ownerId, before.generation);
  await page.getByRole("heading", { name: "Preserved edits" }).waitFor({ timeout: 25_000 });
  await page.getByRole("status", { name: "Sync status" }).filter({ hasText: "Changes need review" }).waitFor();
  assert.notEqual(installed.generation, before.generation);
  const held = installed.entries.find((row) => row.mutationId === originalMutationId);
  assert.equal(held.status, "blocked");
  assert.equal(held.recovery.disposition, "epoch-mismatch");
  assert.equal(held.seal.canonicalBytes, original.seal.canonicalBytes);
  recovered = true;
  await page.getByRole("button", { name: "Review document edit" }).click();
  assert.ok((await page.getByLabel("Local draft", { exact: true }).inputValue()).includes(resetDraft));
  assert.equal(await page.getByRole("button", { name: "Queue this reviewed edit as a new request" }).count(), 0);
  await page.goto(workspace);
  assert.equal(await page.locator("#document-editor").inputValue(), resetDraft);
  await page.getByRole("link", { name: "Open Studio" }).click();
  const saved = page.waitForResponse(async (response) => {
    if (!response.url().endsWith("/api/v1/sync/push") || !response.ok()) return false;
    return (await response.json()).data.results.some(({ result }) => result.outcome === "applied" &&
      result.changes.some(({ projection }) => projection?.state?.title === "New baseline chart"));
  });
  await page.getByLabel("Chart title", { exact: true }).fill("New baseline chart");
  await saved;
  assert.equal(postRecoverySends, 0);
  console.log("Verified authentic server epoch rotation, invalid snapshot preservation, atomic browser recovery, immutable old seal, visible local review, and new independent sync.");

  const title = "Review this expired edit after reload";
  let expiredId;
  await context.route(push, async (route) => {
    const { mutations } = route.request().postDataJSON();
    const expired = mutations.find(({ payload }) => payload.title === title);
    if (!expired) { await route.fallback(); return; }
    expiredId ??= expired.mutationId;
    if (expired.mutationId !== expiredId) { await route.fallback(); return; }
    await route.fulfill({
      json: {
        data: { results: mutations.map(({ mutationId }) => ({
          mutationId, result: { outcome: "retryable", code: mutationId === expiredId ? "GRANT_EXPIRED_UNAPPLIED" : "UNAVAILABLE" },
        })) },
        meta: { requestId: "controlled-expired-unapplied" },
      },
    });
  });
  await page.getByLabel("Chart title", { exact: true }).fill(title);
  await page.getByRole("link", { name: "Sync Center" }).click();
  await page.getByText(/A pending request expired/).waitFor();
  await context.route(rebootstrap, (route) => route.fulfill({
    status: 503, json: { error: { code: "UNAVAILABLE", message: "Controlled snapshot outage.", requestId: "controlled-recovery-outage" } },
  }));
  await page.getByRole("button", { name: "Recover workspace data" }).click();
  await page.getByText(/Recovery could not finish/).waitFor();
  const unfinished = await localState(page, ownerId);
  assert.equal(unfinished.entries.find((row) => row.mutationId === expiredId)?.recovery.disposition, "expired-unapplied");
  await page.reload();
  await page.getByRole("button", { name: "Recover workspace data" }).waitFor();
  assert.equal((await localState(page, ownerId)).generation, unfinished.generation);
  await context.unroute(rebootstrap);
  await page.getByRole("button", { name: "Recover workspace data" }).click();
  await waitForCutover(page, ownerId, unfinished.generation);
  await page.getByRole("button", { name: /Recover(?:ing)? workspace data/ }).waitFor({ state: "hidden" });
  await page.getByRole("status", { name: "Sync status" }).filter({ hasText: "Changes need review" }).waitFor();
  await page.getByRole("button", { name: "Review chart edit" }).click();
  assert.ok((await page.getByLabel("Local draft", { exact: true }).inputValue()).includes(title));
  const reissued = page.waitForResponse(async (response) => {
    if (!response.url().endsWith("/api/v1/sync/push") || !response.ok()) return false;
    return (await response.json()).data.results.some(({ mutationId, result }) => mutationId !== expiredId &&
      result.outcome === "applied" && result.changes.some(({ projection }) => projection?.state?.title === title));
  });
  await page.getByRole("button", { name: "Queue this reviewed edit as a new request" }).click();
  await reissued;
  console.log("Verified interrupted same-epoch recovery stays available after reload and reissues only after explicit review.");
} finally {
  await browser.close();
}
