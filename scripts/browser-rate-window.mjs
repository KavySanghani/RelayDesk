import { setTimeout as delay } from "node:timers/promises";

export function observeRateWindow(context) {
  let observed = 0;
  let retryAt = 0;
  context.on("response", (response) => {
    if (response.status() !== 429) return;
    const seconds = Number(response.headers()["retry-after"]);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 900) return;
    observed += 1;
    retryAt = Math.max(retryAt, Date.now() + Math.ceil(seconds * 1000));
    const path = new URL(response.url()).pathname.replace(/[0-9a-f-]{36}/giu, ":id");
    console.log(`Rate limit on ${path}. Retry-After ${seconds}s.`);
  });

  return {
    async wait() {
      while (retryAt > Date.now()) await delay(retryAt - Date.now() + 100);
    },
    async navigate(page, url, ready) {
      for (let attempt = 0; ; attempt += 1) {
        if (retryAt > Date.now()) await delay(retryAt - Date.now() + 100);
        const startingCount = observed;
        await page.goto(String(url));
        try {
          await ready.waitFor();
          return;
        } catch (error) {
          if (attempt >= 2 || observed === startingCount) throw error;
        }
      }
    },
  };
}
