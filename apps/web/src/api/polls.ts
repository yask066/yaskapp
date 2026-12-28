import { apiClient } from './client';
import {
  decodeClientCursorPage,
  decodePoll,
  decodePollComment,
  decodePollCommentRepliesPage,
  responseField,
  responseItems,
  type ClientCursorPage,
  type Poll,
  type PollComment,
  type PollCommentRepliesPage,
} from './models';

type PaginationRequestMetadata = {
  requestId?: string;
  pageNumber?: number;
  paginationAction?: 'initial' | 'append' | 'refetch' | 'retry' | 'refresh';
};

function paginationHeaders(metadata: PaginationRequestMetadata): HeadersInit {
  return {
    ...(metadata.requestId ? { 'x-request-id': metadata.requestId } : {}),
    ...(metadata.pageNumber && metadata.pageNumber > 0 ? { 'x-pagination-page': String(metadata.pageNumber) } : {}),
    ...(metadata.paginationAction ? { 'x-pagination-action': metadata.paginationAction } : {}),
  };
}

export function listPolls(input: { sort?: 'newest' | 'popular'; limit?: number } = {}, signal?: AbortSignal): Promise<Poll[]> {
  const params = new URLSearchParams({ limit: String(input.limit ?? 20) });
  if (input.sort && input.sort !== 'newest') params.set('sort', input.sort);
  return apiClient.get(`/polls?${params}`, (body) => responseItems(body, decodePoll), signal);
}

export function listPollsPage(
  input: { sort?: 'newest' | 'popular'; limit?: number; cursor?: string } & PaginationRequestMetadata = {},
  signal?: AbortSignal,
): Promise<ClientCursorPage<Poll>> {
  const params = new URLSearchParams({ limit: String(input.limit ?? 20) });
  if (input.sort && input.sort !== 'newest') params.set('sort', input.sort);
  if (input.cursor !== undefined) params.set('cursor', input.cursor);
  return apiClient.get(`/polls?${params}`, (body) => decodeClientCursorPage(body, decodePoll), signal, paginationHeaders(input));
}

export function listSubscriptionsPage(
  input: { limit?: number; cursor?: string } & PaginationRequestMetadata = {},
  signal?: AbortSignal,
): Promise<ClientCursorPage<Poll>> {
  const params = new URLSearchParams({ limit: String(input.limit ?? 20) });
  if (input.cursor !== undefined) params.set('cursor', input.cursor);
  return apiClient.get(`/polls/subscriptions?${params}`, (body) => decodeClientCursorPage(body, decodePoll), signal, paginationHeaders(input));
}

export function getPoll(pollId: string, signal?: AbortSignal): Promise<Poll> {
  return apiClient.get(`/polls/${encodeURIComponent(pollId)}`, (body) => responseField(body, 'poll', decodePoll), signal);
}

export function createPoll(input: { question: string; options: string[]; allowVoteCancellation: boolean; image?: File }): Promise<Poll> {
  const body = input.image ? createPollFormData(input) : JSON.stringify(input);
  return apiClient.send('/polls', { method: 'POST', ...(input.image ? {} : { headers: { 'content-type': 'application/json' } }), body }, (value) => responseField(value, 'poll', decodePoll));
}

function createPollFormData(input: { question: string; options: string[]; allowVoteCancellation: boolean; image?: File }): FormData {
  const formData = new FormData();
  formData.set('question', input.question);
  formData.set('options', JSON.stringify(input.options));
  formData.set('allowVoteCancellation', String(input.allowVoteCancellation));
  if (input.image) formData.set('image', input.image);
  return formData;
}

export function vote(pollId: string, optionId: string): Promise<Poll> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}/votes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ optionId }) }, (value) => responseField(value, 'poll', decodePoll));
}

export function cancelVote(pollId: string): Promise<Poll> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}/votes`, { method: 'DELETE' }, (value) => responseField(value, 'poll', decodePoll));
}

export function likePoll(pollId: string): Promise<Poll> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}/likes`, { method: 'POST' }, (value) => responseField(value, 'poll', decodePoll));
}

export function unlikePoll(pollId: string): Promise<Poll> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}/likes`, { method: 'DELETE' }, (value) => responseField(value, 'poll', decodePoll));
}

export function deletePoll(pollId: string): Promise<void> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}`, { method: 'DELETE' }, () => undefined);
}

export function listComments(pollId: string, signal?: AbortSignal): Promise<PollComment[]> {
  return apiClient.get(`/polls/${encodeURIComponent(pollId)}/comments?limit=50`, (body) => responseItems(body, decodePollComment), signal);
}

export function listCommentsPage(
  pollId: string,
  input: { limit?: number; order?: 'newest' | 'oldest'; cursor?: string } & PaginationRequestMetadata = {},
  signal?: AbortSignal,
): Promise<ClientCursorPage<PollComment>> {
  const params = new URLSearchParams({ limit: String(input.limit ?? 20), order: input.order ?? 'newest' });
  if (input.cursor !== undefined) params.set('cursor', input.cursor);
  return apiClient.get(`/polls/${encodeURIComponent(pollId)}/comments?${params}`, (body) => decodeClientCursorPage(body, decodePollComment), signal, paginationHeaders(input));
}

export function listCommentReplies(
  pollId: string,
  rootCommentId: string,
  input: { limit?: number; cursor?: string } & PaginationRequestMetadata = {},
  signal?: AbortSignal,
): Promise<PollCommentRepliesPage> {
  const params = new URLSearchParams({ limit: String(input.limit ?? 20) });
  if (input.cursor !== undefined) params.set('cursor', input.cursor);
  return apiClient.get(
    `/polls/${encodeURIComponent(pollId)}/comments/${encodeURIComponent(rootCommentId)}/replies?${params}`,
    decodePollCommentRepliesPage,
    signal,
    paginationHeaders(input),
  );
}

export function getComment(pollId: string, commentId: string, signal?: AbortSignal): Promise<PollComment> {
  return apiClient.get(
    `/polls/${encodeURIComponent(pollId)}/comments/${encodeURIComponent(commentId)}`,
    (value) => responseField(value, 'comment', decodePollComment),
    signal,
  );
}

export function createComment(
  pollId: string,
  body: string,
  parentCommentId?: string,
): Promise<{ comment: PollComment; poll: Poll }> {
  return apiClient.send(
    `/polls/${encodeURIComponent(pollId)}/comments`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body, ...(parentCommentId === undefined ? {} : { parentCommentId }) }),
    },
    (value) => ({
      comment: responseField(value, 'comment', decodePollComment),
      poll: responseField(value, 'poll', decodePoll),
    }),
  );
}

export function likeComment(pollId: string, commentId: string): Promise<PollComment> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}/comments/${encodeURIComponent(commentId)}/likes`, { method: 'POST' }, (value) => responseField(value, 'comment', decodePollComment));
}

export function unlikeComment(pollId: string, commentId: string): Promise<PollComment> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}/comments/${encodeURIComponent(commentId)}/likes`, { method: 'DELETE' }, (value) => responseField(value, 'comment', decodePollComment));
}

export function deleteComment(pollId: string, commentId: string): Promise<void> {
  return apiClient.send(`/polls/${encodeURIComponent(pollId)}/comments/${encodeURIComponent(commentId)}`, { method: 'DELETE' }, () => undefined);
}
