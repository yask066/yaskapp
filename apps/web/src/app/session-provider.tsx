import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { focusManager, onlineManager, useQueryClient } from '@tanstack/react-query';
import { getMe, login, logout, register } from '../api/auth';
import { ApiError, apiClient } from '../api/client';
import type { AuthUser } from '../api/models';
import { reconcileCachedPolls, resetPollSession } from '../features/polls/poll-state';
import { clearEntryMotionRegistry } from '../core/motion/entry-motion-registry';
import { clearPrivateBrowserStorage, loadAccountDeletionReceiptState } from '../features/account-deletion/account-deletion-receipt';
import { replaceCurrentPageWithDeletionStatus, subscribeToAccountDeletion } from '../features/account-deletion/account-deletion-tabs';

type SessionStatus = 'loading' | 'authenticated' | 'anonymous';

export interface SessionState {
  status: SessionStatus;
  user: AuthUser | null;
  sessionEpoch: number;
  accountDeletionPending: boolean;
  accountDeletionReceiptExpired: boolean;
  signIn(input: { login: string; password: string }): Promise<void>;
  register(input: { email: string; username: string; password: string; countryCode: string; displayName?: string }): Promise<void>;
  signOut(): void;
  completeAccountDeletion(): Promise<void>;
  setAccountDeletionPending(pending: boolean): Promise<void>;
  updateUser(user: AuthUser): void;
  reconcilePolls(): Promise<void>;
}

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<SessionStatus>('loading');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [initialReceiptState] = useState(() => loadAccountDeletionReceiptState());
  const [accountDeletionPending, setAccountDeletionPendingState] = useState(() => Boolean(initialReceiptState.receipt || initialReceiptState.expired));
  const [accountDeletionReceiptExpired, setAccountDeletionReceiptExpired] = useState(initialReceiptState.expired);
  const requestEpoch = useRef(0);
  const statusRef = useRef<SessionStatus>(status);
  statusRef.current = status;
  const logoutInFlight = useRef<Promise<void> | null>(null);

  const clearSession = useCallback(() => {
    clearEntryMotionRegistry();
    requestEpoch.current += 1;
    apiClient.cancelSessionRequests();
    setSessionEpoch((epoch) => epoch + 1);
    resetPollSession(queryClient);
    queryClient.clear();
    setUser(null);
    statusRef.current = 'anonymous';
    setStatus('anonymous');
  }, [queryClient]);

  const handleUnauthorized = useCallback(() => {
    if (statusRef.current === 'anonymous') return;
    clearSession();
  }, [clearSession]);

  const completeAccountDeletion = useCallback(async () => {
    setAccountDeletionPendingState(true);
    requestEpoch.current += 1;
    apiClient.cancelSessionRequests();
    await queryClient.cancelQueries();
    clearEntryMotionRegistry();
    setSessionEpoch((epoch) => epoch + 1);
    resetPollSession(queryClient);
    queryClient.clear();
    setUser(null);
    statusRef.current = 'anonymous';
    setStatus('anonymous');
    clearPrivateBrowserStorage();
  }, [queryClient]);

  const setAccountDeletionPending = useCallback(async (pending: boolean) => {
    setAccountDeletionPendingState(pending);
    if (!pending) setAccountDeletionReceiptExpired(false);
    if (pending) {
      requestEpoch.current += 1;
      apiClient.cancelSessionRequests();
      await queryClient.cancelQueries();
      clearEntryMotionRegistry();
      setSessionEpoch((epoch) => epoch + 1);
      resetPollSession(queryClient);
      queryClient.clear();
      setUser(null);
      statusRef.current = 'anonymous';
      setStatus('anonymous');
      clearPrivateBrowserStorage();
    }
  }, [queryClient]);

  useEffect(() => {
    const epoch = ++requestEpoch.current;
    const controller = new AbortController();
    apiClient.setOnUnauthorized(handleUnauthorized);
    if (accountDeletionPending) {
      setUser(null);
      statusRef.current = 'anonymous';
      setStatus('anonymous');
      return () => {
        requestEpoch.current += 1;
        controller.abort();
        apiClient.cancelSessionRequests();
        apiClient.setOnUnauthorized(null);
      };
    }
    void getMe(controller.signal).then((currentUser) => {
      if (requestEpoch.current !== epoch) return;
      setUser(currentUser);
      statusRef.current = 'authenticated';
      setStatus('authenticated');
    }).catch((error: unknown) => {
      if (requestEpoch.current !== epoch) return;
      if (error instanceof ApiError && error.status === 401) {
        handleUnauthorized();
        return;
      }
      statusRef.current = 'anonymous';
      setStatus('anonymous');
    });
    return () => {
      requestEpoch.current += 1;
      controller.abort();
      apiClient.cancelSessionRequests();
      apiClient.setOnUnauthorized(null);
    };
  }, [accountDeletionPending, handleUnauthorized]);

  const establishSession = useCallback((nextUser: AuthUser) => {
    clearEntryMotionRegistry();
    requestEpoch.current += 1;
    apiClient.cancelSessionRequests();
    setSessionEpoch((epoch) => epoch + 1);
    resetPollSession(queryClient);
    queryClient.clear();
    setUser(nextUser);
    statusRef.current = 'authenticated';
    setStatus('authenticated');
  }, [queryClient]);

  const authenticate = useCallback(async (run: () => Promise<AuthUser>) => {
    const epoch = ++requestEpoch.current;
    apiClient.cancelSessionRequests();
    try {
      if (logoutInFlight.current) {
        await logoutInFlight.current;
        if (requestEpoch.current !== epoch) return;
      }
      const nextUser = await run();
      if (requestEpoch.current === epoch) establishSession(nextUser);
    } catch (error) {
      if (requestEpoch.current === epoch) {
        setStatus((current) => {
          const next = current === 'loading' ? 'anonymous' : current;
          statusRef.current = next;
          return next;
        });
      }
      throw error;
    }
  }, [establishSession]);

  const reconcilePolls = useCallback(() => status === 'loading' || accountDeletionPending ? Promise.resolve() : reconcileCachedPolls(queryClient, user?.id ?? null), [accountDeletionPending, queryClient, status, user?.id]);
  useEffect(() => {
    const unfocus = focusManager.subscribe((focused) => { if (focused && onlineManager.isOnline()) void reconcilePolls(); });
    const unonline = onlineManager.subscribe((online) => { if (online && focusManager.isFocused()) void reconcilePolls(); });
    return () => { unfocus(); unonline(); };
  }, [reconcilePolls, sessionEpoch]);

  useEffect(() => subscribeToAccountDeletion(() => {
    void completeAccountDeletion().then(() => {
      replaceCurrentPageWithDeletionStatus();
    }).catch(() => {
      replaceCurrentPageWithDeletionStatus(true);
    });
  }), [completeAccountDeletion]);

  const signOut = useCallback(() => {
    clearSession();
    const request = logout().catch(() => undefined).finally(() => {
      if (logoutInFlight.current === request) logoutInFlight.current = null;
    });
    logoutInFlight.current = request;
  }, [clearSession]);

  const value = useMemo<SessionState>(() => ({
    status, user, sessionEpoch, accountDeletionReceiptExpired,
    signIn: (input) => authenticate(() => login(input)),
    register: (input) => authenticate(() => register(input)),
    signOut,
    completeAccountDeletion, accountDeletionPending, setAccountDeletionPending,
    updateUser: setUser, reconcilePolls,
  }), [accountDeletionPending, accountDeletionReceiptExpired, authenticate, completeAccountDeletion, reconcilePolls, sessionEpoch, setAccountDeletionPending, signOut, status, user]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used within a SessionProvider.');
  return value;
}

// This hook is also consumed by isolated feature tests without a session provider.
// eslint-disable-next-line react-refresh/only-export-components
export function useOptionalSession(): SessionState | null {
  return useContext(SessionContext);
}
