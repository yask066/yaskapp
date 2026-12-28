import { useCallback, useEffect, useRef, useState } from 'react';
import type { NotificationType } from '@yaskapp/shared';
import { getNotificationPreferences, patchNotificationPreferences } from '../../api/notifications';
import type { NotificationPreferences } from '../../api/models';

const types: Array<{ type: NotificationType; label: string }> = [
  { type: 'poll_vote', label: 'Poll votes' },
  { type: 'comment', label: 'Comments' },
  { type: 'comment_reply', label: 'Comment replies' },
  { type: 'like', label: 'Likes' },
  { type: 'follow', label: 'New followers' },
];

export function NotificationPreferencesPage() {
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<NotificationType | null>(null);
  const mountedRef = useRef(true);

  const loadPreferences = useCallback(() => {
    setLoading(true);
    setError(null);
    void getNotificationPreferences().then((next) => {
      if (!mountedRef.current) return;
      setPreferences(next);
      setLoading(false);
    }).catch(() => {
      if (!mountedRef.current) return;
      setError('Unable to load notification settings.');
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    loadPreferences();
    return () => { mountedRef.current = false; };
  }, [loadPreferences]);

  async function toggle(type: NotificationType) {
    if (!preferences || pending) return;
    const inApp = !preferences[type].inApp;
    const previous = preferences;
    setPending(type);
    setError(null);
    setPreferences({ ...preferences, [type]: { ...preferences[type], inApp } });
    try {
      const next = await patchNotificationPreferences({ [type]: { inApp } });
      if (mountedRef.current) setPreferences(next);
    } catch {
      if (mountedRef.current) {
        setPreferences(previous);
        setError('Unable to save that setting. Please try again.');
      }
    } finally {
      if (mountedRef.current) setPending(null);
    }
  }

  return (
    <main id="main-content" className="notification-preferences-page">
      <header className="page-heading"><div><p className="eyebrow">Notifications</p><h1>Notification settings</h1></div></header>
      <p className="notification-preferences-intro">Choose which activity appears in your in-app inbox.</p>
      {error ? <div className="notifications-state" role="alert"><p>{error}</p>{!preferences ? <button className="button" type="button" onClick={loadPreferences}>Retry</button> : null}</div> : null}
      {loading && !preferences ? <p role="status">Loading notification settings…</p> : null}
      {preferences ? <div className="notification-preferences-list">
        {types.map(({ type, label }) => <label className="notification-preference" key={type}>
          <span>{label}</span>
          <input type="checkbox" role="switch" aria-label={label} checked={preferences[type].inApp} disabled={pending !== null} onChange={() => void toggle(type)} />
        </label>)}
      </div> : null}
    </main>
  );
}
