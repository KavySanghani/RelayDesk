import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium, expect } from "@playwright/test";

const origin = "http://127.0.0.1:18121";
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined),
  headless: true,
});
const email = `release-${randomUUID()}@example.invalid`;
const password = randomUUID();
const count = 100;
const viewport = { width: 1440, height: 960 };
const baseline = "A".repeat(16 * 1024);
const note = (page) => page.locator("#document-editor");
const ready = (page, name) => page.getByRole("region", { name: "Offline readiness" }).getByText(name, { exact: true });
const synced = (page) => ready(page, "Synced on this device · 0 pending changes").waitFor({ timeout: 45_000 });

async function signIn(page, route) {
  await page.goto(`${origin}/${route}`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: route === "register" ? "Create account" : "Sign in", exact: true }).click();
  await page.waitForURL("**/app");
}

async function captureDb(page) {
  await page.evaluate(async () => {
    const open = (name) => new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const identities = await open("relaydesk-device");
    const device = await new Promise((resolve, reject) => {
      const request = identities.transaction("identity").objectStore("identity").get("device");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).finally(() => identities.close());
    if (!device.activeOwnerId) throw new Error("The active fixture owner is missing.");
    window.releaseBenchmarkDatabase = await open(`relaydesk-owner-${device.activeOwnerId}`);
  });
}

async function committedLocally(page, workspaceId, value) {
  await expect.poll(async () => {
    return await page.evaluate((id) => new Promise((resolve, reject) => {
      const db = window.releaseBenchmarkDatabase;
      const transaction = db.transaction("projectedEntities", "readonly");
      const read = transaction.objectStore("projectedEntities").get(["document", id]);
      transaction.oncomplete = () => resolve(read.result?.entity?.state?.body);
      transaction.onabort = () => reject(transaction.error);
    }), workspaceId);
  }, { timeout: 5_000, intervals: [10, 20, 40] }).toBe(value);
}

async function readLocalVersions(page, workspaceId) {
  return page.evaluate((id) => new Promise((resolve, reject) => {
    const db = window.releaseBenchmarkDatabase;
    const transaction = db.transaction(["outbox", "projectedEntities"], "readonly");
    const queue = transaction.objectStore("outbox").index("workspaceId").getAll(id);
    const projected = transaction.objectStore("projectedEntities").get(["document", id]);
    transaction.oncomplete = () => resolve({
      intents: queue.result.map(({ localSeq, status, entityType, mutation }) =>
        ({ localSeq, status, entityType, baseRevision: mutation.baseRevision, body: mutation.payload.body?.slice(-35) })),
      body: projected.result?.entity?.state?.body?.slice(-35),
    });
    transaction.onabort = () => reject(transaction.error);
  }), workspaceId);
}

function percentile(samples, value) {
  const sorted = [...samples].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(samples.length * value) - 1].toFixed(1));
}

try {
  const source = await browser.newContext({ viewport });
  const peer = await browser.newContext({ viewport });
  await source.addInitScript(() => {
    window.releaseLargestPaint = 0;
    new PerformanceObserver((entries) => {
      const latest = entries.getEntries().at(-1);
      if (latest) window.releaseLargestPaint = latest.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  });
  const a = await source.newPage();
  const b = await peer.newPage();
  await signIn(a, "register");
  const workspaces = [];
  for (let index = 1; index <= 3; index += 1) {
    await a.getByLabel("Name", { exact: true }).fill(`Local release benchmark ${index}`);
    await a.getByLabel("Objective", { exact: true }).fill("Measure recovery using synthetic local notes.");
    await a.getByRole("button", { name: "Create workspace", exact: true }).click();
    await a.waitForURL("**/app/w/*");
    workspaces.push(a.url());
    if (index < 3) await a.getByRole("link", { name: "Workspaces", exact: true }).click();
  }
  const workspace = workspaces.at(-1);
  const workspaceId = new URL(workspace).pathname.split("/").at(-1);
  await a.goto(`${workspace}/studio`);
  await a.getByRole("heading", { name: "Investigation & Decision Studio" }).waitFor();
  await a.locator(".recharts-surface").first().waitFor();
  await a.waitForFunction(() => window.releaseLargestPaint > 0);
  await a.waitForTimeout(1_000);
  const lcpMs = await a.evaluate(() => window.releaseLargestPaint);
  assert.equal(await a.getByLabel("Chart", { exact: true }).locator('option:not([value=""])').count(), 3);
  await a.goto(workspace);
  await a.getByRole("button", { name: "Prepare offline" }).click();
  await ready(a, "Offline ready").waitFor();
  await note(a).fill(baseline);
  await note(a).blur();
  await captureDb(a);
  await committedLocally(a, workspaceId, baseline);
  await synced(a);
  await b.bringToFront();
  await signIn(b, "login");
  await b.goto(workspace);
  await expect(note(b)).toHaveValue(baseline);

  await a.bringToFront();
  await source.setOffline(true);
  const writeTimes = [];
  let finalBody;
  for (let index = 1; index <= count; index += 1) {
    finalBody = `Synthetic offline edit ${index}`;
    const start = performance.now();
    await note(a).fill(finalBody);
    await note(a).blur();
    await committedLocally(a, workspaceId, finalBody);
    writeTimes.push(performance.now() - start);
  }
  const beforeRefresh = await readLocalVersions(a, workspaceId);
  const durableIntents = beforeRefresh.intents.length;
  assert.equal(beforeRefresh.body, finalBody);
  assert.ok(durableIntents > 0 && durableIntents <= count + 1);
  console.log(JSON.stringify({ measuredBeforeRefresh: { lcpMs, logicalEdits: count, durableIntents,
    localCommitP50Ms: percentile(writeTimes, 0.5), localCommitP95Ms: percentile(writeTimes, 0.95) } }));
  await expect(note(b)).toHaveValue(baseline);
  await a.evaluate(() => window.releaseBenchmarkDatabase.close());
  await a.reload();
  await expect(note(a)).toHaveValue(finalBody).catch(async (error) => {
    await captureDb(a);
    console.error(JSON.stringify({ beforeRefresh, afterRefresh: await readLocalVersions(a, workspaceId),
      rendered: (await note(a).inputValue()).slice(-35) }));
    throw error;
  });

  const reconnected = performance.now();
  await source.setOffline(false);
  await synced(a);
  const drainMs = performance.now() - reconnected;
  await b.bringToFront();
  await expect(note(b)).toHaveValue(finalBody, { timeout: 20_000 });
  const propagationMs = performance.now() - reconnected;
  const targets = { lcp: lcpMs <= 2500, drain: drainMs <= 15_000, propagation: propagationMs <= 5_000 };
  console.log(JSON.stringify({
    chromium: browser.version(), viewport, network: "unthrottled loopback", workspaces: workspaces.length,
    chartsPerWorkspace: 3, baselineBytes: Buffer.byteLength(baseline), logicalEdits: count, durableIntents,
    localCommitP50Ms: percentile(writeTimes, 0.5), localCommitP95Ms: percentile(writeTimes, 0.95),
    studioLcpMs: Number(lcpMs.toFixed(1)), drainMs: Number(drainMs.toFixed(1)),
    propagationMs: Number(propagationMs.toFixed(1)),
    targets,
  }, null, 2));
  const missed = Object.entries(targets).filter(([, passed]) => !passed).map(([name]) => name);
  assert.deepEqual(missed, [], "Mandatory browser performance targets missed");
} finally {
  await browser.close();
}
