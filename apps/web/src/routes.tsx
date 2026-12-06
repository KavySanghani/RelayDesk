import { Link, Outlet, useLocation, type RouteObject } from "react-router";
import {
  AccountForm, AccountRouteError, AccountSettings, authenticationAction, logoutAction, sessionLoader, SignedInLayout,
} from "./auth/accounts";
import { ReadinessPanel } from "./readiness/ReadinessPanel";
import { reportLoader, ReportScreen } from "./reports/SubmittedReport";
import { ReviewerScreen } from "./reviewers/ReviewerScreen";
import { studioLoader } from "./studio/studio-loader";
import { SyncCenter } from "./sync/SyncCenter";
import { ConflictDetails, conflictDetailsLoader, ConflictList, conflictListLoader } from "./sync/conflicts";
import { DemoGuide } from "./workspaces/DemoGuide";
import {
  newWorkspaceAction, WorkspaceScreen, workspaceLoader, workspacesLoader, WorkspacesScreen,
  workspaceStatusAction,
} from "./workspaces/workspace-routes";

const paths = {
  home: "/",
} as const;

function Layout() {
  const { pathname } = useLocation();
  const wide = pathname === "/" || pathname === "/demo" || pathname.startsWith("/app");
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header">
        <div className={`frame${wide ? " frame-wide" : ""}`}>
          <Link className="wordmark" to={paths.home}>
            <span className="brand-mark" aria-hidden="true">↗</span>RelayDesk
          </Link>
        </div>
      </header>
      <main className={`frame main${wide ? " frame-wide" : ""}${pathname === "/" ? " home-main" : ""}`} id="main" tabIndex={-1}>
        <Outlet />
      </main>
    </>
  );
}

function Home() {
  return (
    <>
      <section className="landing landing-hero">
        <div className="landing-copy">
          <h1>Pick up right<br className="desktop-break" /> where you <em>left off.</em></h1>
          <p>Keep your charts, notes and unfinished decisions together. Recover your work after an interruption, even offline, and continue on another device once your changes sync.</p>
          <nav aria-label="Account">
            <Link className="button" to="/login">Sign in</Link>
            <Link className="button button-secondary" to="/register">Create account</Link>
            <Link className="landing-demo" to="/demo">Try live demo <span aria-hidden="true">↗</span></Link>
          </nav>
        </div>
        <div className="continuity-story">
          <h2>How your work follows you</h2>
          <ol>
            <li><strong>Save as you work</strong><span>Your prepared browser keeps a local copy.</span></li>
            <li><strong>Recover after a refresh</strong><span>Open the workspace to pick up your draft.</span></li>
            <li><strong>Continue on another device</strong><span>Sign in again after your changes sync.</span></li>
          </ol>
        </div>
      </section>
      <details className="connection-details"><summary>Connection details</summary><ReadinessPanel /></details>
    </>
  );
}

function Demo() {
  return <section className="card stack demo-page">
    <h1>Try the live recovery demo</h1>
    <p>Use a synthetic checkout incident to try what happens when work is interrupted.</p>
    <div className="action-row">
      <Link className="button" to="/login?demo=1">Sign in to try it</Link>
      <Link className="button button-secondary" to="/register?demo=1">Create an account</Link>
    </div>
    <DemoGuide />
  </section>;
}

function NotFound() {
  return (
    <>
      <h1>Page not found</h1>
      <Link to={paths.home}>Return to RelayDesk</Link>
    </>
  );
}

export const routes = [
  {
    path: paths.home,
    element: <Layout />,
    children: [
      { index: true, element: <Home /> },
      { path: "demo", element: <Demo /> },
      { path: "login", element: <AccountForm mode="login" />, action: authenticationAction("login") },
      { path: "register", element: <AccountForm mode="register" />, action: authenticationAction("register") },
      { path: "review/:workspaceId", element: <ReviewerScreen /> },
      {
        path: "app",
        id: "owner-session",
        element: <SignedInLayout />,
        loader: sessionLoader,
        action: logoutAction,
        errorElement: <AccountRouteError />,
        children: [
          { index: true, element: <WorkspacesScreen />, loader: workspacesLoader, action: newWorkspaceAction },
          { path: "sync", element: <SyncCenter /> },
          { path: "settings", element: <AccountSettings /> },
          { path: "conflicts", element: <ConflictList />, loader: conflictListLoader },
          { path: "conflicts/:conflictId", element: <ConflictDetails />, loader: conflictDetailsLoader },
          {
            path: "w/:workspaceId", element: <WorkspaceScreen />,
            loader: workspaceLoader, action: workspaceStatusAction,
          },
          {
            path: "w/:workspaceId/resume", element: <WorkspaceScreen />,
            loader: workspaceLoader, action: workspaceStatusAction,
          },
          {
            path: "w/:workspaceId/studio", loader: studioLoader,
            lazy: async () => ({ Component: (await import("./studio/StudioScreen")).StudioScreen }),
          },
          { path: "w/:workspaceId/report", loader: reportLoader, element: <ReportScreen /> },
        ],
      },
      { path: "*", element: <NotFound /> },
    ],
  },
] satisfies RouteObject[];
