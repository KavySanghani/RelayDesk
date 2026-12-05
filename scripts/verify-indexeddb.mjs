import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { verifyStorage } from "./indexeddb-cases.mjs";
import { verifyAdapters } from "./verify-adapter-cases.mjs";
import { verifyCoordination } from "./verify-coordination-cases.mjs";
import { verifyWorkflowQueue } from "./verify-workflow-queue.mjs";
import { verifyRebootstrap } from "./verify-rebootstrap-storage.mjs";
import { verifyConflictResolution } from "./verify-conflict-storage.mjs";
import { verifyRecoveryStorage } from "./verify-recovery-storage.mjs";

const origin = "http://127.0.0.1:18107";
const harness = `${origin}/test/indexeddb.html`;
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined);
const webDirectory = new URL("../apps/web/", import.meta.url);
const vite = spawn(process.execPath, [
  fileURLToPath(new URL("node_modules/vite/bin/vite.js", webDirectory)),
  "--host", "127.0.0.1", "--port", "18107", "--strictPort",
], { cwd: fileURLToPath(webDirectory), stdio: ["ignore", "inherit", "inherit"] });
try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (vite.exitCode !== null) throw new Error(`Test server exited ${vite.exitCode}`);
    const response = await fetch(harness, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok && (await response.text()).includes("indexeddb-harness.ts")) {
      ready = true;
      break;
    }
    await delay(150);
  }
  assert.ok(ready, "The isolated IndexedDB test server must come up.");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(harness);
    await page.getByText("IndexedDB test harness ready").waitFor({ timeout: 10_000 });
    await verifyStorage(context, page, harness);
    await verifyAdapters(page);
    await verifyCoordination(context, harness);
    await verifyWorkflowQueue(page);
    await verifyRebootstrap(page);
    await verifyConflictResolution(browser, page, harness);
    await verifyRecoveryStorage(page);
  } finally {
    await browser.close();
  }
} finally {
  vite.kill("SIGTERM");
}
