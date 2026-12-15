import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { apiClient } from '../../api/client';
import { uploadAvatar } from '../../api/profiles';
import { AppLayout } from '../../components/AppLayout';
import { SessionProvider } from '../../app/session-provider';
import { MyProfilePage } from './MyProfilePage';
import { PublicProfilePage } from './PublicProfilePage';

const author = { id: 'user-2', username: 'author', displayName: 'Author', avatarObjectKey: null, avatarUrl: null };
const profile = {
  id: 'user-2', username: 'author', status: 'active', viewerIsFollowing: false,
  profile: { displayName: 'Author', pollsCount: 1, followersCount: 4, followingCount: 2, countryCode: 'BY', bio: 'Writes polls.', avatarObjectKey: null, avatarUrl: null },
};
const poll = { id: 'poll-1', author, question: 'Which option?', imageUrl: null, options: [{ id: 'option-1', text: 'One', position: 0, votesCount: 1 }, { id: 'option-2', text: 'Two', position: 1, votesCount: 0 }], votesCount: 1, commentsCount: 0, likesCount: 0, viewerHasLiked: false, allowVoteCancellation: true, createdAt: '2026-09-01T00:00:00.000Z', viewerVoteOptionId: null, endsAt: null };
const currentUser = { id: 'user-1', email: 'member@example.com', username: 'member', status: 'active', profile: { displayName: 'Member', pollsCount: 0, followersCount: 0, followingCount: 0, countryCode: 'BY', bio: null, avatarObjectKey: null, avatarUrl: null } };
const server = setupServer();

function renderPage(path: string, element: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><SessionProvider><MemoryRouter initialEntries={[path]}><Routes><Route element={<AppLayout />}><Route path="/users/:userId" element={element} /><Route path="/me" element={element} /><Route path="/polls/:pollId" element={<p>Comments for selected poll</p>} /></Route></Routes></MemoryRouter></SessionProvider></QueryClientProvider>);
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => { server.resetHandlers(); sessionStorage.clear(); });
afterAll(() => server.close());

test('renders an authored poll and replaces profile follow state with the returned relationship', async () => {
  server.use(
    http.get('/auth/me', () => HttpResponse.json({ user: currentUser })),
    http.get('/users/user-2', () => HttpResponse.json({ user: profile })),
    http.get('/users/user-2/polls', () => HttpResponse.json({ items: [poll] })),
    http.post('/users/user-2/follow', () => HttpResponse.json({ following: true, followerFollowingCount: 3, followeeFollowersCount: 5 }, { status: 201 })),
  );
  const user = userEvent.setup();
  renderPage('/users/user-2', <PublicProfilePage />);

  expect(await screen.findByRole('heading', { name: 'Author' })).toBeInTheDocument();
  expect(screen.getByRole('main')).toHaveClass('profile-page');
  expect(screen.getByLabelText('Profile statistics')).toHaveClass('profile-stats');
  expect(screen.getByRole('region', { name: 'Polls by Author' })).toBeInTheDocument();
  expect(screen.getByText('@author')).toBeInTheDocument();
  expect(screen.getByText('Which option?')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Follow' }));
  expect(await screen.findByRole('button', { name: 'Following' })).toBeInTheDocument();
  const followers = within(screen.getByLabelText('Profile statistics')).getByText('Followers').closest('div');
  expect(followers).toHaveTextContent('5');
});

test('opens the selected poll comments route from the profile card', async () => {
  server.use(
    http.get('/users/user-2', () => HttpResponse.json({ user: profile })),
    http.get('/users/user-2/polls', () => HttpResponse.json({ items: [poll] })),
  );
  const user = userEvent.setup();
  renderPage('/users/user-2', <PublicProfilePage />);

  await user.click(await screen.findByRole('button', { name: 'Comments (0)' }));
  expect(await screen.findByText('Comments for selected poll')).toBeInTheDocument();
});

test('uploads an avatar and preserves edited profile fields in the authenticated session', async () => {
  const updatedUser = { ...currentUser, profile: { ...currentUser.profile, displayName: 'Renamed', bio: 'Updated bio.', countryCode: 'PL', avatarUrl: '/media/renamed.png' } };
  server.use(
    http.get('/auth/me', () => HttpResponse.json({ user: currentUser })),
    http.post('/profiles/me/avatar', () => HttpResponse.json({ user: updatedUser })),
    http.patch('/profiles/me', async ({ request }) => {
      expect(await request.json()).toEqual({ displayName: 'Renamed', bio: 'Updated bio.', countryCode: 'PL' });
      return HttpResponse.json({ user: updatedUser });
    }),
  );
  const user = userEvent.setup();
  renderPage('/me', <MyProfilePage />);

  const avatar = new File(['avatar'], 'avatar.png', { type: 'image/png' });
  await screen.findByLabelText('Display name');
  expect(screen.getByRole('form', { name: 'Edit profile' })).toHaveClass('form-panel');
  await user.upload(screen.getByLabelText('Avatar'), avatar);
  expect((await screen.findAllByAltText("Renamed's avatar")).length).toBeGreaterThan(0);
  await user.clear(screen.getByLabelText('Display name'));
  await user.type(screen.getByLabelText('Display name'), 'Renamed');
  await user.clear(screen.getByLabelText('Bio'));
  await user.type(screen.getByLabelText('Bio'), 'Updated bio.');
  await user.selectOptions(screen.getByLabelText('Country code'), 'PL');
  await user.click(screen.getByRole('button', { name: 'Save profile' }));

  expect(await screen.findByText('Renamed', { selector: 'span' })).toBeInTheDocument();
});

test('shows the account deletion action in My profile', async () => {
  server.use(http.get('/auth/me', () => HttpResponse.json({ user: currentUser })));
  renderPage('/me', <MyProfilePage />);

  expect(await screen.findByRole('heading', { name: 'Delete account' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Delete account' })).toHaveAttribute('href', '/account-deletion');
});

test('sends avatar uploads as FormData without a manually supplied content type', async () => {
  const send = vi.spyOn(apiClient, 'send').mockResolvedValue(currentUser);
  const avatar = new File(['avatar'], 'avatar.png', { type: 'image/png' });

  await uploadAvatar(avatar);

  expect(send).toHaveBeenCalledWith('/profiles/me/avatar', expect.objectContaining({ method: 'POST', body: expect.any(FormData) }), expect.any(Function));
  const [, init] = send.mock.calls[0];
  expect(init.headers).toBeUndefined();
  expect((init.body as FormData).get('avatar')).toBe(avatar);
  send.mockRestore();
});

test('renders all supported countries, hides clearing once set, and allows re-uploading the same filename', async () => {
  let uploads = 0;
  server.use(
    http.get('/auth/me', () => HttpResponse.json({ user: currentUser })),
    http.post('/profiles/me/avatar', () => {
      uploads += 1;
      return HttpResponse.json({
        user: { ...currentUser, profile: { ...currentUser.profile, avatarUrl: `/media/avatars/user-1?v=rev-${uploads}` } },
      });
    }),
  );
  const user = userEvent.setup();
  renderPage('/me', <MyProfilePage />);

  const countrySelect = await screen.findByLabelText('Country code');
  const optionValues = Array.from(countrySelect.querySelectorAll('option')).map((option) => option.getAttribute('value'));
  expect(optionValues).toEqual(['BY', 'LT', 'LV', 'PL', 'RU', 'UA', 'DE', 'GB', 'US']);

  const fileInput = screen.getByLabelText('Avatar') as HTMLInputElement;
  await user.upload(fileInput, new File(['first'], 'same-name.png', { type: 'image/png' }));
  expect(uploads).toBe(1);
  expect(fileInput.value).toBe('');

  await user.upload(fileInput, new File(['second'], 'same-name.png', { type: 'image/png' }));
  expect(uploads).toBe(2);
});

test('allows saving profile fields without sending an empty countryCode when country is unset', async () => {
  const userWithoutCountry = { ...currentUser, profile: { ...currentUser.profile, countryCode: null } };
  const payloads: unknown[] = [];
  server.use(
    http.get('/auth/me', () => HttpResponse.json({ user: userWithoutCountry })),
    http.patch('/profiles/me', async ({ request }) => {
      payloads.push(await request.json());
      return HttpResponse.json({ user: { ...userWithoutCountry, profile: { ...userWithoutCountry.profile, displayName: 'Updated' } } });
    }),
  );
  const user = userEvent.setup();
  renderPage('/me', <MyProfilePage />);

  const countrySelect = await screen.findByLabelText('Country code');
  expect(countrySelect).toHaveValue('');
  const displayNameInput = screen.getByLabelText('Display name');
  expect(displayNameInput).toHaveValue('Member');
  await user.clear(displayNameInput);
  await user.type(displayNameInput, 'Updated');
  await user.click(screen.getByRole('button', { name: 'Save profile' }));

  expect(await screen.findByText('Updated', { selector: 'span' })).toBeInTheDocument();
  expect(payloads).toEqual([{ displayName: 'Updated' }]);
});
