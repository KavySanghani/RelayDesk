import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect, firefox, webkit } from "@playwright/test";
import { observeRateWindow } from "./browser-rate-window.mjs";

const home = `http://127.0.0.1:${Number(process.env.RELAYDESK_PORT ?? 18089)}`;
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const output = process.env.RELAYDESK_VISUAL_DIR
  ? resolve(process.env.RELAYDESK_VISUAL_DIR)
  : await mkdtemp(join(existsSync("/private/tmp") ? "/private/tmp" : tmpdir(), "relaydesk-m20-"));
await mkdir(output, { recursive: true });
console.log(`Visual evidence directory ${output}`);

const desktop = { width: 1440, height: 960 };
const tablet = { width: 820, height: 920 };
const mobile = { width: 390, height: 844 };
const workspaceName = "Checkout retry investigation";
const objective = "Compare mitigation options for the synthetic checkout incident.";
const recommendation = "Roll back the retry limit";
const localNote = "Local draft proposes a targeted reduction in checkout retries.";
const serverNote = "Device B observed retry spikes during checkout fallback.";
const checks = [];
const screenshots = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
const link = (page, name) => page.getByRole("link", { name, exact: true });
const label = (page, name) => page.getByLabel(name, { exact: true });
const region = (page, name) => page.getByRole("region", { name, exact: true });
const inspector = (page) => region(page, "Recovery Inspector");
const readiness = (page) => region(page, "Offline readiness");
const syncStatus = (page) => label(page, "Sync status");

function record(name, actual, passed) {
  checks.push({ name, actual, passed });
  if (!passed) console.error(`FAIL ${name} ${JSON.stringify(actual)}`);
}

function account(prefix) {
  return {
    email: `${prefix}-${randomUUID().slice(0, 8)}@example.invalid`,
    password: randomUUID(),
  };
}

async function pageFor(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  return page;
}

async function authenticate(page, mode, credentials) {
  await page.goto(`${home}/${mode}`);
  await label(page, "Email").fill(credentials.email);
  await label(page, "Password").fill(credentials.password);
  await button(page, mode === "register" ? "Create account" : "Sign in").click();
  await page.waitForURL("**/app");
}

async function focus(target, name) {
  await target.focus();
  await expect(target).toBeFocused();
  const appearance = await target.evaluate((element) => {
    const css = getComputedStyle(element);
    return {
      focusVisible: element.matches(":focus-visible"),
      outlineStyle: css.outlineStyle,
      outlineWidth: parseFloat(css.outlineWidth),
    };
  });
  record(`Visible focus for ${name}`, appearance,
    appearance.focusVisible && appearance.outlineStyle !== "none" && appearance.outlineWidth >= 2);
}

async function activate(target, name, key = "Enter", beforeActivation) {
  await expect(target).toBeEnabled({ timeout: 75_000 });
  await target.focus();
  await target.press("Shift+Tab");
  await target.page().keyboard.press("Tab");
  await expect(target).toBeFocused();
  await focus(target, name);
  await beforeActivation?.();
  await expect(target).toBeEnabled({ timeout: 75_000 });
  await expect(target).toBeFocused();
  await target.page().keyboard.press(key);
}

async function fit(page, name) {
  const widths = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  record(`Page fits ${name}`, widths, widths.content <= widths.viewport + 1);
  await expect(page.getByRole("main")).toHaveCount(1);
}

async function capture(page, name, fullPage = false) {
  await fit(page, name);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(output, `${name}.png`), fullPage, animations: "disabled" });
  screenshots.push(name);
}

async function contrast(target, name) {
  const ratio = await target.evaluate((element) => {
    function rgba(color) {
      const parts = color.match(/[\d.]+/gu)?.map(Number);
      if (!parts || parts.length < 3) throw new Error(`Unsupported computed color ${color}`);
      return [parts[0], parts[1], parts[2], parts[3] ?? 1];
    }
    function blend(fg, bg) {
      return [0, 1, 2].map((channel) => fg[channel] * fg[3] + bg[channel] * (1 - fg[3]));
    }
    function luminance(rgb) {
      const [r, g, b] = rgb.map((byte) => {
        const value = byte / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    const layers = [];
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.backgroundImage !== "none" || style.opacity !== "1") throw new Error("Contrast sample must use opaque flat colors");
      layers.unshift(rgba(style.backgroundColor));
    }
    const background = layers.reduce((color, layer) => blend(layer, color), [255, 255, 255]);
    const [light, dark] = [
      luminance(background),
      luminance(blend(rgba(getComputedStyle(element).color), background)),
    ].sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  });
  record(`Text contrast for ${name}`, Number(ratio.toFixed(2)), ratio >= 4.5);
}

async function touchHeight(target, name) {
  const bounds = await target.boundingBox();
  record(`Touch target height for ${name}`, bounds?.height ?? 0, (bounds?.height ?? 0) >= 44);
}

async function synced(page) {
  await page.bringToFront();
  await expect(readiness(page).getByText("Synced on this device · 0 pending changes", { exact: true }))
    .toBeVisible({ timeout: 75_000 }).catch(async (error) => {
      const status = (await readiness(page).allTextContents()).join(" / ");
      throw new Error(`Sync did not drain at ${new URL(page.url()).pathname}: ${status}`, { cause: error });
    });
}

async function prepareOffline(page) {
  await button(page, "Prepare offline").click();
  await expect(readiness(page).getByText("Offline ready", { exact: true })).toBeVisible({ timeout: 25_000 });
  await synced(page);
}

async function editNote(page, value) {
  const editor = page.locator("#document-editor");
  await editor.fill(value);
  await editor.blur();
  await expect(page.getByText("Draft saved locally", { exact: true })).toBeVisible();
}

async function move(page, stage) {
  await button(page, stage).click();
  await expect(page.locator(`[data-workflow-stage="${stage.toLowerCase()}"][aria-current="step"]`)).toBeVisible();
}

async function keepServer(page, rate) {
  await rate.wait();
  await button(page, "Keep Server").click();
  await button(page, "Confirm Keep Server").click();
  const resolved = page.getByText("This conflict is resolved.", { exact: true });
  const retry = button(page, "Retry saved resolution");
  await expect(resolved.or(retry)).toBeVisible({ timeout: 20_000 });
  if (await retry.isVisible()) {
    await rate.wait();
    await retry.click();
  }
  await expect(resolved).toBeVisible({ timeout: 20_000 });
}

const browser = await chromium.launch({ executablePath, headless: true });
try {
  console.log(`Chromium ${browser.version()}`);
  const mainContext = await browser.newContext({ viewport: desktop, reducedMotion: "reduce" });
  const owner = account("visual-owner");
  const rate = observeRateWindow(mainContext);
  const page = await pageFor(mainContext);
  const response = await page.goto(home);
  assert.equal(response?.status(), 200);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Pick up right where you left off.");
  await capture(page, "00-desktop-initial");
  const reducedMotion = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  record("Reduced motion preference in Chromium", reducedMotion, reducedMotion);
  await page.keyboard.press("Tab");
  const skip = link(page, "Skip to content");
  await expect(skip).toBeFocused();
  await focus(skip, "Skip to content");
  const skipBounds = await skip.boundingBox();
  assert.ok(skipBounds && skipBounds.y >= 0);
  assert.equal(await skip.evaluate((element) => getComputedStyle(element).clipPath), "none");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(link(page, "Sign in")).toBeFocused();
  await contrast(link(page, "Sign in"), "primary action");
  await contrast(link(page, "Create account"), "secondary action");
  await capture(page, "01-desktop-landing");

  await page.setViewportSize(mobile);
  await page.goto(`${home}/login`);
  await touchHeight(label(page, "Email"), "email input");
  await touchHeight(button(page, "Sign in"), "sign-in button");
  await capture(page, "02-mobile-sign-in");
  await page.setViewportSize(desktop);
  await page.goto(`${home}/register`);
  await expect(label(page, "Email")).toBeVisible();
  await capture(page, "02d-desktop-registration");
  await authenticate(page, "register", owner);
  await expect(page.getByRole("heading", { name: "Workspaces", level: 1, exact: true })).toBeVisible();
  await capture(page, "02a-desktop-workspaces");
  await label(page, "Name").fill(workspaceName);
  await label(page, "Objective").fill(objective);
  await activate(button(page, "Create workspace"), "Create workspace");
  await page.waitForURL("**/app/w/*");
  const workspace = page.url();
  const workspaceId = new URL(workspace).pathname.split("/").at(-1);
  const resume = `${workspace}/resume`;
  const studio = `${workspace}/studio`;
  await expect(region(page, "Resume Capsule")).toBeVisible();
  await prepareOffline(page);
  await link(page, "Settings").click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await capture(page, "02b-desktop-settings");
  await link(page, "Workspaces").click();
  await expect(link(page, workspaceName)).toBeVisible();
  await capture(page, "02c-desktop-workspace-list");
  await link(page, workspaceName).click();
  await link(page, "Continue · Open Studio").click();
  await page.waitForURL("**/studio");
  await expect(inspector(page).getByText("Last verified on this device", { exact: false })).toBeVisible();
  const chart = label(page, "Chart");
  await chart.selectOption({ label: "P95 latency" });
  await expect(page.locator(".recharts-surface").first()).toBeVisible();
  await expect(page.getByText(/Checkout \(solid\) and Payment \(dashed\)/)).toBeVisible();
  await contrast(page.locator(".chart-description"), "chart description");
  await capture(page, "03-desktop-studio-charts");
  await page.locator("#chart-data").screenshot({ path: join(output, "03a-desktop-chart.png"), animations: "disabled" });
  screenshots.push("03a-desktop-chart");

  const tabletContext = await browser.newContext({ viewport: tablet });
  const tabletRate = observeRateWindow(tabletContext);
  let tabletPage = await pageFor(tabletContext);
  await synced(page);
  await authenticate(tabletPage, "login", owner);
  await tabletPage.goto(resume);
  await expect(region(tabletPage, "Resume Capsule")).toBeVisible();
  await expect(region(tabletPage, "Workspace details").getByText(objective)).toBeVisible();
  await prepareOffline(tabletPage);
  await capture(tabletPage, "04-tablet-resume");
  await link(tabletPage, "Continue · Open Studio").click();
  await expect(inspector(tabletPage).getByText("Last verified on this device", { exact: false })).toBeVisible();
  await activate(inspector(tabletPage).getByText("Field readback", { exact: true }), "Field readback");
  const reading = inspector(tabletPage).locator('[data-field="chart.selectedChartId"]');
  await expect(reading).toHaveAttribute("data-result", "exact");
  await expect(reading).toContainText("Server state");
  await contrast(inspector(tabletPage).locator(".quiet"), "Recovery Inspector timestamp");
  await fit(tabletPage, "tablet Studio and expanded Inspector");
  await inspector(tabletPage).screenshot({ path: join(output, "05-tablet-recovery-inspector.png"), animations: "disabled" });
  screenshots.push("05-tablet-recovery-inspector");
  await synced(tabletPage);
  await tabletPage.close();

  await page.bringToFront();
  await page.setViewportSize(mobile);
  await rate.navigate(page, studio, button(page, "Evidence charts"));
  await synced(page);
  await touchHeight(button(page, "Evidence charts"), "mobile Studio panel switch");
  const dataTable = page.getByText("Chart data table", { exact: true });
  await activate(dataTable, "Chart data table");
  await expect(page.getByRole("table", { name: /by minute/ })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Checkout p95" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Payment p95" })).toBeVisible();
  await fit(page, "mobile with chart data table expanded");
  await activate(dataTable, "Chart data table close");
  await label(page, "Service").selectOption("checkout");
  await button(page, "Incident window").click();
  await expect(label(page, "Filter start (UTC)")).toHaveValue("2026-10-10T09:36");
  await activate(button(page, "Scenario calculator"), "Scenario calculator", "Space");
  await expect(button(page, "Scenario calculator")).toHaveAttribute("aria-pressed", "true");
  await expect(chart).toBeHidden();
  await button(page, "Use dataset defaults").click();
  await label(page, "Rollback failure rate (bps)").fill("200");
  await label(page, "Targeted mitigation failure rate (bps)").fill("900");
  await label(page, "Preferred option").selectOption("rollback");
  await label(page, "Assumptions").fill("Hold checkout demand constant across both options.");
  const calculator = page.locator("#scenario-editor");
  await expect(calculator.getByText(/1,536 failures avoided/)).toBeVisible();
  await expect(calculator.getByText(/-144 failures avoided/)).toBeVisible();
  await capture(page, "06-mobile-calculator", true);

  await button(page, "Investigation notes").click();
  await label(page, "Evidence reviewed").check();
  await label(page, "Observation").fill("Checkout errors clustered during the retry window.");
  await editNote(page, "Initial observation shared across both devices.");
  await capture(page, "06a-mobile-context", true);
  await synced(page);
  tabletPage = await pageFor(tabletContext);
  await tabletRate.navigate(tabletPage, studio, button(tabletPage, "Investigation notes"));
  if (!(await tabletPage.locator("#document-editor").isVisible())) await button(tabletPage, "Investigation notes").click();
  await expect(tabletPage.locator("#document-editor")).toHaveValue("Initial observation shared across both devices.");
  await synced(tabletPage);
  await rate.navigate(page, studio, button(page, "Investigation notes"));
  if (!(await page.locator("#document-editor").isVisible())) await button(page, "Investigation notes").click();
  await synced(page);

  await mainContext.setOffline(true);
  await tabletContext.setOffline(true);
  await editNote(page, localNote);
  await expect(readiness(page).getByText(/Offline · changes saved locally/)).toBeVisible();
  await readiness(page).screenshot({ path: join(output, "06b-mobile-offline-readiness.png"), animations: "disabled" });
  screenshots.push("06b-mobile-offline-readiness");
  await editNote(tabletPage, serverNote);
  const committed = tabletPage.waitForResponse(async (reply) =>
    reply.ok() && reply.url().endsWith("/api/v1/sync/push") && (await reply.json()).data.results.some(
      ({ result }) => result.outcome === "applied" && result.changes.some(
        ({ projection }) => projection?.state?.body === serverNote,
      ),
    ), { timeout: 75_000 });
  await tabletContext.setOffline(false);
  await committed;
  await synced(tabletPage);
  await tabletContext.close();

  await page.bringToFront();
  await mainContext.setOffline(false);
  await link(page, "Sync Center").click();
  await expect(syncStatus(page)).toHaveText("Changes need review", { timeout: 75_000 });
  await expect(syncStatus(page)).toHaveRole("status");
  await contrast(syncStatus(page), "Sync Center review status");
  await capture(page, "07-mobile-sync-center");
  await link(page, "Review conflicts").click();
  await link(page, "Review document conflict").click();
  await expect(page.getByRole("heading", { name: "Review document conflict" })).toBeVisible();
  await expect(page.getByText(localNote, { exact: true })).toBeVisible();
  await expect(page.getByText(serverNote, { exact: true }).first()).toBeVisible();
  await capture(page, "08-mobile-conflict-review", true);
  await keepServer(page, rate);
  await rate.navigate(page, `${home}/app/conflicts`, page.getByRole("heading", { name: "Conflicts", exact: true }));
  const operational = link(page, "Review operational conflict");
  if (await operational.isVisible()) {
    const detail = new URL(await operational.getAttribute("href"), home);
    await rate.navigate(page, detail, page.getByRole("heading", { name: "Review operational conflict", exact: true }));
    await capture(page, "08a-mobile-operational-conflict", true);
    await keepServer(page, rate);
  }

  await rate.navigate(page, studio, button(page, "Investigation notes"));
  await synced(page);
  await move(page, "Analyze");
  await move(page, "Compare");
  await move(page, "Decide");
  await button(page, "Decision draft").click();
  await label(page, "Selected option").selectOption("rollback");
  await label(page, "Recommendation").fill(recommendation);
  await page.locator("[name=decision-rationale]").fill("Synthetic evidence indicates the rollback avoids additional failures.");
  await label(page, "Risks").fill("Monitor deferred checkout requests after the rollback.");
  await label(page, "I reviewed the decision and supporting evidence").check();
  await capture(page, "09-mobile-decision", true);
  await move(page, "Review");
  const recheck = button(page, "Confirm review of current evidence");
  if (await recheck.isVisible()) await recheck.click();
  await button(page, "Decision draft").click();
  await synced(page);
  const submit = button(page, "Review submission");
  await expect(submit).toBeEnabled({ timeout: 45_000 });
  let submissionRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/submit")) submissionRequests += 1;
  });
  const readyForReview = async () => {
    await rate.wait();
    await synced(page);
    // Moving focus can queue a navigation edit. Wait through the capture window
    // before pressing Enter so the test reviews a fully acknowledged revision.
    let readySince = 0;
    await expect.poll(async () => {
      if (!await submit.isEnabled()) {
        readySince = 0;
        return false;
      }
      if (!readySince) readySince = Date.now();
      return Date.now() - readySince >= 500;
    }, { timeout: 75_000, intervals: [100] }).toBe(true);
    await expect(region(page, "Report submission").getByText("The reviewed draft is ready to submit.", { exact: true }))
      .toBeVisible();
  };
  await activate(submit, "Review submission", "Enter", readyForReview);
  await expect(button(page, "Confirm submission")).toBeVisible();
  await activate(button(page, "Cancel confirmation"), "Cancel confirmation");
  await expect(button(page, "Confirm submission")).toBeHidden();
  assert.equal(submissionRequests, 0);
  await activate(submit, "Review submission again", "Enter", readyForReview);
  await touchHeight(button(page, "Confirm submission"), "Confirm submission");
  await rate.wait();
  await activate(button(page, "Confirm submission"), "Confirm submission");
  const reportLink = link(page, "Open submitted report");
  await expect(reportLink).toBeVisible({ timeout: 75_000 });
  const report = page.getByRole("article", { name: "Submitted report" });
  await rate.navigate(page, new URL(await reportLink.getAttribute("href"), home), report);
  await expect(report.getByText(recommendation, { exact: true })).toBeVisible();
  await expect(report.getByText(serverNote, { exact: true })).toBeVisible();
  assert.equal(submissionRequests, 1);
  await capture(page, "10-mobile-submitted-report", true);

  const reviewerContext = await browser.newContext({ viewport: tablet });
  const reviewerPage = await pageFor(reviewerContext);
  const reviewer = account("visual-reviewer");
  await authenticate(reviewerPage, "register", reviewer);
  await rate.navigate(page, resume, page.getByText("Share workspace", { exact: true }));
  await activate(page.getByText("Share workspace", { exact: true }), "Share workspace");
  await label(page, "Existing account email").fill(reviewer.email);
  await rate.wait();
  await button(page, "Grant reviewer access").click();
  await expect(button(page, `Revoke reviewer access for ${reviewer.email}`)).toBeVisible();
  await fit(page, "mobile sharing controls");
  const reviewPath = "**/api/v1/workspaces/*/review";
  let releaseReview;
  const allowReview = new Promise((resolve) => { releaseReview = resolve; });
  await reviewerContext.route(reviewPath, async (route) => {
    await allowReview;
    await route.continue();
  });
  try {
    await reviewerPage.goto(`${home}/review/${workspaceId}`);
    await expect(reviewerPage.getByText("Checking current access…", { exact: true })).toBeVisible();
    await capture(reviewerPage, "10a-tablet-reviewer-loading");
  } finally { releaseReview(); }
  await expect(reviewerPage.getByText(/Reviewer view · Read only/)).toBeVisible();
  await expect(reviewerPage.getByRole("article", { name: "Submitted report" })).toBeVisible();
  await expect(reviewerPage.locator("input, select, textarea")).toHaveCount(0);
  await capture(reviewerPage, "11-tablet-reviewer");
  await reviewerContext.unroute(reviewPath);
  await reviewerPage.goto(`${home}/review/${randomUUID()}`);
  await expect(reviewerPage.getByText("Access to this shared workspace is unavailable.", { exact: true })).toBeVisible();
  await capture(reviewerPage, "12-tablet-reviewer-denied");

  await page.bringToFront();
  await activate(page.getByText("Archive workspace", { exact: true }), "Archive workspace");
  await rate.wait();
  await activate(button(page, "Confirm archive"), "Confirm archive");
  await expect(page.locator('[data-status="archived"]')).toHaveText("Archived");
  await activate(page.getByText("Restore workspace", { exact: true }), "Restore workspace");
  await rate.wait();
  await activate(button(page, "Confirm restore"), "Confirm restore");
  await expect(page.locator('[data-status="active"]')).toHaveText("Active");
} finally {
  await browser.close();
  await writeFile(join(output, "chromium-checks.json"), JSON.stringify({ screenshots, checks }, null, 2) + "\n");
}

const secondEngine = [firefox, webkit].find((engine) => existsSync(engine.executablePath()));
if (secondEngine) {
  const alternate = await secondEngine.launch({ headless: true });
  try {
    const page = await alternate.newPage({ viewport: mobile });
    await page.goto(home);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Pick up right where you left off.");
    await link(page, "Sign in").click();
    await expect(label(page, "Email")).toBeVisible();
    await fit(page, `${secondEngine.name()} mobile sign-in`);
    console.log(`Second browser smoke ${secondEngine.name()} ${alternate.version()} passed`);
  } finally {
    await alternate.close();
  }
} else {
  console.log("Second browser smoke not run. No Playwright Firefox or WebKit executable is installed.");
}
await writeFile(join(output, "chromium-checks.json"), JSON.stringify({ screenshots, checks }, null, 2) + "\n");
assert.deepEqual(checks.filter(({ passed }) => !passed), []);
console.log(`Verified ${checks.length} visual, layout and keyboard assertions. Captured ${screenshots.length} screenshots.`);
