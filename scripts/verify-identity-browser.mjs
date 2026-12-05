import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const base = `http://127.0.0.1:${process.env.RELAYDESK_PORT ?? 18086}`;
  await page.goto(`${base}/register`);
  await page.getByLabel("Email").fill(`browser-${randomUUID()}@example.invalid`);
  await page.getByLabel("Password").fill(randomUUID());
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/app");
  await page.getByLabel("Name", { exact: true }).fill("Browser workspace");
  await page.getByLabel("Objective").fill("Verify real browser continuity setup");
  await page.getByRole("button", { name: "Create workspace", exact: true }).click();
  await page.waitForURL("**/app/w/*");
  await page.getByRole("heading", { name: "Browser workspace" }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "Browser workspace" }).waitFor();
  assert.match(page.url(), /\/app\/w\//);

  const nextTab = await context.newPage();
  await nextTab.goto(`${base}/register`);
  await nextTab.getByLabel("Email").fill(`browser-${randomUUID()}@example.invalid`);
  await nextTab.getByLabel("Password").fill(randomUUID());
  await nextTab.getByRole("button", { name: "Create account" }).click();
  await nextTab.waitForURL("**/app");
  await page.getByRole("link", { name: "Your session changed. Reopen workspaces." }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByRole("heading", { name: "Browser workspace" }).count(), 0);
  console.log("Browser signup, workspace creation, authenticated reload, and cross-tab account fencing passed.");
} finally {
  await browser.close();
}
