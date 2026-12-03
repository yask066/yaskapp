import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { requestPasswordReset } from '../../api/auth';
import { ApiError } from '../../api/client';

const RESEND_COOLDOWN_SECONDS = 60;

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [confirmationMessage, setConfirmationMessage] = useState<string | null>(null);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((seconds) => (seconds <= 1 ? 0 : seconds - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  async function submitResetRequest() {
    const trimmedEmail = email.trim();
    if (!trimmedEmail) return;
    setPending(true);
    setServerError(null);
    try {
      const response = await requestPasswordReset({ email: trimmedEmail });
      setConfirmationMessage(response.message);
      setCooldownSeconds(RESEND_COOLDOWN_SECONDS);
    } catch (error) {
      setServerError(error instanceof ApiError ? error.message : 'Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await submitResetRequest();
  }

  return (
    <main id="main-content" className="auth-page">
      <section className="auth-panel">
        <Link className="auth-brand" to="/" aria-label="Yask home">
          <img src="/branding/yaskapp_logo.png" alt="" />
        </Link>
        <div className="auth-form-card">
          <header>
            <h2>Reset your password</h2>
            <p>Enter the email address for your Yask account and we’ll send you a reset link.</p>
          </header>
          {confirmationMessage ? (
            <div className="form-panel">
              <p className="auth-server-success" role="status">{confirmationMessage}</p>
              <p>Check your inbox and spam folder, then follow the link within 30 minutes to choose a new password.</p>
              {serverError ? <p className="auth-server-error" role="alert">{serverError}</p> : null}
              <button
                className="auth-submit button button--primary"
                type="button"
                disabled={pending || cooldownSeconds > 0}
                onClick={() => void submitResetRequest()}
              >
                {pending
                  ? 'Sending…'
                  : cooldownSeconds > 0
                    ? `Resend email in ${cooldownSeconds}s`
                    : 'Resend email'}
              </button>
              <Link className="forgot-password-link" to="/login">Back to log in</Link>
            </div>
          ) : (
            <form className="form-panel" aria-label="Reset your password" onSubmit={handleSubmit}>
              <label htmlFor="reset-email">Email</label>
              <p id="reset-email-description">We’ll send a one-time reset link to this address.</p>
              <input
                id="reset-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                aria-describedby="reset-email-description"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              {serverError ? <p className="auth-server-error" role="alert">{serverError}</p> : null}
              <button className="auth-submit button button--primary" type="submit" disabled={pending}>
                {pending ? 'Sending…' : 'Send reset link'}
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
