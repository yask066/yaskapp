import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useReducer, useRef } from 'react';
import { cancelVote as cancelPollVote, deletePoll as deletePollRequest, likePoll, unlikePoll, vote as votePoll } from '../../api/polls';
import type { Poll } from '../../api/models';
import { ApiError } from '../../api/client';
import { beginPollOperation, deleteCachedPoll, finishPollOperation, ingestPoll, isPollOperationPending, pollSessionEpoch, reconcilePoll } from './poll-state';
import { useOptionalSession } from '../../app/session-provider';

export function replaceCachedPoll(queryClient: ReturnType<typeof useQueryClient>, poll: Poll, viewerId: string | null = null) {
  ingestPoll(queryClient, poll, 'mutation', viewerId);
}

export function removeCachedPoll(queryClient: ReturnType<typeof useQueryClient>, pollId: string) {
  deleteCachedPoll(queryClient, pollId);
}

export function mutationErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'poll_closed') return 'This poll is closed. Voting changes are no longer available.';
    if (error.code === 'vote_cancellation_not_allowed') return 'The poll author does not allow vote cancellation.';
    return error.message;
  }
  return 'The request could not be completed.';
}

export function isAmbiguousMutationError(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
}

export function usePollMutations() {
  const queryClient = useQueryClient();
  const session = useOptionalSession();
  const [, rerender] = useReducer((value: number) => value + 1, 0);
  const pendingVoteOptions = useRef(new Map<string, string>());
  const epoch = pollSessionEpoch(queryClient);
  const viewerId = session?.user?.id ?? null;
  type OperationRequest = { pollId: string; token: string; epoch: number; optionId?: string; run: () => Promise<Poll> };
  const operationCallbacks = (action: 'vote' | 'like') => ({
    mutationFn: (request: OperationRequest) => request.run(),
    onSuccess: (poll: Poll, request: OperationRequest) => { if (pollSessionEpoch(queryClient) === request.epoch) ingestPoll(queryClient, poll, 'mutation', viewerId ?? '__mutation_viewer__', request.epoch); },
    onError: (error: Error, request: OperationRequest) => {
      if (isAmbiguousMutationError(error)) void reconcilePoll(queryClient, request.pollId, viewerId ?? '__mutation_viewer__', request.epoch);
    },
    onSettled: (_data: Poll | undefined, _error: Error | null, request: OperationRequest) => {
      if (action === 'vote') pendingVoteOptions.current.delete(request.pollId);
      finishPollOperation(queryClient, request.pollId, action, request.token);
      rerender();
    },
  });
  const voteMutation = useMutation(operationCallbacks('vote'));
  const likeMutation = useMutation(operationCallbacks('like'));
  const deleteMutation = useMutation({
    mutationFn: ({ pollId }: { pollId: string; epoch: number; onSuccess?: () => void }) => deletePollRequest(pollId),
    onSuccess: (_, { pollId, epoch: requestEpoch, onSuccess }) => {
      if (pollSessionEpoch(queryClient) !== requestEpoch) return;
      onSuccess?.();
      removeCachedPoll(queryClient, pollId);
    },
    onError: (error, { pollId, epoch: requestEpoch }) => {
      if (isAmbiguousMutationError(error)) void reconcilePoll(queryClient, pollId, viewerId, requestEpoch);
    },
  });
  const error = [voteMutation, likeMutation, deleteMutation].find((mutation) => mutation.variables?.epoch === epoch && mutation.error)?.error;

  const voteMutationFn = voteMutation.mutate;
  const likeMutationFn = likeMutation.mutate;
  const deleteMutationFn = deleteMutation.mutate;
  const runAction = useCallback((action: 'vote' | 'like', pollId: string, run: () => Promise<Poll>, optionId?: string) => {
    const token = beginPollOperation(queryClient, pollId, action);
    if (!token) return;
    if (action === 'vote' && optionId) pendingVoteOptions.current.set(pollId, optionId);
    const operationEpoch = pollSessionEpoch(queryClient);
    rerender();
    (action === 'vote' ? voteMutationFn : likeMutationFn)({ pollId, token, epoch: operationEpoch, optionId, run });
  }, [likeMutationFn, queryClient, voteMutationFn]);

  const vote = useCallback(({ pollId, optionId }: { pollId: string; optionId: string }) => runAction('vote', pollId, () => votePoll(pollId, optionId), optionId), [runAction]);
  const cancelVote = useCallback((pollId: string) => runAction('vote', pollId, () => cancelPollVote(pollId)), [runAction]);
  const toggleLike = useCallback(({ pollId, viewerHasLiked }: { pollId: string; viewerHasLiked: boolean }) => runAction('like', pollId, () => viewerHasLiked ? unlikePoll(pollId) : likePoll(pollId)), [runAction]);
  const deletePoll = useCallback((pollId: string, options?: { onSuccess?: () => void }) => deleteMutationFn({ pollId, epoch, onSuccess: options?.onSuccess }), [deleteMutationFn, epoch]);
  const isVoting = useCallback((pollId: string) => isPollOperationPending(queryClient, pollId, 'vote'), [queryClient]);
  const pendingVoteOptionId = useCallback((pollId: string) => isPollOperationPending(queryClient, pollId, 'vote') ? pendingVoteOptions.current.get(pollId) ?? null : null, [queryClient]);
  const isLiking = useCallback((pollId: string) => isPollOperationPending(queryClient, pollId, 'like'), [queryClient]);

  return {
    vote,
    cancelVote,
    toggleLike,
    deletePoll,
    isVoting,
    pendingVoteOptionId,
    isLiking,
    isPending: [voteMutation, likeMutation, deleteMutation].some((mutation) => mutation.variables?.epoch === epoch && mutation.isPending),
    error: error ? mutationErrorMessage(error) : null,
  };
}
