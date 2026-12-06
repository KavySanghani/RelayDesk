import { uuidSchema } from "@relaydesk/contracts";
import { useEffect, useState } from "react";
import {
  Form, isRouteErrorResponse, Link, NavLink, Outlet, redirect, useActionData, useLoaderData, useSearchParams,
  useNavigation, useRevalidator, useRouteError, useRouteLoaderData, type ActionFunctionArgs, type LoaderFunctionArgs,
} from "react-router";
import { ApiRequestError, relayApi } from "../api/client";
import {
  browserOwnerAccess, finishBrowserSignOut, LocalSignOutPending, reconcilePendingSignOut,
  verifyBrowserOwner,
} from "../offline/browser-storage";
import { canUseLocalFallback, offlineIdentity } from "../offline/preparation";
import { OwnerSyncProvider } from "../sync/owner-sync";

type AuthMode = "login" | "register";

export function signInRequired(error: unknown): never {
  if (error instanceof ApiRequestError && error.status === 401) {
    throw redirect("/login");
  }
  throw error;
}

export async function sessionLoader({ request }: LoaderFunctionArgs) {
  try {
    return { ...await verifyBrowserOwner(request.signal), offline: false };
  } catch (error) {
    if (error instanceof LocalSignOutPending) throw redirect("/login");
    if (canUseLocalFallback(error, request.signal)) {
      const owner = await offlineIdentity();
      if (owner) return owner;
    }
    return signInRequired(error);
  }
}

export function authenticationAction(mode: AuthMode) {
  return async ({ request }: ActionFunctionArgs) => {
    const form = await request.formData();
    const email = form.get("email");
    const password = form.get("password");
    if (typeof email !== "string" || typeof password !== "string") {
      return { message: "Enter your email and password." };
    }

    try {
      await reconcilePendingSignOut(request.signal).catch(() => false);
      await relayApi.authenticate(mode, { email, password }, request.signal);
      return redirect(form.get("demo") === "1" ? "/app?demo=1" : "/app");
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 429) return { message: "Too many attempts. Try again shortly." };
        if (error.status === 401) return { message: "The email or password was not accepted." };
        if (error.status === 422 || error.status === 409) {
          return { message: "Check your email and password, then try again." };
        }
      }
      return { message: "RelayDesk could not connect. Try again." };
    }
  };
}

export async function logoutAction({ request }: ActionFunctionArgs) {
  const form = await request.formData();
  const expectedOwner = uuidSchema.safeParse(form.get("ownerId"));
  const expectedSession = uuidSchema.safeParse(form.get("sessionInstance"));
  if (!expectedOwner.success || !expectedSession.success) {
    return { message: "Your session changed. Open workspaces again to continue." };
  }
  const identity = { ownerId: expectedOwner.data, sessionInstance: expectedSession.data };
  const access = browserOwnerAccess();
  const operation = form.get("operation");
  try {
    const active = await access?.activeSession();
    const matches = active?.ownerId === identity.ownerId && active.sessionInstance === identity.sessionInstance;
    if (operation === "offline-trust") {
      if (!access || !matches) {
        return { message: "Offline permissions could not be changed. Reopen workspaces and try again." };
      }
      await access.setOfflineOptIn(active.fence, form.get("optIn") === "yes");
      return null;
    }

    if (!access) {
      await relayApi.logout(request.signal, identity);
      return redirect("/login");
    }
    if (!matches) {
      return { message: "Your session changed. Open workspaces again to continue." };
    }
    const choice = form.get("choice");
    const decision = await access.beginLogout(active.fence, choice === "sync-first" || choice === "discard" ? choice : "check");
    if (decision.status !== "locked") {
      return decision.status === "needs-choice" ? { pendingCount: decision.pendingCount } : {
        pendingCount: decision.pendingCount,
        message: "You are still signed in. Keep this device connected until its pending changes are acknowledged.",
      };
    }
    await finishBrowserSignOut(access, {
      ownerId: active.ownerId, sessionInstance: decision.sessionInstance,
    }, request.signal);
    return redirect("/login");
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) return redirect("/login");
    return { message: "Sign-out could not be confirmed. Reconnect and try again." };
  }
}

function PendingSignOutNotice() {
  const [status, setStatus] = useState<"quiet" | "pending" | "unavailable">("quiet");
  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    function reconcile() {
      if (running) return;
      running = true;
      void reconcilePendingSignOut(controller.signal).then((result) => {
        if (!controller.signal.aborted) setStatus(result ? "pending" : "quiet");
      }).catch(() => {
        if (!controller.signal.aborted) setStatus("unavailable");
      }).finally(() => {
        running = false;
      });
    }
    reconcile();
    window.addEventListener("online", reconcile);
    return () => {
      controller.abort();
      window.removeEventListener("online", reconcile);
    };
  }, []);
  if (status === "quiet") return null;
  return (
    <output className="quiet">
      {status === "pending"
        ? "A previous sign-out is still pending on this device."
        : "This browser could not check pending sign-outs."}
    </output>
  );
}

export function AccountForm({ mode }: { mode: AuthMode }) {
  const [search] = useSearchParams();
  const demo = search.get("demo") === "1";
  const navigation = useNavigation();
  const result = useActionData<{ message: string }>();
  const registering = mode === "register";
  const submitting = navigation.state !== "idle";

  return (
    <section className="account">
      <h1>{registering ? "Create account" : "Sign in"}</h1>
      <PendingSignOutNotice />
      <Form className="card stack" method="post">
        {demo && <input type="hidden" name="demo" value="1" />}
        <label>
          Email
          <input autoComplete="email" maxLength={320} name="email" required type="email" />
        </label>
        <label>
          Password
          <input
            autoComplete={registering ? "new-password" : "current-password"}
            maxLength={128}
            minLength={registering ? 12 : undefined}
            name="password"
            required
            type="password"
          />
        </label>
        {registering && <p className="quiet">Use at least 12 characters.</p>}
        {result && <p className="error-message" role="alert">{result.message}</p>}
        <button className="button" disabled={submitting} type="submit">
          {submitting ? "Connecting…" : registering ? "Create account" : "Sign in"}
        </button>
      </Form>
      <p className="account-switch">
        {registering ? <Link to={demo ? "/login?demo=1" : "/login"}>Sign in to an existing account</Link> : (
          <Link to={demo ? "/register?demo=1" : "/register"}>Create an account</Link>
        )}
      </p>
    </section>
  );
}

export interface WorkspaceSessionContext {
  ownerId: string;
  sessionInstance: string;
  offline: boolean;
}

export function SignedInLayout() {
  const { user, fence, offline } = useLoaderData<typeof sessionLoader>();
  const { revalidate } = useRevalidator();
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void revalidate();
    };
    window.addEventListener("online", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [revalidate]);
  const navigation = useNavigation();
  const result = useActionData<typeof logoutAction>();
  const signingOut = navigation.formData?.get("operation") === "logout";

  return (
    <OwnerSyncProvider
      fence={fence}
      key={`${user.id}:${user.sessionInstance}:${fence?.generation ?? ""}:${fence?.token ?? ""}`}
      offline={offline}
      onConnected={revalidate}
      sessionInstance={user.sessionInstance}
    >
      <div className="account-bar">
        <div>
          <nav aria-label="Workspace navigation" className="account-nav">
            <NavLink to="/app" end>Workspaces</NavLink>
            <NavLink to="/app/sync">Sync Center</NavLink>
            <NavLink to="/app/settings">Settings</NavLink>
          </nav>
          <p className="quiet">{offline ? "Local offline access" : user.email}</p>
        </div>
        <Form method="post" action="/app">
          <input name="ownerId" type="hidden" value={user.id} />
          <input name="sessionInstance" type="hidden" value={user.sessionInstance} />
          <input name="operation" type="hidden" value="logout" />
          <button className="button button-secondary" disabled={navigation.state !== "idle"} type="submit">
            Sign out
          </button>
        </Form>
      </div>
      {result?.message && <p className="error-message" role="alert">{result.message}</p>}
      {result?.pendingCount !== undefined && (
        <section className="card stack" aria-label="Pending local work">
          <output>{result.pendingCount} pending changes remain on this device.</output>
          <Form className="stack" method="post" action="/app">
            <input name="ownerId" type="hidden" value={user.id} />
            <input name="sessionInstance" type="hidden" value={user.sessionInstance} />
            <input name="operation" type="hidden" value="logout" />
            <button className="button button-secondary" name="choice" type="submit" value="sync-first">
              Sync first
            </button>
            <button className="button" name="choice" type="submit" value="discard">
              Discard pending changes and sign out
            </button>
            <Link to="/app">Cancel sign-out</Link>
          </Form>
        </section>
      )}
      {!signingOut && <Outlet context={{ ownerId: user.id, sessionInstance: user.sessionInstance, offline } satisfies WorkspaceSessionContext} />}
    </OwnerSyncProvider>
  );
}

export function AccountSettings() {
  const account = useRouteLoaderData<typeof sessionLoader>("owner-session");
  const navigation = useNavigation();
  if (!account) return <Link to="/login">Sign in to view settings</Link>;
  const { user, fence, offlineOptIn, offline } = account;
  return <section className="stack">
    <h1>Settings</h1>
    <section className="card stack">
      <h2>Account</h2>
      <p>{offline ? "Local offline access" : user.email}</p>
    </section>
    <section className="card stack">
      <h2>Offline access on this device</h2>
      <p>{offlineOptIn ? "This browser is trusted for offline access." : "This browser needs permission to open prepared workspaces offline."}</p>
      <p className="quiet">Offline trust lasts up to 24 hours after the account is verified. Prepare each workspace while connected.</p>
      {fence && <Form method="post" action="/app">
        <input name="ownerId" type="hidden" value={user.id} />
        <input name="sessionInstance" type="hidden" value={user.sessionInstance} />
        <input name="operation" type="hidden" value="offline-trust" />
        <button className="button button-secondary" name="optIn" type="submit" disabled={navigation.state !== "idle"} value={offlineOptIn ? "no" : "yes"}>
          {offlineOptIn ? "Disable offline access" : "Allow offline access on this device"}
        </button>
      </Form>}
    </section>
  </section>;
}

export function AccountRouteError() {
  const error = useRouteError();
  const unavailableWorkspace = isRouteErrorResponse(error) && error.status === 404
    || error instanceof ApiRequestError && error.status === 404;
  return (
    <section className="card stack">
      <h1>{unavailableWorkspace ? "Workspace unavailable" : "RelayDesk could not connect"}</h1>
      <p>{unavailableWorkspace ? "This workspace could not be opened." : "Check your connection and try again."}</p>
      <Link to="/app">Return to workspaces</Link>
    </section>
  );
}
