import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useNavigationType, useSearchParams } from 'react-router-dom';
import { search } from '../../api/search';
import type { SearchResult } from '../../api/models';
import { PollCard } from '../../components/PollCard';
import { Avatar } from '../../components/Avatar';
import { AsyncState } from '../../components/AsyncState';
import { ContentEntryTransition } from '../../components/ContentEntryTransition';
import { useSession } from '../../app/session-provider';
import { fetchPollQuery } from '../polls/poll-state';
import { usePollMutations } from '../polls/usePollMutations';
import { useListScrollState } from '../../core/scroll/useListScrollState';
import { EntryMotion } from '../../core/motion/EntryMotion';

type SearchType = 'all' | 'polls' | 'users';
type SearchSort = 'relevance' | 'newest' | 'popular';

function searchResultKey(item: SearchResult): string {
  return item.type === 'poll' ? `poll:${item.poll.id}` : `user:${item.user.id}`;
}

export function SearchPage() {
  const { user, status, sessionEpoch } = useSession();
  const navigationType = useNavigationType();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pollMutations = usePollMutations();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState(() => searchParams.get('q') ?? '');
  const [type, setType] = useState<SearchType>(() => searchParams.get('type') === 'polls' || searchParams.get('type') === 'users' ? searchParams.get('type') as SearchType : 'all');
  const [sort, setSort] = useState<SearchSort>(() => searchParams.get('sort') === 'newest' || searchParams.get('sort') === 'popular' ? searchParams.get('sort') as SearchSort : 'relevance');
  const submittedQ = searchParams.get('q')?.trim() || '';
  const submittedType = searchParams.get('type') === 'polls' || searchParams.get('type') === 'users' ? searchParams.get('type') as SearchType : 'all';
  const submittedSort = searchParams.get('sort') === 'newest' || searchParams.get('sort') === 'popular' ? searchParams.get('sort') as SearchSort : 'relevance';
  const localClearRef = useRef(false);
  useEffect(() => {
    if (submittedQ) {
      localClearRef.current = false;
      setQuery(submittedQ);
      setType(submittedType);
      setSort(submittedSort);
      return;
    }
    if (localClearRef.current) {
      localClearRef.current = false;
      return;
    }
    setQuery('');
    setType('all');
    setSort('relevance');
  }, [submittedQ, submittedType, submittedSort]);
  const submitted = submittedQ.length >= 2 ? { q: submittedQ, type: submittedType, sort: submittedSort } : null;
  const searchQuery = useInfiniteQuery({
    queryKey: ['search', sessionEpoch, submitted],
    queryFn: ({ pageParam, signal }) => fetchPollQuery(
      queryClient,
      user?.id ?? null,
      () => search({ ...submitted!, ...(pageParam ? { cursor: pageParam } : {}) }, signal),
      false,
      signal,
    ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: submitted !== null && status !== 'loading',
    retry: false,
  });
  const items = useMemo(() => {
    const pages = searchQuery.data?.pages ?? [];
    const seen = new Set<string>();
    const deduped: SearchResult[] = [];
    for (const page of pages) {
      for (const item of page.items) {
        const key = searchResultKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
      }
    }
    return deduped;
  }, [searchQuery.data?.pages]);
  const resultIds = items.map(searchResultKey);
  const searchScroll = useListScrollState(
    { userId: user?.id ?? null, route: '/search', list: 'search-results', query: submitted?.q ?? '', filter: submitted?.type ?? type, sort: submitted?.sort ?? sort },
    { itemIds: resultIds, restoreFocusOnPop: navigationType === 'POP' },
  );
  const searchEntryContext = `search:${sessionEpoch}:${user?.id ?? 'anonymous'}:${submitted?.q ?? ''}:${submitted?.type ?? 'all'}:${submitted?.sort ?? 'relevance'}`;
  const clearSubmitted = () => {
    if (!submitted) return;
    localClearRef.current = true;
    setSearchParams({}, { replace: true });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (query.trim().length < 2) return;
    if (submitted?.q === query.trim() && submitted.type === type && submitted.sort === sort) void searchQuery.refetch();
    else setSearchParams({ q: query.trim(), type, sort }, { replace: true });
  };

  return (
    <main id="main-content" className="search-page">
      <header className="page-heading"><div><p className="eyebrow">Explore</p><h1>Search</h1></div></header>
      <form className="search-panel" role="search" onSubmit={submit}>
        <label>Search<input placeholder="Search polls, users or topics…" value={query} onChange={(event) => { setQuery(event.target.value); clearSubmitted(); }} minLength={2} maxLength={100} required /></label>
        <label>Result type<select value={type} onChange={(event) => { setType(event.target.value as SearchType); clearSubmitted(); }}><option value="all">All</option><option value="polls">Polls</option><option value="users">Users</option></select></label>
        <label>Sort<select value={sort} onChange={(event) => { setSort(event.target.value as SearchSort); clearSubmitted(); }}><option value="relevance">Relevance</option><option value="newest">Newest</option><option value="popular">Popular</option></select></label>
        <div className="search-actions"><button className="button button--primary" type="submit" disabled={searchQuery.isFetching || query.trim().length < 2 || status === 'loading'}>Search</button></div>
      </form>
      <div className="segmented-tabs" role="tablist" aria-label="Search result type">
        {(['all', 'polls', 'users'] as const).map((value) => <button key={value} type="button" role="tab" aria-selected={type === value} onClick={() => { if (value !== type) { setType(value); clearSubmitted(); } }}>{value === 'all' ? 'All' : value === 'polls' ? 'Polls' : 'Users'}</button>)}
      </div>
      {pollMutations.error ? <p className="inline-alert" role="alert">{pollMutations.error}</p> : null}
      {searchQuery.isError && !searchQuery.data ? <AsyncState state="error" error={searchQuery.error} onRetry={() => void searchQuery.refetch()} /> : null}
      {searchQuery.data && items.length === 0 ? <AsyncState state="empty" emptyMessage="No matching results. Try a different search." /> : null}
      <ContentEntryTransition loading={searchQuery.isFetching && !searchQuery.data} kind={submittedType === 'users' ? 'user' : 'poll'} rows={2}>
      <div className="search-results" ref={searchScroll.listRef} aria-busy={searchQuery.isFetching}>
        <section className="feed-list" aria-label="Poll results">
          {items.filter((item): item is Extract<SearchResult, { type: 'poll' }> => item.type === 'poll').map((item, index) => <EntryMotion key={`poll-${item.poll.id}`} contextKey={searchEntryContext} itemId={`poll:${item.poll.id}`} visible indexInBatch={index}>
            <PollCard poll={item.poll} listItemId={`poll:${item.poll.id}`} viewerId={user?.id} isVoting={pollMutations.isVoting(item.poll.id)} pendingOptionId={pollMutations.pendingVoteOptionId(item.poll.id)} isLiking={pollMutations.isLiking(item.poll.id)} onVote={user ? (id, optionId) => pollMutations.vote({ pollId: id, optionId }) : undefined} onCancelVote={user ? pollMutations.cancelVote : undefined} onLike={user ? (id, viewerHasLiked) => pollMutations.toggleLike({ pollId: id, viewerHasLiked }) : undefined} onDelete={user ? pollMutations.deletePoll : undefined} onOpenComments={(openedPoll) => navigate(`/polls/${openedPoll.id}`)} />
          </EntryMotion>)}
        </section>
        <section className="people-results" aria-label="User results">
          {items.filter((item): item is Extract<SearchResult, { type: 'user' }> => item.type === 'user').map((item, index) => <EntryMotion key={`user-${item.user.id}`} contextKey={searchEntryContext} itemId={`user:${item.user.id}`} visible indexInBatch={index}>
            <article className="profile-result" data-list-item-id={`user:${item.user.id}`} tabIndex={-1}><Avatar name={item.user.profile.displayName || item.user.username} src={item.user.profile.avatarUrl} /><div><Link to={`/users/${item.user.id}`}>{item.user.profile.displayName || item.user.username}</Link><p>@{item.user.username}</p></div></article>
          </EntryMotion>)}
        </section>
      </div>
      </ContentEntryTransition>
      {searchQuery.hasNextPage ? <div className="pagination-footer">
        {searchQuery.isFetchNextPageError ? <p role="alert">{searchQuery.error?.message || 'Could not load more results.'}</p> : null}
        <button type="button" disabled={searchQuery.isFetchingNextPage} onClick={() => void searchQuery.fetchNextPage({ cancelRefetch: false })}>
          {searchQuery.isFetchingNextPage ? 'Loading more results…' : searchQuery.isFetchNextPageError ? 'Retry loading more' : 'Load more'}
        </button>
      </div> : null}
      {searchQuery.isError && searchQuery.data && !searchQuery.isFetchNextPageError ? <AsyncState state="error" error={searchQuery.error} onRetry={() => void searchQuery.refetch()} /> : null}{searchQuery.isFetching && searchQuery.data && !searchQuery.isFetchingNextPage ? <AsyncState state="refreshing" kind={submittedType === 'users' ? 'user' : 'poll'} /> : null}
    </main>
  );
}
