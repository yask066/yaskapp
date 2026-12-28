import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { SUPPORTED_COUNTRIES } from '@yaskapp/shared';
import { ApiError } from '../../api/client';
import { useSession } from '../../app/session-provider';
import { MaterialIcon } from '../../components/MaterialIcon';
import { ThemeToggle } from '../../components/ThemeToggle';
import { hasKeynoteIntroPlayed, KeynoteStage } from './KeynoteStage';
import { resolveSafeNext } from './next-destination';

type AuthMode = 'login' | 'register';

interface AuthPageProps {
  mode: AuthMode;
}

function getPasswordStrength(value: string): number {
  if (!value) return 0;
  let score = 0;
  if (value.length >= 6) score += 1;
  if (value.length >= 10) score += 1;
  if (/[A-Z0-9]/.test(value)) score += 1;
  if (/[^A-Za-z0-9]/.test(value)) score += 1;
  return Math.min(4, Math.max(1, score));
}

export function AuthPage({ mode }: AuthPageProps) {
  const { signIn, register } = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const [pending, setPending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [passwordDraft, setPasswordDraft] = useState('');
  const [skipPanelIntro] = useState(() => hasKeynoteIntroPlayed());
  const isRegistration = mode === 'register';
  const passwordResetSucceeded = !isRegistration && new URLSearchParams(location.search).get('reset') === 'success';
  const passwordStrength = isRegistration ? getPasswordStrength(passwordDraft) : 0;

  useEffect(() => {
    setServerError(null);
    setPasswordDraft('');
    setPasswordVisible(false);
  }, [mode]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    setPending(true);
    setServerError(null);
    try {
      if (isRegistration) {
        await register({
          email: String(formData.get('email') ?? ''),
          username: String(formData.get('username') ?? ''),
          password: String(formData.get('password') ?? ''),
          countryCode: String(formData.get('countryCode') ?? ''),
          displayName: String(formData.get('displayName') ?? '') || undefined,
        });
      } else {
        await signIn({ login: String(formData.get('login') ?? ''), password: String(formData.get('password') ?? '') });
      }
      await Promise.resolve(navigate(resolveSafeNext(location.search), { replace: true }));
    } catch (error) {
      setServerError(error instanceof ApiError ? error.message : 'Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <main id="main-content" className="auth-page auth-page--keynote">
      <div className="ambient-glow" aria-hidden="true">
        <span className="ambient-glow__orb ambient-glow__orb--orange" />
        <span className="ambient-glow__orb ambient-glow__orb--indigo" />
        <span className="ambient-glow__orb ambient-glow__orb--deep" />
      </div>

      <div className="auth-keynote-topbar">
        <Link className="auth-keynote-topbar__guest" to="/feed">
          <span>Explore public polls</span>
          <span aria-hidden="true">→</span>
        </Link>
        <ThemeToggle />
      </div>

      <div className="auth-keynote-grid">
        <KeynoteStage />

        <section
          className={`auth-panel auth-panel--keynote${skipPanelIntro ? ' auth-panel--settled' : ' keynote-reveal'}`}
          style={skipPanelIntro ? undefined : ({ '--reveal-delay': '220ms' } as CSSProperties)}
          aria-label={isRegistration ? 'Registration' : 'Sign in'}
        >
          <div className="auth-keynote-shell">
            <div className="auth-keynote-shell__head">
              <Link className="auth-brand" to="/" aria-label="Yask home">
                <img src="/branding/yaskapp_logo.png" alt="" />
              </Link>
              <h2>{isRegistration ? 'Create your account' : 'Welcome back'}</h2>
              <p>{isRegistration ? 'Join the Yask community' : 'Log in to your Yask account'}</p>
            </div>

            <nav className="auth-segment" data-mode={mode} aria-label="Authentication mode">
              <span className="auth-segment__thumb" aria-hidden="true" />
              <Link
                className={`auth-segment__option${!isRegistration ? ' is-active' : ''}`}
                to={`/login${location.search}`}
                aria-current={!isRegistration ? 'page' : undefined}
              >
                Log in
              </Link>
              <Link
                className={`auth-segment__option${isRegistration ? ' is-active' : ''}`}
                to={`/register${location.search}`}
                aria-current={isRegistration ? 'page' : undefined}
              >
                Sign up
              </Link>
            </nav>

            <div className="auth-form-card">
              <form className="form-panel" aria-label={isRegistration ? 'Create account' : 'Sign in'} onSubmit={handleSubmit}>
                {isRegistration ? (
                  <>
                    <label htmlFor="email">Email</label>
                    <p id="email-description">We’ll use this to help secure your account.</p>
                    <input id="email" name="email" type="email" autoComplete="email" required aria-describedby="email-description" />
                    <label htmlFor="username">Username</label>
                    <p id="username-description">Choose the name people will use to find you.</p>
                    <input id="username" name="username" autoComplete="username" required aria-describedby="username-description" />
                  </>
                ) : (
                  <>
                    <label htmlFor="login">Login</label>
                    <p id="login-description">Enter your email address or username.</p>
                    <input id="login" name="login" autoComplete="username" required aria-describedby="login-description" />
                  </>
                )}

                <label htmlFor="password">Password</label>
                <p id="password-description" className="sr-only">Use a password you do not reuse elsewhere.</p>
                <div className="password-input-wrap">
                  <input
                    id="password"
                    name="password"
                    type={passwordVisible ? 'text' : 'password'}
                    autoComplete={isRegistration ? 'new-password' : 'current-password'}
                    required
                    aria-describedby="password-description"
                    placeholder="Enter your password"
                    value={passwordDraft}
                    onChange={(event) => setPasswordDraft(event.target.value)}
                  />
                  <button
                    className="password-visibility button button--quiet"
                    type="button"
                    aria-label={passwordVisible ? 'Hide password' : 'Show password'}
                    onClick={() => setPasswordVisible((visible) => !visible)}
                  >
                    <MaterialIcon name={passwordVisible ? 'visibility_off' : 'visibility'} />
                  </button>
                </div>

                {isRegistration ? (
                  <div className="auth-password-strength" aria-hidden="true">
                    {[1, 2, 3, 4].map((level) => (
                      <span
                        key={level}
                        className="auth-password-strength__seg"
                        data-level={passwordStrength >= level ? String(passwordStrength) : '0'}
                      />
                    ))}
                  </div>
                ) : null}

                {isRegistration ? (
                  <div className="auth-form-row">
                    <div className="auth-form-field">
                      <label htmlFor="countryCode">Country code</label>
                      <p id="country-code-description">Supported countries</p>
                      <select id="countryCode" name="countryCode" autoComplete="country" required defaultValue="" aria-describedby="country-code-description">
                        <option value="" disabled>Select a country</option>
                        {SUPPORTED_COUNTRIES.map((country) => (
                          <option key={country.code} value={country.code}>
                            {country.name} ({country.code})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="auth-form-field">
                      <label htmlFor="displayName">Display name (optional)</label>
                      <p id="display-name-description">Shown on your polls</p>
                      <input id="displayName" name="displayName" autoComplete="name" aria-describedby="display-name-description" />
                    </div>
                  </div>
                ) : null}

                {passwordResetSucceeded && !serverError ? (
                  <p className="auth-server-success" role="status">
                    Your password has been updated. Sign in with your new password.
                  </p>
                ) : null}
                {serverError ? <p className="auth-server-error" role="alert">{serverError}</p> : null}

                {!isRegistration ? (
                  <div className="auth-secondary-links">
                    <Link className="forgot-password-link" to="/forgot-password">Forgot password?</Link>
                    <Link className="forgot-password-link" to="/account-deletion">Delete a locked account</Link>
                  </div>
                ) : null}

                <button className="auth-submit button button--primary" type="submit" disabled={pending}>
                  {pending ? 'Submitting…' : isRegistration ? 'Create account' : 'Sign in'}
                </button>
              </form>

              {!isRegistration ? (
                <>
                  <div className="auth-divider"><span>or continue with</span></div>
                  <div className="social-buttons" aria-label="Social sign-in options">
                    <button type="button" disabled title="Social sign-in is not available yet"><b className="google-mark">G</b>Google</button>
                    <button type="button" disabled><b>◉</b>GitHub</button>
                    <button type="button" disabled><b className="discord-mark">◉</b>Discord</button>
                  </div>
                </>
              ) : null}

              <p className="auth-bottom-prompt">
                {isRegistration ? 'Already have an account?' : 'Don’t have an account?'}{' '}
                <Link to={`${isRegistration ? '/login' : '/register'}${location.search}`}>
                  {isRegistration ? 'Log in' : 'Sign up'}
                </Link>
              </p>
            </div>
          </div>

          <div className="auth-guest-strip">
            <Link className="auth-guest-link" to="/feed">
              Browse public polls as a guest →
            </Link>
            <footer className="auth-legal">
              <span>Terms</span>
              <span>Privacy</span>
              <span>Help</span>
              <span>© 2026 Yask. All rights reserved.</span>
            </footer>
          </div>
        </section>
      </div>
    </main>
  );
}
