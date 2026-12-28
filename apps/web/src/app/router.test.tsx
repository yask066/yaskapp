import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { expect, test, vi } from 'vitest';
import { AccountDeletionBoundary, AppRouteRoot, NotFoundPage, ProtectedRoute, PublicOnlyRoute, router } from './router';

let sessionStatus: 'loading' | 'anonymous' | 'authenticated' = 'loading';
let accountDeletionPending = false;
vi.mock('./session-provider', () => ({
  useSession: () => ({
    status: sessionStatus,
    user: sessionStatus === 'authenticated'
      ? { id: 'u-1', email: 'm@example.com', username: 'member', status: 'active', profile: { displayName: 'Member', pollsCount: 0, followersCount: 0, followingCount: 0, countryCode: 'RU', bio: null, avatarObjectKey: null, avatarUrl: null } }
      : null,
    accountDeletionPending,
    signIn: vi.fn(),
    register: vi.fn(),
    signOut: vi.fn(),
  }),
}));
vi.mock('../features/account-deletion/AccountDeletionPage', () => ({ AccountDeletionPage: () => <main><h1>Deletion recovery</h1></main> }));
vi.mock('../core/scroll/ScrollRestorationCoordinator', () => ({ ScrollRestorationCoordinator: () => null }));
vi.mock('../components/AppLayout', () => ({ AppLayout: () => <div data-testid="app-layout">App Shell</div> }));

test('keeps a main landmark available while public-route session restoration is loading', () => {
  render(<MemoryRouter><PublicOnlyRoute /></MemoryRouter>);

  expect(screen.getByRole('main')).toHaveAttribute('id', 'main-content');
  expect(screen.getByRole('status')).toHaveTextContent('Loading your session…');
});

test('keeps a main landmark available while protected-route session restoration is loading', () => {
  render(<MemoryRouter><ProtectedRoute /></MemoryRouter>);

  expect(screen.getByRole('main')).toHaveAttribute('id', 'main-content');
  expect(screen.getByRole('status')).toHaveTextContent('Loading your session…');
});

test('redirects anonymous protected notification visits to login with the path preserved', () => {
  sessionStatus = 'anonymous';
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname}{location.search}</output>;
  }
  render(<MemoryRouter initialEntries={['/notifications']}><Routes><Route element={<ProtectedRoute />}><Route path="/notifications" element={<p>protected</p>} /></Route><Route path="/login" element={<LocationProbe />} /></Routes></MemoryRouter>);
  expect(screen.getByTestId('location')).toHaveTextContent('/login?next=%2Fnotifications');
  sessionStatus = 'loading';
});

test('redirects private routes to the receipt while deletion acceptance is being resolved', () => {
  sessionStatus = 'authenticated' as typeof sessionStatus;
  accountDeletionPending = true;
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname}</output>;
  }
  render(<MemoryRouter initialEntries={['/me']}><Routes>
    <Route element={<ProtectedRoute />}><Route path="/me" element={<p>private</p>} /></Route>
    <Route path="/account-deletion" element={<LocationProbe />} />
  </Routes></MemoryRouter>);
  expect(screen.getByTestId('location')).toHaveTextContent('/account-deletion');
  accountDeletionPending = false;
  sessionStatus = 'loading';
});

test('registers account deletion outside the protected and public-only route groups', () => {
  const root = router.routes.find((route) => route.path === '/');
  expect(root?.children?.some((route) => route.path === 'account-deletion')).toBe(true);
});

test('registers forgot-password in public-only routes and reset-password outside public-only routes', () => {
  const publicRoutes = router.routes.find((route) => route.children?.some((child) => child.path === 'login'));
  expect(publicRoutes?.children?.some((child) => child.path === 'forgot-password')).toBe(true);
  expect(publicRoutes?.children?.some((child) => child.path === 'reset-password')).toBe(false);
  expect(router.routes.some((route) => route.path === '/reset-password')).toBe(true);
});

test('blocks unprotected app routes and hides the authenticated shell during unresolved deletion', () => {
  sessionStatus = 'authenticated' as typeof sessionStatus;
  accountDeletionPending = true;
  render(<MemoryRouter initialEntries={['/polls/poll-1']}><Routes>
    <Route path="/account-deletion" element={<main><h1>Deletion recovery</h1></main>} />
    <Route path="*" element={<AccountDeletionBoundary><p>Private poll data</p></AccountDeletionBoundary>} />
  </Routes></MemoryRouter>);

  expect(screen.getByRole('heading', { name: 'Deletion recovery' })).toBeInTheDocument();
  expect(screen.queryByText('Private poll data')).not.toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: 'Primary navigation' })).not.toBeInTheDocument();
  accountDeletionPending = false;
  sessionStatus = 'loading';
});

test('registers a catch-all 404 route and error boundary on the root route', () => {
  const root = router.routes.find((route) => route.path === '/');
  expect(root?.errorElement).toBeTruthy();
  expect(root?.children?.some((route) => route.path === '*')).toBe(true);
});

test('renders the 404 fallback page with a link back to the feed', () => {
  render(<MemoryRouter initialEntries={['/missing']}><Routes><Route path="*" element={<NotFoundPage />} /></Routes></MemoryRouter>);

  expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to feed' })).toHaveAttribute('href', '/');
});

test('preserves search and hash when ProtectedRoute redirects to login', () => {
  sessionStatus = 'anonymous';
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname}{location.search}</output>;
  }
  render(<MemoryRouter initialEntries={['/search?q=coffee&type=polls#top']}><Routes><Route element={<ProtectedRoute />}><Route path="/search" element={<p>search</p>} /></Route><Route path="/login" element={<LocationProbe />} /></Routes></MemoryRouter>);
  expect(screen.getByTestId('location')).toHaveTextContent('/login?next=%2Fsearch%3Fq%3Dcoffee%26type%3Dpolls%23top');
  sessionStatus = 'loading';
});

test('PublicOnlyRoute redirects authenticated visitors to the validated next destination', () => {
  sessionStatus = 'authenticated' as typeof sessionStatus;
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname}{location.search}</output>;
  }
  render(<MemoryRouter initialEntries={['/login?next=%2Fpolls%2Fnew%3Fdraft%3D1']}><Routes>
    <Route element={<PublicOnlyRoute />}><Route path="/login" element={<p>login</p>} /></Route>
    <Route path="/polls/new" element={<LocationProbe />} />
    <Route path="/" element={<LocationProbe />} />
  </Routes></MemoryRouter>);
  expect(screen.getByTestId('location')).toHaveTextContent('/polls/new?draft=1');
  sessionStatus = 'loading';
});

test('shows the Keynote Stage start screen on / for anonymous visitors while preserving /feed for guest browsing', () => {
  sessionStatus = 'anonymous';
  const startView = render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<AppRouteRoot />}>
          <Route index element={<p>Feed</p>} />
          <Route path="feed" element={<p>Public feed</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  expect(screen.getByRole('heading', { name: /Ask the world/i })).toBeInTheDocument();
  expect(screen.getByRole('form', { name: 'Sign in' })).toBeInTheDocument();
  expect(screen.queryByTestId('app-layout')).not.toBeInTheDocument();
  startView.unmount();

  const guestFeedView = render(
    <MemoryRouter initialEntries={['/feed']}>
      <Routes>
        <Route path="/" element={<AppRouteRoot />}>
          <Route index element={<p>Feed</p>} />
          <Route path="feed" element={<p>Public feed</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  expect(screen.getByTestId('app-layout')).toBeInTheDocument();
  guestFeedView.unmount();

  sessionStatus = 'authenticated';
  const memberView = render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<AppRouteRoot />}>
          <Route index element={<p>Feed</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  expect(screen.getByTestId('app-layout')).toBeInTheDocument();
  memberView.unmount();
  sessionStatus = 'loading';
});

test('registers the public /feed route under the root route', () => {
  const root = router.routes.find((route) => route.path === '/');
  expect(root?.children?.some((route) => route.path === 'feed')).toBe(true);
});
