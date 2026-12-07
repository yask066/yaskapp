import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { confirmPasswordReset, validatePasswordResetToken } from '../../api/auth';
import { ApiError } from '../../api/client';
import { useOptionalSession } from '../../app/session-provider';
import { MaterialIcon } from '../../components/MaterialIcon';

const MAX_BCRYPT_BYTES = 72;

function extractToken(hash: string, search: string): string {
  const fromHash = new URLSearchParams(hash.replace(/^#/, '')).get('token')?.trim();
  if (fromHash) return fromHash;
  return new URLSearchParams(search).get('token')?.trim() ?? '';
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

type ResetStage = 'checking' | 'ready' | 'invalid' | 'error';

export function ResetPasswordPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const session = useOptionalSession();

  const [token] = useState<string>(() => extractToken(location.hash, location.search));
  const [stage, setStage] = useState<ResetStage>(() => (token ? 'checking' : 'invalid'));
  const [validationAttempt, setValidationAttempt] = useState(0);
  const [invalidMessage, setInvalidMessage] = useState(
    'This password reset link is invalid or has expired.',
  );
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [newPasswordVisible, setNewPasswordVisible] = useState(false);
  const [confirmPasswordVisible, setConfirmPasswordVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window !== 'undefined' && (window.location.hash.includes('token=') || window.location.search.includes('token='))) {
      try {
        window.history.replaceState(null, '', '/reset-password');
      } catch {
        // Ignore history restrictions in non-standard environments.
      }
    }
  }, []);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    void validatePasswordResetToken({ token }, controller.signal)
      .then(() => {
        if (!controller.signal.aborted) setStage('ready');
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const isInvalidToken =
          error instanceof ApiError &&
          (error.code === 'invalid_or_expired_token' || error.status === 400);
        setInvalidMessage(
          error instanceof ApiError
            ? error.message
            : 'Could not verify your password reset link. Please try again.',
        );
        setStage(isInvalidToken ? 'invalid' : 'error');
      });

    return () => controller.abort();
  }, [token, validationAttempt]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    if (newPassword.length < 8) {
      setFormError('Password must be at least 8 characters long.');
      return;
    }
    if (utf8ByteLength(newPassword) > MAX_BCRYPT_BYTES) {
      setFormError('Password must be 72 UTF-8 bytes or fewer.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setFormError('Passwords do not match.');
      return;
    }

    setPending(true);
    try {
      await confirmPasswordReset({ token, newPassword });
      if (session?.status === 'authenticated') {
        session.signOut();
      }
      await Promise.resolve(navigate('/login?reset=success', { replace: true }));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'invalid_or_expired_token') {
        setInvalidMessage(error.message);
        setStage('invalid');
      } else {
        setFormError(error instanceof ApiError ? error.message : 'Something went wrong. Please try again.');
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <main id="main-content" className="auth-page">
      <section className="auth-panel">
        <Link className="auth-brand" to="/" aria-label="Yask home">
          <img src="/branding/yaskapp_logo.png" alt="" />
        </Link>
        <div className="auth-form-card">
          <header>
            <h2>Choose a new password</h2>
            <p>All other active sessions will be signed out once your password is updated.</p>
          </header>

          {stage === 'checking' ? (
            <div className="form-panel">
              <p role="status">Checking your reset link…</p>
            </div>
          ) : stage === 'error' ? (
            <div className="form-panel">
              <p className="auth-server-error" role="alert">{invalidMessage}</p>
              <button
                className="auth-submit button button--primary"
                type="button"
                onClick={() => {
                  setStage('checking');
                  setValidationAttempt((attempt) => attempt + 1);
                }}
              >
                Try again
              </button>
              <Link className="forgot-password-link" to="/login">Back to log in</Link>
            </div>
          ) : stage === 'invalid' ? (
            <div className="form-panel">
              <p className="auth-server-error" role="alert">{invalidMessage}</p>
              <Link className="auth-submit button button--primary" to="/forgot-password">
                Request a new reset link
              </Link>
              <Link className="forgot-password-link" to="/login">Back to log in</Link>
            </div>
          ) : (
            <form className="form-panel" aria-label="Set a new password" onSubmit={handleSubmit}>
              <label htmlFor="new-password">New password</label>
              <p id="new-password-description">Use at least 8 characters that you do not reuse elsewhere.</p>
              <div className="password-input-wrap">
                <input
                  id="new-password"
                  name="newPassword"
                  type={newPasswordVisible ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  aria-describedby="new-password-description"
                  placeholder="Enter your new password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                />
                <button
                  className="password-visibility button button--quiet"
                  type="button"
                  aria-label={newPasswordVisible ? 'Hide new password' : 'Show new password'}
                  onClick={() => setNewPasswordVisible((visible) => !visible)}
                >
                  <MaterialIcon name={newPasswordVisible ? 'visibility_off' : 'visibility'} />
                </button>
              </div>

              <label htmlFor="confirm-password">Confirm new password</label>
              <div className="password-input-wrap">
                <input
                  id="confirm-password"
                  name="confirmPassword"
                  type={confirmPasswordVisible ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  placeholder="Re-enter your new password"
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
                <button
                  className="password-visibility button button--quiet"
                  type="button"
                  aria-label={confirmPasswordVisible ? 'Hide confirm password' : 'Show confirm password'}
                  onClick={() => setConfirmPasswordVisible((visible) => !visible)}
                >
                  <MaterialIcon name={confirmPasswordVisible ? 'visibility_off' : 'visibility'} />
                </button>
              </div>

              {formError ? <p className="auth-server-error" role="alert">{formError}</p> : null}

              <button className="auth-submit button button--primary" type="submit" disabled={pending}>
                {pending ? 'Updating…' : 'Update password'}
              </button>
              <Link className="forgot-password-link" to="/login">Back to log in</Link>
            </form>
          )}
        </div>
        <footer className="auth-legal">
          <span>Terms</span>
          <span>Privacy</span>
          <span>Help</span>
          <span>© 2026 Yask. All rights reserved.</span>
        </footer>
      </section>
    </main>
  );
}
