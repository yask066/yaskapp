import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { expect, test, vi } from 'vitest';
import { AccountDeletionBoundary, ProtectedRoute, PublicOnlyRoute, router } from './router';

let sessionStatus: 'loading' | 'anonymous' = 'loading';
let accountDeletionPending = false;
vi.mock('./session-provider', () => ({
  useSession: () => ({ status: sessionStatus, accountDeletionPending }),
}));
vi.mock('../features/account-deletion/AccountDeletionPage', () => ({ AccountDeletionPage: () => <main><h1>Deletion recovery</h1></main> }));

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
