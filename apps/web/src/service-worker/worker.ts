/// <reference lib="webworker" />

interface ShellAsset {
  path: string;
  sha256: string;
}

declare const __RELAYDESK_SHELL__: {
  version: string;
  assets: ShellAsset[];
};

const scope = globalThis as unknown as ServiceWorkerGlobalScope;
const build = __RELAYDESK_SHELL__;
const cachePrefix = "relaydesk-shell-v1-";
const cacheName = cachePrefix + build.version;
const manifest = new Map(build.assets.map((asset) => [asset.path, asset]));
const indexPath = "/index.html";

function publicShellRoute(pathname: string): boolean {
  return pathname === "/" || pathname === "/app" || pathname === "/app/"
    || pathname === "/app/sync" || pathname === "/app/sync/"
    || pathname === "/app/settings" || pathname === "/app/settings/"
    || /^\/app\/conflicts(?:\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\/?$/i.test(pathname)
    || /^\/app\/w\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\/(?:resume|studio))?\/?$/i.test(pathname);
}

function publicRequest(asset: ShellAsset): Request {
  return new Request(new URL(asset.path, scope.location.origin), {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  });
}

async function matchesAsset(response: Response | undefined, asset: ShellAsset): Promise<boolean> {
  if (response?.status !== 200 || response.redirected || response.type === "opaque") return false;
  const bytes = await response.clone().arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("") === asset.sha256;
}

async function fetchVerifiedAsset(asset: ShellAsset): Promise<Response> {
  const response = await fetch(publicRequest(asset));
  if (!await matchesAsset(response, asset)) throw new Error("Offline shell asset failed verification.");
  return response;
}

async function verifyCache(repair: boolean): Promise<boolean> {
  if (!repair && !await caches.has(cacheName)) return false;
  const cache = await caches.open(cacheName);
  for (const asset of build.assets) {
    const request = publicRequest(asset);
    if (await matchesAsset(await cache.match(request), asset)) continue;
    if (!repair) return false;
    await cache.put(request, await fetchVerifiedAsset(asset));
  }
  return true;
}

scope.addEventListener("install", (event) => {
  event.waitUntil(verifyCache(true).catch(async (error: unknown) => {
    await caches.delete(cacheName);
    throw error;
  }));
});

scope.addEventListener("activate", (event) => {
  // Let the browser retire the prior controller before activating a new
  // build. Active documents keep their matching shell and asset set.
  event.waitUntil((async () => {
    const retired = (await caches.keys()).filter(
      (name) => name.startsWith(cachePrefix) && name !== cacheName,
    );
    await Promise.all(retired.map((name) => caches.delete(name)));
    await scope.clients.claim();
  })());
});

async function serve(asset: ShellAsset): Promise<Response> {
  try {
    const stored = await caches.match(publicRequest(asset), { cacheName });
    if (stored && await matchesAsset(stored, asset)) return stored;
    return await fetchVerifiedAsset(asset);
  } catch {
    return new Response("The RelayDesk shell is incomplete. Reconnect and reopen RelayDesk.", {
      status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}

scope.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== scope.location.origin) return;

  // Every navigation receives the public document of the controller's
  // version. The application separately verifies permission to load IDB.
  const path = request.mode === "navigate"
    ? (publicShellRoute(url.pathname) ? indexPath : null)
    : (url.pathname.startsWith("/assets/") && !url.search ? url.pathname : null);
  if (path === null) return;
  const asset = manifest.get(path);
  if (asset) event.respondWith(serve(asset));
});

scope.addEventListener("message", (event) => {
  const data: unknown = event.data;
  const reply = event.ports[0];
  if (!reply || typeof data !== "object" || data === null
    || !("kind" in data) || data.kind !== "relaydesk-shell-check") return;

  const repair = "repair" in data && data.repair === true
    && "version" in data && data.version === build.version;
  event.waitUntil((async () => {
    const assets = await verifyCache(repair).catch(() => false);
    reply.postMessage({ kind: "relaydesk-shell-status", version: build.version, assets });
    reply.close();
  })());
});
