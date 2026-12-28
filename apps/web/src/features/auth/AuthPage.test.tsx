import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import { AuthPage } from './AuthPage';
import { resetKeynoteStageState } from './KeynoteStage';

const signIn = vi.fn();
const register = vi.fn();

vi.mock('../../app/session-provider', () => ({
  useSession: () => ({
    status: 'anonymous',
    user: null,
    signIn,
    register,
    signOut: vi.fn(),
  }),
}));

afterEach(() => {
  resetKeynoteStageState();
  signIn.mockReset();
  signIn.mockResolvedValue(undefined);
  register.mockReset();
  register.mockResolvedValue(undefined);
});

test('submitting Login and Password signs in and returns to the feed', async () => {
  const user = userEvent.setup();

  render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<AuthPage mode="login" />} />
        <Route path="/" element={<h1>Feed</h1>} />
      </Routes>
    </MemoryRouter>,
  );

  await user.type(screen.getByLabelText('Login'), 'member@example.com');
  await user.type(screen.getByLabelText('Password'), 'passphrase');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));

  expect(signIn).toHaveBeenCalledWith({ login: 'member@example.com', password: 'passphrase' });
  expect(await screen.findByRole('heading', { name: 'Feed' })).toBeInTheDocument();
});

test('rejects a protocol-relative next destination after sign in', async () => {
  const user = userEvent.setup();

  render(
    <MemoryRouter initialEntries={['/login?next=//example.com']}>
      <Routes>
        <Route path="/login" element={<AuthPage mode="login" />} />
        <Route path="/" element={<h1>Feed</h1>} />
      </Routes>
    </MemoryRouter>,
  );

  await user.type(screen.getByLabelText('Login'), 'member@example.com');
  await user.type(screen.getByLabelText('Password'), 'passphrase');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));

  expect(await screen.findByRole('heading', { name: 'Feed' })).toBeInTheDocument();
});

test('lets a member reveal and conceal their password', async () => {
  const user = userEvent.setup();

  render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<AuthPage mode="login" />} />
      </Routes>
    </MemoryRouter>,
  );

  const password = screen.getByLabelText('Password');
  expect(password).toHaveAttribute('type', 'password');

  await user.click(screen.getByRole('button', { name: 'Show password' }));
  expect(password).toHaveAttribute('type', 'text');

  await user.click(screen.getByRole('button', { name: 'Hide password' }));
  expect(password).toHaveAttribute('type', 'password');
});

test('uses the mobile PNG logo in the authentication header', () => {
  render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<AuthPage mode="login" />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(screen.getByRole('link', { name: 'Yask home' }).querySelector('img[src="/branding/yaskapp_logo.png"]')).toBeInTheDocument();
});

test('renders the Keynote Stage 3D interactive preview alongside the auth form', async () => {
  const user = userEvent.setup();
  const { container } = render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes><Route path="/login" element={<AuthPage mode="login" />} /></Routes>
    </MemoryRouter>,
  );

  expect(container.querySelector('main.auth-page.auth-page--keynote')).toBeInTheDocument();
  expect(container.querySelector('.keynote-stage')).toBeInTheDocument();
  expect(screen.getByRole('form')).toHaveClass('form-panel');
  expect(screen.getByRole('heading', { name: /Ask the world/i })).toBeInTheDocument();

  // Interactive demo voting inside the Keynote phone preview
  const firstOption = screen.getByRole('button', { name: /Night Glow/i });
  expect(firstOption).toHaveAttribute('aria-pressed', 'false');
  await user.click(firstOption);
  expect(firstOption).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText('✓ Vote recorded')).toBeInTheDocument();

  // Cycling to the next demo poll inside the phone preview
  await user.click(screen.getByRole('button', { name: /Next live poll \(1\/3\)/i }));
  expect(screen.getByText(/Best way to recharge on a three-day weekend/i)).toBeInTheDocument();

  // Guest browsing link points to /feed
  expect(screen.getByRole('link', { name: /Browse public polls as a guest/i })).toHaveAttribute('href', '/feed');
});

test('offers deletion-only access from login without creating a normal session', () => {
  render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes><Route path="/login" element={<AuthPage mode="login" />} /><Route path="/account-deletion" element={<h1>Delete your account</h1>} /></Routes>
    </MemoryRouter>,
  );

  expect(screen.getByRole('link', { name: 'Delete a locked account' })).toHaveAttribute('href', '/account-deletion');
  expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute('href', '/forgot-password');
});

test('shows a confirmation banner when redirected after a successful password reset', () => {
  render(
    <MemoryRouter initialEntries={['/login?reset=success']}>
      <Routes><Route path="/login" element={<AuthPage mode="login" />} /></Routes>
    </MemoryRouter>,
  );

  expect(screen.getByRole('status')).toHaveTextContent('Your password has been updated. Sign in with your new password.');
});

test('preserves the next query parameter when switching between login and register via SPA links', () => {
  render(
    <MemoryRouter initialEntries={['/login?next=%2Fpolls%2Fnew']}>
      <Routes>
        <Route path="/login" element={<AuthPage mode="login" />} />
        <Route path="/register" element={<AuthPage mode="register" />} />
      </Routes>
    </MemoryRouter>,
  );

  for (const link of screen.getAllByRole('link', { name: 'Sign up' })) {
    expect(link).toHaveAttribute('href', '/register?next=%2Fpolls%2Fnew');
  }
});

test('renders supported countries as a select during registration and submits the chosen code', async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/register']}>
      <Routes>
        <Route path="/register" element={<AuthPage mode="register" />} />
        <Route path="/" element={<h1>Feed</h1>} />
      </Routes>
    </MemoryRouter>,
  );

  const countrySelect = screen.getByLabelText('Country code');
  expect(countrySelect.tagName).toBe('SELECT');
  const codes = Array.from(countrySelect.querySelectorAll('option')).map((option) => option.getAttribute('value'));
  expect(codes).toEqual(['', 'BY', 'LT', 'LV', 'PL', 'RU', 'UA', 'DE', 'GB', 'US']);

  await user.type(screen.getByLabelText('Email'), 'new@example.com');
  await user.type(screen.getByLabelText('Username'), 'new_member');
  await user.type(screen.getByLabelText('Password'), 'strong-passphrase');
  await user.selectOptions(countrySelect, 'DE');
  await user.click(screen.getByRole('button', { name: 'Create account' }));

  expect(register).toHaveBeenCalledWith({
    email: 'new@example.com',
    username: 'new_member',
    password: 'strong-passphrase',
    countryCode: 'DE',
    displayName: undefined,
  });
  expect(await screen.findByRole('heading', { name: 'Feed' })).toBeInTheDocument();
});
