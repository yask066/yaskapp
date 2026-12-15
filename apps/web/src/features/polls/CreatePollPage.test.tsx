import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { CreatePollPage } from './CreatePollPage';
import { paginationQueryKey } from '../../core/pagination/pagination-state';

vi.mock('../../app/session-provider', () => ({
  useSession: () => ({ status: 'authenticated', user: { id: 'user-1' }, sessionEpoch: 0 }),
}));

const createdPoll = {
  id: 'poll-2', author: { id: 'user-1', username: 'member', displayName: 'Member', avatarObjectKey: null, avatarUrl: null },
  question: 'Where should we meet?', imageUrl: '/media/polls/poll-2',
  options: [{ id: 'option-1', text: 'Park', position: 0, votesCount: 0 }, { id: 'option-2', text: 'Cafe', position: 1, votesCount: 0 }],
  votesCount: 0, commentsCount: 0, likesCount: 0, viewerHasLiked: false, allowVoteCancellation: true,
  createdAt: '2026-09-06T12:00:00.000Z', viewerVoteOptionId: null, endsAt: null,
};
const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

test('prepends the returned poll before returning to the feed after creation', async () => {
  server.use(http.post('/polls', async ({ request }) => {
    expect(await request.json()).toEqual({ question: 'Where should we meet?', options: ['Park', 'Cafe'], allowVoteCancellation: true });
    return HttpResponse.json({ poll: createdPoll }, { status: 201 });
  }));
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const feedKey = paginationQueryKey({ surface: 'feed', sessionEpoch: 0, userId: 'user-1', sort: 'newest' });
  queryClient.setQueryData(feedKey, {
    pages: [{ items: [], nextCursor: null, paginationSupported: true }],
    pageParams: [null],
  });
  const user = userEvent.setup();

  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/polls/new']}>
        <Routes>
          <Route path="/polls/new" element={<CreatePollPage />} />
          <Route path="/" element={<h1>Feed</h1>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  await user.type(screen.getByLabelText('Question'), 'Where should we meet?');
  await user.type(screen.getByLabelText('Option 1'), 'Park');
  await user.type(screen.getByLabelText('Option 2'), 'Cafe');
  await user.click(screen.getByRole('button', { name: 'Create poll' }));

  expect(await screen.findByRole('heading', { name: 'Feed' })).toBeInTheDocument();
  await waitFor(() => expect(
    queryClient.getQueryData<{ pages: Array<{ items: Array<typeof createdPoll> }> }>(feedKey)?.pages[0]?.items[0],
  ).toEqual(createdPoll));
});

test('groups the poll editor into focused form sections', () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/polls/new']}>
        <Routes><Route path="/polls/new" element={<CreatePollPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(screen.getByRole('main')).toHaveClass('focused-page', 'poll-editor');
  expect(screen.getByRole('form', { name: 'Create a poll' })).toHaveClass('form-panel');
  expect(screen.getByRole('group', { name: 'Options' })).toHaveClass('poll-editor__options');
});

test('shows validation errors only after the first submit attempt', async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/polls/new']}>
        <Routes><Route path="/polls/new" element={<CreatePollPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Create poll' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Question must contain 1 to 280 characters.');
});
