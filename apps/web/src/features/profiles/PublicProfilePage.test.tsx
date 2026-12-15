import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { SessionProvider, useSession } from '../../app/session-provider';
import { followingGenerationQueryKey, paginationQueryKey } from '../../core/pagination/pagination-state';
import { listScrollState } from '../../core/scroll/list-scroll-state';
import { PublicProfilePage } from './PublicProfilePage';

const poll = {
  id: 'profile-poll',
  author: { id: 'profile-user', username: 'profile', displayName: 'Profile', avatarObjectKey: null, avatarUrl: null },
  question: 'A poll from this profile?', imageUrl: null, options: [], votesCount: 0, commentsCount: 0,
  likesCount: 0, viewerHasLiked: false, allowVoteCancellation: true,
  createdAt: '2026-09-06T12:00:00.000Z', viewerVoteOptionId: null, endsAt: null,
};

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => { server.resetHandlers(); sessionStorage.clear(); listScrollState.clear(); vi.restoreAllMocks(); });
afterAll(() => server.close());

test('advances only the active viewer Following generation after a successful follow', async () => {
  const viewer = {
    id: 'viewer-user', email: 'viewer@example.com', username: 'viewer', status: 'active',
    profile: { displayName: 'Viewer', pollsCount: 0, followersCount: 0, followingCount: 0, countryCode: 'BY', bio: null, avatarObjectKey: null, avatarUrl: null },
  };
  const oldFollowingKey = paginationQueryKey({ surface: 'subscriptions', sessionEpoch: 0, userId: viewer.id, followingGeneration: 0 });
  const forYouKey = paginationQueryKey({ surface: 'feed', sessionEpoch: 0, userId: viewer.id, sort: 'newest' });
  server.use(
    http.get('/auth/me', () => HttpResponse.json({ user: viewer })),
    http.get('/users/profile-user', () => HttpResponse.json({ user: {
      id: 'profile-user', username: 'profile', status: 'active', viewerIsFollowing: false,
      profile: { displayName: 'Profile', pollsCount: 1, followersCount: 0, followingCount: 0, countryCode: null, bio: null, avatarObjectKey: null, avatarUrl: null },
    } })),
    http.get('/users/profile-user/polls', () => HttpResponse.json({ items: [poll] })),
    http.post('/users/profile-user/follow', () => HttpResponse.json({ following: true, followerFollowingCount: 1, followeeFollowersCount: 1 })),
    http.delete('/users/profile-user/follow', () => HttpResponse.json({ following: false, followerFollowingCount: 0, followeeFollowersCount: 0 })),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const forYouData = { marker: 'for-you-cache' };
  const oldFollowingData = { marker: 'old-following-cache' };
  queryClient.setQueryData(followingGenerationQueryKey(0, viewer.id), 0);
  queryClient.setQueryData(forYouKey, forYouData);
  queryClient.setQueryData(oldFollowingKey, oldFollowingData);
  const user = userEvent.setup();

  render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <MemoryRouter initialEntries={['/users/profile-user']}>
          <Routes><Route path="/users/:userId" element={<PublicProfilePage />} /></Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );

  await user.click(await screen.findByRole('button', { name: 'Follow' }));
  expect(await screen.findByRole('button', { name: 'Following' })).toBeEnabled();
  expect(queryClient.getQueryData(followingGenerationQueryKey(0, viewer.id))).toBe(1);
  expect(queryClient.getQueryData(forYouKey)).toBe(forYouData);
  expect(queryClient.getQueryData(oldFollowingKey)).toBe(oldFollowingData);

  await user.click(screen.getByRole('button', { name: 'Following' }));
  expect(await screen.findByRole('button', { name: 'Follow' })).toBeEnabled();
  expect(queryClient.getQueryData(followingGenerationQueryKey(0, viewer.id))).toBe(2);
  expect(queryClient.getQueryData(forYouKey)).toBe(forYouData);
});

test('invalidates popular-users and updates session followingCount on follow/unfollow', async () => {
  const viewer = {
    id: 'viewer-user', email: 'viewer@example.com', username: 'viewer', status: 'active',
    profile: { displayName: 'Viewer', pollsCount: 0, followersCount: 0, followingCount: 2, countryCode: 'BY', bio: null, avatarObjectKey: null, avatarUrl: null },
  };
  server.use(
    http.get('/auth/me', () => HttpResponse.json({ user: viewer })),
    http.get('/users/profile-user', () => HttpResponse.json({ user: {
      id: 'profile-user', username: 'profile', status: 'active', viewerIsFollowing: false,
      profile: { displayName: 'Profile', pollsCount: 1, followersCount: 0, followingCount: 0, countryCode: null, bio: null, avatarObjectKey: null, avatarUrl: null },
    } })),
    http.get('/users/profile-user/polls', () => HttpResponse.json({ items: [poll] })),
    http.post('/users/profile-user/follow', () => HttpResponse.json({ following: true, followerFollowingCount: 3, followeeFollowersCount: 1 })),
  );
  function SessionFollowingCount() {
    const { user } = useSession();
    return <output aria-label="Viewer following count">{user?.profile.followingCount ?? -1}</output>;
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  queryClient.setQueryData(['popular-users'], []);
  const user = userEvent.setup();

  render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <MemoryRouter initialEntries={['/users/profile-user']}>
          <Routes><Route path="/users/:userId" element={<><SessionFollowingCount /><PublicProfilePage /></>} /></Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );

  await user.click(await screen.findByRole('button', { name: 'Follow' }));
  expect(await screen.findByRole('button', { name: 'Following' })).toBeEnabled();
  expect(screen.getByLabelText('Viewer following count')).toHaveTextContent('3');
  expect(queryClient.getQueryState(['popular-users'])?.isInvalidated).toBe(true);
});

test('restores the public-profile poll anchor and focus after opening a poll and returning', async () => {
  server.use(
    http.get('/auth/me', () => HttpResponse.json({ error: 'unauthorized' }, { status: 401 })),
    http.get('/users/profile-user', () => HttpResponse.json({ user: {
      id: 'profile-user', username: 'profile', status: 'active', viewerIsFollowing: false,
      profile: { displayName: 'Profile', pollsCount: 1, followersCount: 0, followingCount: 0, countryCode: null, bio: null, avatarObjectKey: null, avatarUrl: null },
    } })),
    http.get('/users/profile-user/polls', () => HttpResponse.json({ items: [poll] })),
  );
  let anchorTop = 110;
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.listItemId === 'profile-poll') {
      return { x: 0, y: anchorTop, top: anchorTop, left: 0, right: 640, bottom: anchorTop + 240, width: 640, height: 240, toJSON: () => ({}) };
    }
    return originalRect.call(this);
  });
  vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockReturnValue(2000);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(600);
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  function BackToProfile() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(-1)}>Back to profile</button>;
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const user = userEvent.setup();

  render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <MemoryRouter initialEntries={['/users/profile-user']}>
          <Routes>
            <Route path="/users/:userId" element={<PublicProfilePage />} />
            <Route path="/polls/:pollId" element={<BackToProfile />} />
          </Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );

  await screen.findByText('A poll from this profile?');
  window.dispatchEvent(new Event('scroll'));
  await user.click(screen.getByRole('link', { name: 'A poll from this profile?' }));
  expect(await screen.findByRole('button', { name: 'Back to profile' })).toBeInTheDocument();
  anchorTop = 190;
  await user.click(screen.getByRole('button', { name: 'Back to profile' }));

  const restoredPoll = await screen.findByText('A poll from this profile?');
  expect(scrollTo).toHaveBeenCalledWith({ top: 80, behavior: 'instant' });
  expect(document.activeElement).toBe(restoredPoll.closest('[data-list-item-id]'));
});
