import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type { NotificationItem, NotificationRealtimeEventV1 } from '@yaskapp/shared';
import { getUnreadCount, listNotifications, markAllNotificationsRead, markNotificationRead } from '../../api/notifications';
import { useSession } from '../../app/session-provider';
import { NotificationRealtimeClient, type RealtimeConnectionStatus, createRealtimeUrl } from './realtime-client';
import { replaceCurrentPageWithDeletionStatus } from '../account-deletion/account-deletion-tabs';

export interface NotificationStoreState {
  itemsById: Record<string, NotificationItem>;
  ids: string[];
  pendingIds: string[];
  unreadCount: number;
  nextCursor: string | null;
  unreadNextCursor?: string | null;
  hasLoadedMore?: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasLoaded: boolean;
}

// eslint-disable-next-line react-refresh/only-export-components
export const initialNotificationState: NotificationStoreState = {
  itemsById: {}, ids: [], pendingIds: [], unreadCount: 0, nextCursor: null, unreadNextCursor: null, hasLoadedMore: false,
  loading: false, loadingMore: false, error: null, hasLoaded: false,
};

type NotificationAction =
  | { type: 'reset' }
  | { type: 'merge'; items: NotificationItem[]; unreadCount: number; nextCursor: string | null; unreadOnly?: boolean; fromLoadMore?: boolean }
  | { type: 'unreadCount'; unreadCount: number }
  | { type: 'reconcile'; items: NotificationItem[]; unreadCount: number; nextCursor: string | null; unreadOnly?: boolean }
  | { type: 'createdEvent'; item: NotificationItem; unreadCount: number; atTop: boolean }
  | { type: 'readEvent'; notificationId: string; readAt: string; unreadCount: number }
  | { type: 'readAllEvent'; readAt: string }
  | { type: 'optimisticRead'; notificationId: string; readAt: string }
  | { type: 'optimisticReadAll'; readAt: string }
  | { type: 'clearPending' }
  | { type: 'rollback'; snapshot: NotificationStoreState }
  | { type: 'loading'; value: boolean; loadingMore?: boolean }
  | { type: 'error'; message: string | null };

function timestamp(value: string | null): number {
  return value ? Date.parse(value) : Number.NEGATIVE_INFINITY;
}

function sortIds(itemsById: Record<string, NotificationItem>): string[] {
  return Object.values(itemsById)
    .sort((left, right) => timestamp(right.createdAt) - timestamp(left.createdAt) || right.id.localeCompare(left.id))
    .map((item) => item.id);
}

function mergeItem(existing: NotificationItem | undefined, incoming: NotificationItem, authoritative: boolean): NotificationItem {
  if (!existing) return incoming;
  if (authoritative) return incoming;
  const existingReadAt = timestamp(existing.readAt);
  const incomingReadAt = timestamp(incoming.readAt);
  return {
    ...existing,
    ...incoming,
    readAt: incomingReadAt >= existingReadAt ? incoming.readAt : existing.readAt,
  };
}

function mergeItems(state: NotificationStoreState, items: NotificationItem[], authoritative: boolean): NotificationStoreState {
  const itemsById = { ...state.itemsById };
  for (const item of items) itemsById[item.id] = mergeItem(itemsById[item.id], item, authoritative);
  const itemIds = new Set(items.map((item) => item.id));
  return {
    ...state,
    itemsById,
    ids: sortIds(itemsById),
    pendingIds: state.pendingIds.filter((id) => !itemIds.has(id)),
    hasLoaded: true,
  };
}

// eslint-disable-next-line react-refresh/only-export-components
export function notificationReducer(state: NotificationStoreState, action: NotificationAction): NotificationStoreState {
  switch (action.type) {
    case 'reset': return initialNotificationState;
    case 'loading': return { ...state, loading: action.value, loadingMore: action.value && Boolean(action.loadingMore), error: action.value ? null : state.error };
    case 'error': return { ...state, loading: false, loadingMore: false, error: action.message };
    case 'unreadCount': return { ...state, unreadCount: action.unreadCount, loading: false, loadingMore: false, error: null };
    case 'rollback': return action.snapshot;
    case 'clearPending': return { ...state, pendingIds: [] };
    case 'merge': return {
      ...mergeItems(state, action.items, false),
      unreadCount: action.unreadCount,
      nextCursor: action.unreadOnly ? state.nextCursor : action.nextCursor,
      unreadNextCursor: action.unreadOnly ? action.nextCursor : state.unreadNextCursor,
      hasLoadedMore: action.unreadOnly ? state.hasLoadedMore : Boolean(state.hasLoadedMore || action.fromLoadMore),
      loading: false,
      loadingMore: false,
      error: null,
    };
    case 'reconcile': return {
      ...mergeItems(state, action.items, true),
      unreadCount: action.unreadCount,
      nextCursor: action.unreadOnly
        ? state.nextCursor
        : (state.hasLoadedMore ? state.nextCursor : action.nextCursor),
      unreadNextCursor: action.unreadOnly ? action.nextCursor : state.unreadNextCursor,
      loading: false,
      loadingMore: false,
      error: null,
    };
    case 'createdEvent': {
      const existed = Boolean(state.itemsById[action.item.id]);
      const latestLoaded = state.ids[0] ? state.itemsById[state.ids[0]] : undefined;
      const olderThanLoadedPage = Boolean(
        state.hasLoaded && latestLoaded &&
        timestamp(action.item.createdAt) < timestamp(latestLoaded.createdAt)
      );
      const merged = mergeItems(state, [action.item], false);
      const pendingIds = action.atTop
        ? merged.pendingIds.filter((id) => id !== action.item.id)
        : [...new Set([...state.pendingIds, action.item.id])];
      return {
        ...merged,
        pendingIds,
        unreadCount: existed || olderThanLoadedPage ? state.unreadCount : action.unreadCount,
      };
    }
    case 'readEvent': {
      const current = state.itemsById[action.notificationId];
      if (current && timestamp(action.readAt) < timestamp(current.readAt)) return state;
      if (!current) return { ...state, unreadCount: Math.min(state.unreadCount, action.unreadCount) };
      return {
        ...state,
        itemsById: { ...state.itemsById, [current.id]: { ...current, readAt: action.readAt } },
        unreadCount: action.unreadCount,
      };
    }
    case 'readAllEvent': {
      let hasNewerUnreadItem = false;
      const itemsById = Object.fromEntries(Object.entries(state.itemsById).map(([id, item]) => {
        if (timestamp(item.createdAt) > timestamp(action.readAt)) {
          if (!item.readAt) hasNewerUnreadItem = true;
          return [id, item];
        }
        return [id, timestamp(action.readAt) >= timestamp(item.readAt) ? { ...item, readAt: action.readAt } : item];
      }));
      return { ...state, itemsById, unreadCount: hasNewerUnreadItem ? state.unreadCount : 0 };
    }
    case 'optimisticRead': {
      const item = state.itemsById[action.notificationId];
      if (!item || item.readAt) return state;
      return { ...state, itemsById: { ...state.itemsById, [item.id]: { ...item, readAt: action.readAt } }, unreadCount: Math.max(0, state.unreadCount - 1) };
    }
    case 'optimisticReadAll': {
      const itemsById = Object.fromEntries(Object.entries(state.itemsById).map(([id, item]) => [id, item.readAt ? item : { ...item, readAt: action.readAt }]));
      return { ...state, itemsById, unreadCount: 0 };
    }
  }
}

export interface NotificationStoreActions {
  reconcile(options?: { unreadOnly?: boolean }): Promise<void>;
  loadMore(options?: { unreadOnly?: boolean }): Promise<void>;
  markRead(notificationId: string): Promise<void>;
  markAllRead(): Promise<void>;
  applyRealtime(event: NotificationRealtimeEventV1, atTop?: boolean): void;
  clearPending(): void;
}

export interface NotificationStoreContextValue extends NotificationStoreState {
  actions: NotificationStoreActions;
  realtimeStatus: RealtimeConnectionStatus;
}

const NotificationContext = createContext<NotificationStoreContextValue | null>(null);

export function NotificationProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  const sessionStatus = session.status;
  const sessionEpoch = session.sessionEpoch;
  const accountDeletionPending = session.accountDeletionPending;
  const completeAccountDeletion = session.completeAccountDeletion;
  const signOutSession = session.signOut;
  const reconcileSessionPolls = session.reconcilePolls;
  const userId = session.user?.id;
  const [state, dispatch] = useReducer(notificationReducer, initialNotificationState);
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeConnectionStatus>('idle');
  const epoch = useRef(0);
  const sessionIdentity = `${sessionStatus}:${userId ?? ''}:${sessionEpoch}`;
  const sessionIdentityRef = useRef(sessionIdentity);
  sessionIdentityRef.current = sessionIdentity;
  const stateRef = useRef(state);
  const reconcileFlight = useRef<{ epoch: number; unreadOnly: boolean; promise: Promise<void> } | null>(null);
  stateRef.current = state;

  useEffect(() => {
    const currentEpoch = ++epoch.current;
    const currentSessionIdentity = sessionIdentity;
    const controller = new AbortController();
    dispatch({ type: 'reset' });
    if (sessionStatus !== 'authenticated' || accountDeletionPending || !userId) return () => controller.abort();
    dispatch({ type: 'loading', value: true });
    void getUnreadCount(controller.signal).then(({ unreadCount }) => {
      if (epoch.current === currentEpoch && sessionIdentityRef.current === currentSessionIdentity) {
        dispatch({ type: 'unreadCount', unreadCount });
      }
    }).catch(() => {
      if (epoch.current === currentEpoch && sessionIdentityRef.current === currentSessionIdentity && !controller.signal.aborted) {
        dispatch({ type: 'loading', value: false });
      }
    });
    return () => controller.abort();
  }, [accountDeletionPending, sessionEpoch, sessionIdentity, sessionStatus, userId]);

  const reconcile = useCallback(async (options?: { unreadOnly?: boolean }) => {
    const unreadOnly = Boolean(options?.unreadOnly);
    const currentEpoch = epoch.current;
    const currentSessionIdentity = sessionIdentityRef.current;
    if (reconcileFlight.current?.epoch === currentEpoch && reconcileFlight.current.unreadOnly === unreadOnly) {
      return reconcileFlight.current.promise;
    }
    dispatch({ type: 'loading', value: true });
    const request = Promise.resolve().then(async () => {
      try {
        const response = await listNotifications({ limit: 25, unreadOnly });
        if (epoch.current === currentEpoch && sessionIdentityRef.current === currentSessionIdentity) {
          dispatch({ type: 'reconcile', ...response, unreadOnly });
        }
      } catch {
        if (epoch.current === currentEpoch && sessionIdentityRef.current === currentSessionIdentity) {
          dispatch({ type: 'error', message: 'Unable to refresh notifications.' });
        }
      } finally {
        if (reconcileFlight.current?.promise === request) reconcileFlight.current = null;
      }
    });
    reconcileFlight.current = { epoch: currentEpoch, unreadOnly, promise: request };
    return request;
  }, []);

  const loadMore = useCallback(async (options?: { unreadOnly?: boolean }) => {
    const unreadOnly = Boolean(options?.unreadOnly);
    const cursor = unreadOnly ? (stateRef.current.unreadNextCursor ?? null) : stateRef.current.nextCursor;
    if (!cursor || stateRef.current.loading) return;
    const currentEpoch = epoch.current;
    const currentSessionIdentity = sessionIdentityRef.current;
    dispatch({ type: 'loading', value: true, loadingMore: true });
    try {
      const response = await listNotifications({ limit: 25, cursor, unreadOnly });
      if (epoch.current === currentEpoch && sessionIdentityRef.current === currentSessionIdentity) {
        dispatch({ type: 'merge', ...response, unreadOnly, fromLoadMore: true });
      }
    } catch {
      if (epoch.current === currentEpoch && sessionIdentityRef.current === currentSessionIdentity) {
        dispatch({ type: 'error', message: 'Unable to load more notifications.' });
      }
    }
  }, []);

  const markRead = useCallback(async (notificationId: string) => {
    const currentEpoch = epoch.current;
    const currentSessionIdentity = sessionIdentityRef.current;
    const snapshot = stateRef.current;
    dispatch({ type: 'optimisticRead', notificationId, readAt: new Date().toISOString() });
    try {
      const response = await markNotificationRead(notificationId);
      if (epoch.current !== currentEpoch || sessionIdentityRef.current !== currentSessionIdentity) return;
      dispatch({ type: 'readEvent', ...response });
    } catch {
      if (epoch.current !== currentEpoch || sessionIdentityRef.current !== currentSessionIdentity) return;
      dispatch({ type: 'rollback', snapshot });
      await reconcile();
      dispatch({ type: 'error', message: 'Unable to mark notification as read. Your inbox was refreshed.' });
    }
  }, [reconcile]);

  const markAllRead = useCallback(async () => {
    const currentEpoch = epoch.current;
    const currentSessionIdentity = sessionIdentityRef.current;
    const snapshot = stateRef.current;
    dispatch({ type: 'optimisticReadAll', readAt: new Date().toISOString() });
    try {
      const response = await markAllNotificationsRead();
      if (epoch.current !== currentEpoch || sessionIdentityRef.current !== currentSessionIdentity) return;
      dispatch({ type: 'readAllEvent', readAt: response.readAt });
    } catch {
      if (epoch.current !== currentEpoch || sessionIdentityRef.current !== currentSessionIdentity) return;
      dispatch({ type: 'rollback', snapshot });
      await reconcile();
      dispatch({ type: 'error', message: 'Unable to mark all notifications as read. Your inbox was refreshed.' });
    }
  }, [reconcile]);

  const applyRealtime = useCallback((event: NotificationRealtimeEventV1, atTop?: boolean) => {
    const isInboxAtTop = atTop ?? (
      !document.querySelector('.notifications-page') ||
      (window.scrollY || document.documentElement.scrollTop) <= 24
    );
    if (event.type === 'notification.created') dispatch({ type: 'createdEvent', item: event.payload.notification, unreadCount: event.payload.unreadCount, atTop: isInboxAtTop });
    if (event.type === 'notification.read') dispatch({ type: 'readEvent', ...event.payload });
    if (event.type === 'notifications.read_all') dispatch({ type: 'readAllEvent', readAt: event.payload.readAt });
  }, []);

  const clearPending = useCallback(() => {
    dispatch({ type: 'clearPending' });
  }, []);

  useEffect(() => {
    if (sessionStatus !== 'authenticated' || accountDeletionPending || !userId) {
      setRealtimeStatus('idle');
      return undefined;
    }
    const currentSessionIdentity = sessionIdentity;
    const client = new NotificationRealtimeClient({
      url: createRealtimeUrl(),
      onEvent: (event) => {
        if (sessionIdentityRef.current === currentSessionIdentity) applyRealtime(event);
      },
      onAccountDeleted: (event) => {
        if (event.userId !== userId || sessionIdentityRef.current !== currentSessionIdentity) return;
        void completeAccountDeletion?.().then(() => {
          replaceCurrentPageWithDeletionStatus();
        }).catch(() => {
          replaceCurrentPageWithDeletionStatus(true);
        });
      },
      onSessionInvalidated: () => {
        if (sessionIdentityRef.current === currentSessionIdentity) signOutSession?.();
      },
      onConnectionReady: () => {
        if (sessionIdentityRef.current !== currentSessionIdentity) return;
        void reconcileSessionPolls?.();
        return reconcile();
      },
      reconcile,
      documentRef: typeof document === 'undefined' ? undefined : document,
      onStatusChange: setRealtimeStatus,
    });
    client.start();
    return () => client.stop();
  }, [accountDeletionPending, applyRealtime, completeAccountDeletion, reconcile, reconcileSessionPolls, sessionEpoch, sessionIdentity, sessionStatus, signOutSession, userId]);

  const actions = useMemo<NotificationStoreActions>(() => ({ reconcile, loadMore, markRead, markAllRead, applyRealtime, clearPending }), [applyRealtime, clearPending, loadMore, markAllRead, markRead, reconcile]);
  return <NotificationContext.Provider value={{ ...state, actions, realtimeStatus }}>{children}</NotificationContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useNotifications(): NotificationStoreContextValue {
  const value = useContext(NotificationContext);
  if (!value) throw new Error('useNotifications must be used within a NotificationProvider.');
  return value;
}

// The shell is also rendered by isolated feature tests without the app provider.
// It still needs a stable zero badge in that environment.
// eslint-disable-next-line react-refresh/only-export-components
export function useOptionalNotificationUnreadCount(): number {
  return useContext(NotificationContext)?.unreadCount ?? 0;
}
