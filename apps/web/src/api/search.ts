import { apiClient } from './client';
import { decodeSearchPage, type SearchPage } from './models';

export function search(
  input: { q: string; type: 'all' | 'polls' | 'users'; sort: 'relevance' | 'newest' | 'popular'; cursor?: string },
  signal?: AbortSignal,
): Promise<SearchPage> {
  const params = new URLSearchParams({ q: input.q, type: input.type, sort: input.sort, limit: '20' });
  if (input.cursor) params.set('cursor', input.cursor);
  return apiClient.get(`/search?${params}`, decodeSearchPage, signal);
}
