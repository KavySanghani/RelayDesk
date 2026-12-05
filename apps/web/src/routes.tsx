import { Link, Outlet, type RouteObject } from "react-router";
import {
  AccountForm, AccountRouteError, AccountSettings, authenticationAction, logoutAction, sessionLoader, SignedInLayout,
} from "./auth/accounts";
import { ReadinessPanel } from "./readiness/ReadinessPanel";
import { reportLoader, ReportScreen } from "./reports/SubmittedReport";
import { ReviewerScreen } from "./reviewers/ReviewerScreen";
import { studioLoader } from "./studio/studio-loader";
import { SyncCenter } from "./sync/SyncCenter";
import { ConflictDetails, conflictDetailsLoader, ConflictList, conflictListLoader } from "./sync/conflicts";
import {
  newWorkspaceAction, WorkspaceScreen, workspaceLoader, workspacesLoader, WorkspacesScreen,
  workspaceStatusAction,
} from "./workspaces/workspace-routes";

const paths = {
  home: "/",
} as const;

function Layout() {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header">
        <div className="frame">
          <Link className="wordmark" to={paths.home}>
            RelayDesk
          </Link>
        </div>
      </header>
      <main className="frame main" id="main" tabIndex={-1}>
        <Outlet />
      </main>
    </>
  );
}

function Home() {
  return (
    <>
      <section className="landing">
        <h1>Checkout reliability investigations</h1>
        <p>Open a workspace to document an investigation using a synthetic checkout incident.</p>
        <nav aria-label="Account">
          <Link className="button" to="/login">Sign in</Link>
          <Link className="button button-secondary" to="/register">Create account</Link>
        </nav>
      </section>
      <ReadinessPanel />
    </>
  );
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
