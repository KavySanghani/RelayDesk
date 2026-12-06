import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";

const cloud = process.argv.includes("--cloud");
const origin = cloud ? "https://app.relaydesk-demo.dynv6.net" : "http://127.0.0.1:18121";
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined),
  ...(cloud && process.env.RELAYDESK_CLOUD_SOCKS === "1" ? { proxy: { server: "socks5://127.0.0.1:18180" } } : {}),
});
const email = `walkthrough-${randomUUID()}@example.invalid`;
const password = randomUUID();
const title = "Checkout latency after interruption";
const offlineNote = "Recovered this checkout investigation after an offline refresh.";
const shotDir = process.env.RELAYDESK_VISUAL_DIR;
const button = (page, name) => page.getByRole("button", { name, exact: true });
const link = (page, name) => page.getByRole("link", { name, exact: true });
const inspector = (page) => page.getByRole("region", { name: "Recovery Inspector" });

async function screenshot(page, name) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (!shotDir) return;
  await mkdir(shotDir, { recursive: true });
  await page.screenshot({ path: join(shotDir, `${name}.png`), fullPage: true, animations: "disabled" });
}

async function identify(page, action, account = { email, password }) {
  await page.getByLabel("Email", { exact: true }).fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await button(page, action).click();
}

try {
  const aContext = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const bContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const a = await aContext.newPage();
  const b = await bContext.newPage();
  await a.goto(origin);
  await screenshot(a, "desktop-landing");
  await link(a, "Try live demo").click();
  await expect(a.getByRole("heading", { name: "Try the live recovery demo" })).toBeVisible();
  await link(a, "Create an account").click();
  await identify(a, "Create account");
  await a.waitForURL("**/app?demo=1");
  if (cloud) {
    const cookie = (await aContext.cookies(origin)).find(({ name }) => name === "__Host-relaydesk-session");
    assert.ok(cookie?.secure && cookie.httpOnly && cookie.sameSite === "Lax" && cookie.path === "/");
    const result = await a.request.get(`${origin}/api/v1/auth/me`);
    assert.equal(result.status(), 200);
    assert.match(result.headers()["cache-control"], /no-store/);
    const missingCsrf = await a.request.post(`${origin}/api/v1/workspaces`, {
      headers: { Origin: origin }, data: { name: "Expected CSRF denial", objective: "This request should be refused." },
    });
    assert.equal(missingCsrf.status(), 403);
  }
  await screenshot(a, "desktop-demo-dashboard");
  await button(a, "Create demo workspace").click();
  await a.waitForURL("**/app/w/*");
  const workspace = a.url();
  await a.getByText("Live demo walkthrough", { exact: true }).click();
  await expect(a.getByText(/See what came back/)).toBeVisible();
  await link(a, "Continue · Open Studio").click();
  const studio = a.url().endsWith("/studio") ? a.url() : `${workspace}/studio`;
  await a.getByLabel("Chart", { exact: true }).selectOption({ label: "P95 latency" });
  await a.getByLabel("Chart title", { exact: true }).fill(title);
  await a.getByLabel("Chart title", { exact: true }).blur();
  await button(a, "Prepare offline").click();
  await a.getByText("Offline ready", { exact: true }).waitFor();
  await a.getByText("Synced on this device · 0 pending changes", { exact: true }).waitFor();
  await aContext.setOffline(true);
  await button(a, "Investigation notes").click();
  await a.locator("#document-editor").fill(offlineNote);
  await a.locator("#document-editor").blur();
  await a.getByText("Draft saved locally", { exact: true }).waitFor();
  await a.reload();
  if (!await a.locator("#document-editor").isVisible()) await button(a, "Investigation notes").click();
  await expect(a.locator("#document-editor")).toHaveValue(offlineNote);
  await aContext.setOffline(false);
  await a.getByText("Synced on this device · 0 pending changes", { exact: true }).waitFor();
  await b.goto(origin);
  await screenshot(b, "mobile-landing");
  await b.goto(`${origin}/login?demo=1`);
  await identify(b, "Sign in");
  await b.waitForURL("**/app?demo=1");
  await link(b, "Open demo workspace").click();
  await b.waitForURL(`${workspace}/resume`);
  await screenshot(b, "mobile-resume");
  assert.equal(new URL(b.url()).pathname, `${new URL(workspace).pathname}/resume`);
  await b.goto(studio);
  await inspector(b).getByText(/Last verified on this device/).waitFor();
  await inspector(b).getByText("Field readback", { exact: true }).click();
  for (const key of ["chart.style.title", "editor.body"]) {
    await expect(inspector(b).locator(`[data-field="${key}"]`)).toHaveAttribute("data-result", "exact");
  }
  await screenshot(b, "mobile-recovery-inspector");
  await button(b, "Evidence charts").click();
  await expect(b.getByLabel("Chart title", { exact: true })).toHaveValue(title);
  await button(b, "Investigation notes").click();
  await expect(b.locator("#document-editor")).toHaveValue(offlineNote);
  console.log("Verified authenticated demo creation and reopening, chart edits, offline draft recovery, sync, and exact second-profile Inspector readback.");
  if (cloud) {
    await bContext.close();
    const reviewer = { email: `cloud-review-${randomUUID()}@example.invalid`, password: randomUUID() };
    const reviewContext = await browser.newContext();
    const review = await reviewContext.newPage();
    await review.goto(`${origin}/register`);
    await identify(review, "Create account", reviewer);
    await review.waitForURL("**/app");
    const reviewUrl = `${origin}/review/${new URL(workspace).pathname.split("/").at(-1)}`;
    const denied = review.getByText("Access to this shared workspace is unavailable.", { exact: true });
    await review.goto(reviewUrl);
    await expect(denied).toBeVisible();
    await a.goto(workspace);
    await a.getByText("Share workspace", { exact: true }).click();
    await a.getByLabel("Existing account email", { exact: true }).fill(reviewer.email);
    await button(a, "Grant reviewer access").click();
    const revoke = button(a, `Revoke reviewer access for ${reviewer.email}`);
    await expect(revoke).toBeVisible();
    await review.reload();
    await expect(review.getByText(/Reviewer view · Read only/)).toBeVisible();
    await expect(review.getByText(offlineNote, { exact: true })).toBeVisible();
    await expect(review.locator("input, textarea, select")).toHaveCount(0);
    await revoke.click();
    await expect(revoke).toHaveCount(0);
    await review.reload();
    await expect(denied).toBeVisible();
    console.log("Verified secure owner cookie, private cache policy, CSRF rejection, and reviewer grant, read-only access, and revocation.");
  }
} finally {
  await browser.close();
}
