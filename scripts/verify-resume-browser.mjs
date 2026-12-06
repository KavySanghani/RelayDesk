import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";
import { observeRateWindow } from "./browser-rate-window.mjs";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const browser = await chromium.launch({ executablePath, headless: true });
const home = `http://127.0.0.1:${Number(process.env.RELAYDESK_PORT ?? 18089)}`;
const email = `resume-${randomUUID()}@example.invalid`;
const password = randomUUID();
const draft = "Offline checkout evidence 🛰 and retained edits";
const action = "Compare mitigation risk and retry policy";

async function pageFor(context, mode) {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(`${home}/${mode}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: mode === "register" ? "Create account" : "Sign in", exact: true }).click();
  await page.waitForURL("**/app");
  return page;
}

const capsule = (page) => page.getByRole("region", { name: "Resume Capsule" });
const inspector = (page) => page.getByRole("region", { name: "Recovery Inspector" });
const input = (page, name) => page.getByLabel(name, { exact: true });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const continueWork = (page) => page.getByRole("link", { name: /Continue/ }).click();
const field = (page, key) => inspector(page).locator(`[data-field="${key}"]`);
const fields = {
  context: ["objective", "rationale", "observation", "hypothesis", "lastCompleted", "nextAction", "evidenceReviewed", "lastEvent"],
  chart: ["selectedChartId", "selectedSeries", "filters.service", "filters.start", "filters.end", "zoom", "style.chartId", "style.title", "style.color", "style.toggles.showGrid", "style.toggles.showLegend"],
  workflow: ["stage", "reviewRequired"],
  editor: ["body", "selection"],
  calculator: ["raw.requests", "raw.currentRateBps", "raw.rollbackRateBps", "raw.targetedMitigationRateBps", "labels.rollback", "labels.targetedMitigation", "selectedOption", "formulaVersion", "assumptions"],
  decision: ["option", "recommendation", "rationale", "risks", "reviewed"],
  navigation: ["route", "activePanel", "anchor", "focus", "scrollRatio"],
  actionReceipt: ["receiptId", "status"],
};
const expectedKeys = Object.entries(fields).flatMap(([adapter, keys]) => keys.map((key) => `${adapter}.${key}`)).sort();
const activityByTarget = {
  chart: ["chart_updated", "Evidence chart updated"],
  context: ["context_updated", "Investigation context updated"],
  decision: ["decision_updated", "Decision draft updated"],
  document: ["document_updated", "Draft notes updated"],
  scenario: ["scenario_updated", "Scenario updated"],
  workflow: ["workflow_advanced", "Workflow advanced"],
};

async function report(page) {
  const view = inspector(page);
  await view.getByText("Last verified on this device", { exact: false }).waitFor().catch(async (error) => {
    const heading = await page.getByRole("heading", { level: 1 }).allTextContents();
    const status = await view.getByRole("alert").allTextContents();
    throw new Error(`Recovery did not verify. Screen ${heading.join(" / ")}. ${status.join(" / ")}`, { cause: error });
  });
  const data = await view.locator("[data-field]").evaluateAll((rows) => rows.map((row) => [row.dataset.field, row.dataset.result]));
  assert.deepEqual(data.map(([key]) => key).sort(), expectedKeys);
  const counts = Object.fromEntries(["exact", "adapted", "failed", "pending", "blocked", "skipped"].map(
    (name) => [name, data.filter(([, status]) => status === name).length],
  ));
  const eligible = counts.exact + counts.adapted + counts.failed + counts.pending;
  assert.deepEqual(await view.locator(".recovery-scores strong").allTextContents(), eligible
    ? [`${counts.exact}/${eligible}`, `${counts.exact + counts.adapted}/${eligible}`] : ["N/A", "N/A"]);
  return Object.fromEntries(data);
}

async function verifyFit(page, width) {
  await page.setViewportSize({ width, height: width < 500 ? 844 : 920 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
}

try {
  const deviceA = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const deviceB = await browser.newContext({ viewport: { width: 768, height: 920 } });
  const rate = observeRateWindow(deviceB);
  const a = await pageFor(deviceA, "register");
  const b = await pageFor(deviceB, "login");
  await input(a, "Name").fill("Recover checkout investigation");
  await input(a, "Objective").fill("Compare synthetic checkout mitigations");
  await input(a, "Rationale (optional)").fill("Protect the checkout completion rate");
  await button(a, "Create workspace").click();
  await a.waitForURL("**/app/w/*");
  const workspace = a.url();
  const resume = `${workspace}/resume`;
  const studio = `${workspace}/studio`;
  await a.goto(studio);
  assert.equal((await report(a))["navigation.scrollRatio"], "skipped");
  await a.goto(workspace);
  await capsule(a).getByText("Mark the sample evidence as reviewed", { exact: false }).waitFor();
  await capsule(a).getByRole("link", { name: "Review context" }).click();
  await a.getByRole("region", { name: "Workspace details" }).getByText("Protect the checkout completion rate").waitFor();
  await button(a, "Prepare offline").click();
  await a.getByText("Offline ready", { exact: true }).waitFor();
  await continueWork(a);
  await report(a);
  await a.getByText("Synced on this device · 0 pending changes", { exact: true }).waitFor();
  await b.goto(resume);
  await capsule(b).getByText("Review saved work", { exact: true }).click();
  await capsule(b).getByText("No notes recorded", { exact: true }).waitFor();
  await capsule(b).getByText("collect", { exact: true }).waitFor();

  await deviceA.setOffline(true);
  const [chartId] = await input(a, "Chart").selectOption({ label: "P95 latency" });
  const chartStyle = a.locator(`[data-chart-style-id="${chartId}"]`);
  await chartStyle.getByLabel("Chart title", { exact: true }).fill("Checkout latency during fallback");
  await chartStyle.getByLabel("Chart title", { exact: true }).blur();
  await a.getByText("Studio changes saved locally", { exact: true }).waitFor();
  await input(a, "Service").selectOption("payment");
  await button(a, "Incident window").click();
  await button(a, "Investigation notes").click();
  await input(a, "Evidence reviewed").check();
  await input(a, "Next action override").fill(action);
  const editor = a.locator("#document-editor");
  await editor.fill(draft);
  await editor.press("Home");
  await editor.press("Shift+ArrowRight");
  await a.getByText("Draft saved locally", { exact: true }).waitFor();
  await button(a, "Analyze").click();
  await a.locator("[data-workflow-stage=analyze]").waitFor();
  await button(a, "Scenario calculator").click();
  await input(a, "Request count").fill("24e");
  await input(a, "Assumptions").fill("Hold demand constant");
  await input(a, "Assumptions").blur();
  await a.getByText("Studio changes saved locally", { exact: true }).waitFor();
  await button(a, "Decision draft").click();
  await input(a, "Selected option").selectOption("rollback");
  await input(a, "Recommendation").fill("Use a bounded rollback");
  await a.locator("[name=decision-rationale]").fill("   ");
  await a.getByText("Studio changes saved locally", { exact: true }).waitFor();
  await a.locator("#decision-draft").focus();
  await a.locator("#decision-draft").blur();

  await a.reload();
  const aReport = await report(a);
  assert.equal(aReport["calculator.raw.requests"], "exact");
  assert.equal(aReport["decision.rationale"], "exact");
  assert.equal(await input(a, "Request count").inputValue(), "24e");
  assert.equal(await input(a, "Recommendation").inputValue(), "Use a bounded rollback");
  assert.match(await field(a, "calculator.raw.requests").textContent(), /Local pending change/);
  await a.goto(resume);
  await capsule(a).getByText("Review saved work", { exact: true }).click();
  await capsule(a).getByText("Includes local changes", { exact: true }).waitFor();
  await capsule(a).getByText(action, { exact: true }).waitFor();
  await capsule(a).getByText("Incomplete or invalid inputs saved", { exact: true }).waitFor();
  await capsule(a).getByText(draft, { exact: true }).waitFor();
  await capsule(a).getByText("Checkout latency during fallback", { exact: true }).waitFor();
  await b.reload();
  await capsule(b).getByText("Review saved work", { exact: true }).click();
  await capsule(b).getByText("No notes recorded", { exact: true }).waitFor();
  await capsule(b).getByText("collect", { exact: true }).waitFor();
  assert.equal(await capsule(b).getByText(action, { exact: true }).count(), 0);
  await verifyFit(a, 1440);
  await verifyFit(b, 768);

  const pushReads = [];
  a.on("response", (response) => {
    if (response.url().endsWith("/api/v1/sync/push") && response.ok()) pushReads.push(response.json());
  });
  await deviceA.setOffline(false);
  await a.getByRole("region", { name: "Offline readiness" })
    .getByText("Synced on this device · 0 pending changes", { exact: true }).waitFor({ timeout: 45_000 });
  const [acknowledged] = await Promise.all([
    b.waitForResponse((response) => response.url().endsWith(`/api/v1/workspaces/${workspace.split("/").at(-1)}/resume`)
      && response.status() === 200),
    b.reload(),
  ]);
  const { data: { manifest, canonical } } = await acknowledged.json();
  const decision = canonical.entities.find((row) => row.entityType === "decision");
  assert.equal(decision.state.recommendation, "Use a bounded rollback", `Decision revision ${decision.revision}, manifest ${manifest.lastMeaningfulAction}`);
  const updates = (await Promise.all(pushReads)).flatMap(({ data }) => data.results.flatMap(({ result }) => {
    if (result.outcome !== "applied" || !activityByTarget[result.target.entityType]) return [];
    return result.changes.filter((change) => change.entityType === result.target.entityType && change.entityId === result.target.entityId);
  }));
  assert.ok(updates.some(({ entityType }) => entityType === "decision"));
  const latest = updates.reduce((current, update) => BigInt(update.sequence) > BigInt(current.sequence) ? update : current);
  const [activity, activityLabel] = activityByTarget[latest.entityType];
  assert.equal(manifest.lastMeaningfulAction, activity);
  assert.equal(manifest.lastMeaningfulActionSource.entityId, latest.entityId);
  assert.equal(manifest.lastMeaningfulActionSource.revision, latest.revision);
  await capsule(b).getByText("Review saved work", { exact: true }).click();
  await capsule(b).getByText("Technical details", { exact: true }).click();
  await capsule(b).getByText(draft, { exact: true }).waitFor();
  await capsule(b).getByText(action, { exact: true }).waitFor();
  await capsule(b).getByText("Checkout latency during fallback", { exact: true }).waitFor();
  await capsule(b).getByText("analyze", { exact: true }).waitFor();
  await capsule(b).getByText("Server state", { exact: true }).waitFor();
  await capsule(b).getByText(activityLabel, { exact: false }).waitFor();
  await capsule(b).getByText(`Source revision ${latest.revision}`, { exact: true }).waitFor();
  const posted = [];
  b.on("request", (request) => { if (request.method() === "POST") posted.push(new URL(request.url()).pathname); });
  await verifyFit(b, 390);
  await continueWork(b);
  const bReport = await report(b);
  for (const [key, outcome] of Object.entries(bReport)) {
    if (key === "navigation.scrollRatio") assert.ok(["exact", "adapted", "skipped"].includes(outcome), `${key}: ${outcome}`);
    else assert.equal(outcome, "exact", key);
  }
  assert.match(await field(b, "calculator.raw.requests").textContent(), /Server state · Server revision/);
  assert.equal(await b.locator("#document-editor").inputValue(), draft);
  assert.equal(await input(b, "Request count").inputValue(), "24e");
  assert.equal(await input(b, "Selected option").inputValue(), "rollback");
  assert.equal(await b.locator("[name=decision-rationale]").inputValue(), "   ");
  assert.equal(await input(b, "Service").inputValue(), "payment");
  assert.equal(await b.locator("[data-workflow-stage=analyze]").count(), 1);
  assert.equal(posted.some((path) => path.includes("/actions/")), false);
  await verifyFit(b, 390);
  await b.goto(resume);
  await report(b);
  await deviceA.close();
  console.log("Verified independent-profile Resume Capsule, offline-only preview, converged DOM fields, UTF-16/readback reporting, durable report, and desktop/tablet/mobile fit.");

  await deviceB.route("**/api/v1/datasets/1", (route) => route.abort());
  await b.goto(studio);
  await b.getByText(/Dataset v1 is unavailable/).waitFor();
  const withoutDataset = await report(b);
  assert.equal(withoutDataset["chart.filters.service"], "failed");
  assert.equal(withoutDataset["editor.body"], "exact");
  await deviceB.unroute("**/api/v1/datasets/1");

  const manifestPath = "**/api/v1/workspaces/*/resume";
  await b.goto(resume);
  await button(b, "Prepare offline").click();
  await b.getByText("Offline ready", { exact: true }).waitFor();
  await deviceB.route(manifestPath, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    const { manifest, canonical } = body.data;
    canonical.entities = canonical.entities.filter((row) => row.entityId !== manifest.selectedChartId);
    await route.fulfill({ response, json: body });
  });
  await b.goto(studio);
  await b.getByRole("alert").filter({ hasText: /Compatible sections/ }).waitFor();
  assert.equal((await report(b))["chart.style.title"], "failed");
  assert.equal(await input(b, "Request count").isEnabled(), false);
  await deviceB.unroute(manifestPath);
  await deviceB.route(manifestPath, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    const { manifest, canonical } = body.data;
    canonical.entities = canonical.entities.filter((row) => row.entityId !== manifest.selectedChartId && row.entityType !== "scenario");
    manifest.formulaVersion = null;
    await route.fulfill({ response, json: body });
  });
  await b.goto(studio);
  await b.getByRole("alert").filter({ hasText: /Compatible sections/ }).waitFor();
  const partial = await report(b);
  assert.equal(partial["calculator.formulaVersion"], "failed");
  assert.equal(partial["editor.body"], "exact");
  assert.notEqual(partial["chart.style.title"], "exact");
  await deviceB.unroute(manifestPath);
  await deviceB.setOffline(true);
  await b.reload();
  await b.getByRole("alert").filter({ hasText: /Compatible sections/ }).waitFor();
  assert.equal(await input(b, "Request count").count(), 0);
  assert.equal((await report(b))["calculator.formulaVersion"], "failed");
  await deviceB.setOffline(false);

  await deviceB.route(manifestPath, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    const { manifest, canonical } = body.data;
    const row = canonical.entities.find(({ entityType }) => entityType === "operational");
    row.revision = (BigInt(row.revision) + 1n).toString();
    manifest.refs.operational = row.revision;
    row.state.filters = { service: "payment", start: "2020-01-01T00:00:00.000Z", end: "2020-01-02T00:00:00.000Z" };
    await route.fulfill({ response, json: body });
  });
  await rate.navigate(b, studio, inspector(b));
  const invalidRange = await report(b);
  assert.equal(invalidRange["chart.filters.start"], "failed");
  assert.equal(invalidRange["chart.filters.end"], "failed");
  await deviceB.unroute(manifestPath);

  await deviceB.addInitScript(() => {
    new MutationObserver(() => document.getElementById("decision-draft")?.removeAttribute("id"))
      .observe(document, { childList: true, subtree: true });
  });
  await rate.navigate(b, studio, inspector(b));
  const relocated = await report(b);
  assert.equal(relocated["navigation.focus"], "adapted");
  assert.equal(relocated["navigation.anchor"], "adapted");
  assert.notEqual(await b.evaluate(() => document.activeElement?.id), "decision-draft");

  await deviceB.addInitScript(() => {
    const animated = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => window.setTimeout(() => animated(callback), 4_000);
  });
  await rate.navigate(b, studio, inspector(b));
  await inspector(b).getByText("Checking restored fields in the Studio…", { exact: true }).waitFor();
  await b.keyboard.press("Tab");
  const interrupted = await report(b);
  assert.equal(interrupted["editor.body"], "pending");
  assert.equal(interrupted["navigation.focus"], "pending");
  console.log("Verified failed chart dataset and formula references, native semantic fallback, and pending outcomes after an early keyboard interruption.");
} finally {
  await browser.close();
}
