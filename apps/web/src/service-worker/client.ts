const workerPath = "/relaydesk-sw.js";
const statusTimeoutMs = 2_500;
const firstActivationTimeoutMs = 6_000;

export interface ShellCheck {
  controlled: boolean;
  assets: boolean;
  version: string | null;
  updatePending: boolean;
}

const unavailable: ShellCheck = {
  controlled: false, assets: false, version: null, updatePending: false,
};

function shellContext() {
  if (typeof navigator === "undefined" || typeof document === "undefined"
    || !globalThis.isSecureContext || !navigator.serviceWorker) return null;

  const version = document.querySelector('meta[name="relaydesk-shell"]')?.getAttribute("content");
  if (!version || !/^[0-9a-f]{64}$/.test(version)) return null;
  return { serviceWorker: navigator.serviceWorker, version };
}

function checkController(controller: ServiceWorker, version: string, repair: boolean) {
  return new Promise<{ version: string; assets: boolean } | null>((resolve) => {
    const channel = new MessageChannel();
    const timeout = globalThis.setTimeout(() => finish(null), statusTimeoutMs);
    function finish(result: { version: string; assets: boolean } | null) {
      globalThis.clearTimeout(timeout);
      channel.port1.close();
      resolve(result);
    }
    channel.port1.onmessage = (event) => {
      const data: unknown = event.data;
      if (typeof data === "object" && data !== null && "kind" in data
        && data.kind === "relaydesk-shell-status" && "assets" in data
        && typeof data.assets === "boolean" && "version" in data
        && typeof data.version === "string" && /^[0-9a-f]{64}$/.test(data.version)) {
        finish({ assets: data.assets, version: data.version });
      } else {
        finish(null);
      }
    };
    try {
      controller.postMessage({ kind: "relaydesk-shell-check", version, repair }, [channel.port2]);
    } catch {
      channel.port2.close();
      finish(null);
    }
  });
}

async function inspect(
  serviceWorker: ServiceWorkerContainer,
  version: string,
  repair: boolean,
): Promise<ShellCheck> {
  const registration = await serviceWorker.getRegistration("/");
  const updatePending = Boolean(registration?.waiting || (registration?.active && registration.installing));
  const { controller } = serviceWorker;
  if (!controller || new URL(controller.scriptURL).pathname !== workerPath) {
    return { ...unavailable, updatePending };
  }
  const verified = await checkController(controller, version, repair);
  const controlled = serviceWorker.controller === controller && verified?.version === version;
  return {
    controlled,
    assets: controlled && Boolean(verified?.assets),
    version: verified?.version ?? null,
    updatePending: updatePending || (verified !== null && verified.version !== version),
  };
}

function waitForFirstController(serviceWorker: ServiceWorkerContainer): Promise<void> {
  return new Promise<void>((resolve) => {
    const timeout = globalThis.setTimeout(finish, firstActivationTimeoutMs);
    function finish() {
      globalThis.clearTimeout(timeout);
      serviceWorker.removeEventListener("controllerchange", finish);
      resolve();
    }
    serviceWorker.addEventListener("controllerchange", finish);
    if (serviceWorker.controller) finish();
  });
}

export async function inspectOfflineShell(): Promise<ShellCheck> {
  const context = shellContext();
  if (!context) return { ...unavailable };
  return inspect(context.serviceWorker, context.version, false).catch(() => ({ ...unavailable }));
}

export async function ensureOfflineShell(): Promise<ShellCheck> {
  const context = shellContext();
  if (!context) return { ...unavailable };
  try {
    const { serviceWorker, version } = context;
    const registration = await serviceWorker.register(workerPath, { scope: "/", updateViaCache: "none" });
    if (registration.active) void registration.update().catch(() => undefined);
    if (!serviceWorker.controller) await waitForFirstController(serviceWorker);
    return await inspect(serviceWorker, version, true);
  } catch {
    return { ...unavailable };
  }
}
