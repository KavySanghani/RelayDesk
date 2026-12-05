import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const browser = await chromium.launch({ executablePath, headless: true });
const home = "http://127.0.0.1:18089";
const note = "Draft retained during disconnected investigation 🛰";

async function register(page) {
  await page.goto(`${home}/register`);
  await page.getByLabel("Email").fill(`offline-${randomUUID()}@example.invalid`);
  await page.getByLabel("Password").fill(randomUUID());
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/app");
}

async function draftQueue(page, workspaceId) {
  return page.evaluate(async (id) => {
    const { name } = (await indexedDB.databases()).find((entry) => entry.name?.startsWith("relaydesk-owner-"));
    const database = await new Promise((resolve, reject) => {
      const opening = indexedDB.open(name);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const reading = database.transaction("outbox").objectStore("outbox").index("workspaceId").getAll(id);
        reading.onsuccess = () => resolve(reading.result);
        reading.onerror = () => reject(reading.error);
      });
    } finally {
      database.close();
    }
  }, workspaceId);
}

try {
  const context = await browser.newContext();
  context.setDefaultTimeout(12_000);
  context.setDefaultNavigationTimeout(20_000);
  await context.route("**/api/v1/sync/push", (route) => route.fulfill({ status: 503 }));
  const page = await context.newPage();
  await register(page);
  await page.getByLabel("Name", { exact: true }).fill("Prepared investigation");
  await page.getByLabel("Objective").fill("Prepare native offline continuity");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL("**/app/w/*");
  const url = page.url();
  await page.getByLabel("Draft notes").waitFor();
  const dataset = "**/api/v1/datasets/1";
  await context.route(dataset, (route) => route.abort());
  await page.getByRole("button", { name: "Prepare offline" }).click();
  await page.getByRole("alert").filter({ hasText: "Preparation could not finish" }).waitFor();
  await page.getByText("Offline setup incomplete", { exact: true }).waitFor();
  await context.unroute(dataset);
  await page.getByRole("button", { name: "Retry preparation" }).click();
  await page.getByText("Offline ready", { exact: true }).waitFor({ timeout: 20_000 });

  await context.setOffline(true);
  await page.getByLabel("Draft notes").fill(note);
  await page.getByLabel("Draft notes").blur();
  await page.getByText("Draft saved locally", { exact: true }).waitFor();
  const pending = await draftQueue(page, url.split("/").at(-1));
  assert.ok(pending.some((entry) => entry.entityType === "document" && entry.mutation.payload.body === note));
  assert.ok(pending.some((entry) => entry.entityType === "operational" && entry.mutation.payload.documentSelection));
  await page.getByText(`Offline · changes saved locally · ${pending.length} pending changes`, { exact: true }).waitFor();
  await page.reload();
  await page.getByLabel("Draft notes").waitFor();
  assert.equal(await page.getByLabel("Draft notes").inputValue(), note);
  const route = await context.newPage();
  await route.goto(`${home}/app`);
  await route.getByRole("link", { name: "Prepared investigation" }).click();
  await route.getByLabel("Draft notes").waitFor();
  assert.equal(await route.getByLabel("Draft notes").inputValue(), note);
  const cached = await route.evaluate(async () => {
    const names = await caches.keys();
    const urls = (await Promise.all(names.map(async (name) => (await (await caches.open(name)).keys()))))
      .flat().map((request) => new URL(request.url).pathname);
    return { controlled: navigator.serviceWorker.controller !== null, urls };
  });
  assert.equal(cached.controlled, true);
  assert.ok(cached.urls.some((url) => url.startsWith("/assets/")));
  assert.ok(cached.urls.every((url) => url === "/" || url === "/index.html" || url.startsWith("/assets/")));

  const fresh = await browser.newContext({ offline: true });
  const noProfile = await fresh.newPage();
  await assert.rejects(() => noProfile.goto(url));
  await fresh.close();

  await context.setOffline(false);
  const protectedWorkspace = `**/api/v1/workspaces/${url.split("/").at(-1)}/resume`;
  await context.route(protectedWorkspace, (request) => request.fulfill({
    status: 401,
    json: { error: { code: "AUTH_REQUIRED", message: "Session unavailable.", requestId: "fixture-denial" } },
  }));
  await route.reload();
  await route.waitForURL("**/login");
  await context.unroute(protectedWorkspace);
  await context.setOffline(true);
  await route.goto(url);
  await route.getByRole("heading", { name: /sign in|could not connect/i }).waitFor();
  assert.equal(await route.getByLabel("Draft notes").count(), 0);

  await context.setOffline(false);
  await route.goto(url);
  await route.getByText("Offline ready", { exact: true }).waitFor();
  const removed = await route.evaluate(async () => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      const request = (await cache.keys()).find((request) => new URL(request.url).pathname.startsWith("/assets/"));
      if (request && await cache.delete(request)) return true;
    }
    return false;
  });
  assert.equal(removed, true);
  await route.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await route.getByText("Offline setup incomplete", { exact: true }).waitFor();
  await route.getByRole("button", { name: "Prepare offline" }).click();
  await route.getByText("Offline ready", { exact: true }).waitFor();

  const other = await context.newPage();
  await register(other);
  await context.setOffline(true);
  await other.goto(url);
  await other.getByRole("heading", { name: /sign in|could not connect/i }).waitFor();
  assert.equal(await other.getByLabel("Draft notes").count(), 0);
  assert.equal(await other.getByRole("heading", { name: "Prepared investigation" }).count(), 0);
  console.log("Verified production service worker, blocked dependencies, offline refresh and routing, durable notes, public-only cache, explicit authorization denial, and account isolation.");
} finally {
  await browser.close();
}
