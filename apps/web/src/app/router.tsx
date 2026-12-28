import { createBrowserRouter, isRouteErrorResponse, Link, Navigate, Outlet, useLocation, useRouteError } from 'react-router-dom';
import type { ReactNode } from 'react';
import { AppLayout } from '../components/AppLayout';
import { AuthPage } from '../features/auth/AuthPage';
import { ForgotPasswordPage } from '../features/auth/ForgotPasswordPage';
import { ResetPasswordPage } from '../features/auth/ResetPasswordPage';
import { FeedPage } from '../features/feed/FeedPage';
import { CreatePollPage } from '../features/polls/CreatePollPage';
import { PollDetailPage } from '../features/comments/PollDetailPage';
import { MyProfilePage } from '../features/profiles/MyProfilePage';
import { PublicProfilePage } from '../features/profiles/PublicProfilePage';
import { SearchPage } from '../features/search/SearchPage';
import { NotificationsPage } from '../features/notifications/NotificationsPage';
import { NotificationPreferencesPage } from '../features/notifications/NotificationPreferencesPage';
import { useSession } from './session-provider';
import { ScrollRestorationCoordinator } from '../core/scroll/ScrollRestorationCoordinator';
import { AccountDeletionPage } from '../features/account-deletion/AccountDeletionPage';
import { resolveSafeNext } from '../features/auth/next-destination';

export function AccountDeletionBoundary({ children }: { children: ReactNode }) {
  const { accountDeletionPending } = useSession();
  const location = useLocation();
  if (accountDeletionPending) {
    if (location.pathname !== '/account-deletion') return <Navigate to="/account-deletion" replace />;
    return <AccountDeletionPage />;
  }
  return children;
}

function StartLoadingScreen() {
  return (
    <main id="main-content" className="start-loading-page">
      <div className="ambient-glow" aria-hidden="true">
        <span className="ambient-glow__orb ambient-glow__orb--orange" />
        <span className="ambient-glow__orb ambient-glow__orb--indigo" />
        <span className="ambient-glow__orb ambient-glow__orb--deep" />
      </div>
      <div className="start-loading-card">
        <Link className="app-brand" aria-label="Yaskapp" to="/">
          <img src="/branding/yaskapp_logo.png" alt="" />
        </Link>
        <p role="status">Loading your session…</p>
      </div>
    </main>
  );
}

export function AppRouteRoot() {
  const { status } = useSession();
  const location = useLocation();
  const isStartRoute = location.pathname === '/';

  if (isStartRoute && status === 'loading') {
    return (
      <AccountDeletionBoundary>
        <ScrollRestorationCoordinator />
        <StartLoadingScreen />
      </AccountDeletionBoundary>
    );
  }

  if (isStartRoute && status === 'anonymous') {
    return (
      <AccountDeletionBoundary>
        <ScrollRestorationCoordinator />
        <AuthPage mode="login" />
      </AccountDeletionBoundary>
    );
  }

  return <AccountDeletionBoundary><><ScrollRestorationCoordinator /><AppLayout /></></AccountDeletionBoundary>;
}

function LoadingMain() {
  return <main id="main-content"><p role="status">Loading your session…</p></main>;
}

export function NotFoundPage() {
  return (
    <main id="main-content" className="focused-page">
      <h1>Page not found</h1>
      <p>The page you requested does not exist or may have been moved.</p>
      <p><Link className="button button--primary" to="/">Back to feed</Link></p>
    </main>
  );
}

export function RouteErrorPage() {
  const error = useRouteError();
  const isNotFound = isRouteErrorResponse(error) && error.status === 404;
  return (
    <main id="main-content" className="focused-page" role="alert">
      <h1>{isNotFound ? 'Page not found' : 'Something went wrong'}</h1>
      <p>{isNotFound ? 'The page you requested does not exist or may have been moved.' : 'An unexpected error interrupted this page.'}</p>
      <div className="form-actions">
        <Link className="button button--primary" to="/">Back to feed</Link>
        {!isNotFound ? <button className="button" type="button" onClick={() => window.location.reload()}>Reload page</button> : null}
      </div>
    </main>
  );
}

export function PublicOnlyRoute() {
  const { status, accountDeletionPending } = useSession();
  const location = useLocation();
  if (accountDeletionPending) return <Navigate to="/account-deletion" replace />;
  if (status === 'loading') return <LoadingMain />;
  if (status === 'authenticated') return <Navigate to={resolveSafeNext(location.search)} replace />;
  return <Outlet />;
}

export function ProtectedRoute() {
  const { status, accountDeletionPending } = useSession();
  const location = useLocation();
  if (accountDeletionPending) return <Navigate to="/account-deletion" replace />;
  if (status === 'loading') return <LoadingMain />;
  if (status === 'anonymous') {
    const next = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <Outlet />;
}

// The router is intentionally shared with the application bootstrap.
// eslint-disable-next-line react-refresh/only-export-components
export const router = createBrowserRouter([
  {
    path: '/',
    element: <AppRouteRoot />,
    errorElement: <RouteErrorPage />,
    children: [
      { index: true, element: <FeedPage /> },
      { path: 'feed', element: <FeedPage /> },
      { path: 'account-deletion', element: <AccountDeletionPage /> },
      { path: 'polls/:pollId', element: <PollDetailPage /> },
      { path: 'users/:userId', element: <PublicProfilePage /> },
      {
        element: <ProtectedRoute />,
        children: [
          { path: 'search', element: <SearchPage /> },
          { path: 'polls/new', element: <CreatePollPage /> },
          { path: 'me', element: <MyProfilePage /> },
          { path: 'notifications', element: <NotificationsPage /> },
          { path: 'settings/notifications', element: <NotificationPreferencesPage /> },
        ],
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
  {
    element: <PublicOnlyRoute />,
    errorElement: <RouteErrorPage />,
    children: [
      { path: 'login', element: <AuthPage mode="login" /> },
      { path: 'register', element: <AuthPage mode="register" /> },
      { path: 'forgot-password', element: <ForgotPasswordPage /> },
    ],
  },
  {
    path: '/reset-password',
    element: <AccountDeletionBoundary><ResetPasswordPage /></AccountDeletionBoundary>,
    errorElement: <RouteErrorPage />,
  },
]);
