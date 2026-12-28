import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { ResetPasswordPage } from './ResetPasswordPage';

const validatePasswordResetToken = vi.fn();
const confirmPasswordReset = vi.fn();
const signOut = vi.fn();
let currentSessionStatus: 'anonymous' | 'authenticated' = 'anonymous';

vi.mock('../../api/auth', () => ({
  validatePasswordResetToken: (...args: unknown[]) => validatePasswordResetToken(...args),
  confirmPasswordReset: (...args: unknown[]) => confirmPasswordReset(...args),
}));

vi.mock('../../app/session-provider', () => ({
  useOptionalSession: () => ({
    status: currentSessionStatus,
    signOut,
  }),
}));

afterEach(() => {
  validatePasswordResetToken.mockReset();
  confirmPasswordReset.mockReset();
  signOut.mockReset();
  currentSessionStatus = 'anonymous';
});

function LoginProbe() {
  const location = useLocation();
  return <output data-testid="login-target">{location.pathname}{location.search}</output>;
}

test('shows invalid state immediately when token is missing without calling API', () => {
  render(
    <MemoryRouter initialEntries={['/reset-password']}>
      <Routes>
        <Route path="/reset-password" element={<ResetPasswordPage />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(validatePasswordResetToken).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('This password reset link is invalid or has expired.');
  expect(screen.getByRole('link', { name: 'Request a new reset link' })).toHaveAttribute('href', '/forgot-password');
});

test('extracts token from hash, validates passwords, clears active session, and redirects to login', async () => {
  const user = userEvent.setup();
  const token = 'a'.repeat(43);
  currentSessionStatus = 'authenticated';
  validatePasswordResetToken.mockResolvedValueOnce({ valid: true });
  confirmPasswordReset.mockResolvedValueOnce({ message: 'Password updated.' });

  render(
    <MemoryRouter initialEntries={[`/reset-password#token=${token}`]}>
      <Routes>
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(await screen.findByLabelText('New password')).toBeInTheDocument();
  expect(validatePasswordResetToken).toHaveBeenCalledWith({ token }, expect.any(AbortSignal));

  // Mismatch validation
  await user.type(screen.getByLabelText('New password'), 'UpdatedPass123!');
  await user.type(screen.getByLabelText('Confirm new password'), 'DifferentPass123!');
  await user.click(screen.getByRole('button', { name: 'Update password' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Passwords do not match.');
  expect(confirmPasswordReset).not.toHaveBeenCalled();

  // Fix confirmation and submit
  await user.clear(screen.getByLabelText('Confirm new password'));
  await user.type(screen.getByLabelText('Confirm new password'), 'UpdatedPass123!');
  await user.click(screen.getByRole('button', { name: 'Update password' }));

  expect(confirmPasswordReset).toHaveBeenCalledWith({ token, newPassword: 'UpdatedPass123!' });
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(await screen.findByTestId('login-target')).toHaveTextContent('/login?reset=success');
});

test('switches to invalid state when server rejects token during validation', async () => {
  const token = 'b'.repeat(43);
  validatePasswordResetToken.mockRejectedValueOnce(
    new ApiError(400, 'invalid_or_expired_token', 'This password reset link is invalid or has expired.'),
  );

  render(
    <MemoryRouter initialEntries={[`/reset-password#token=${token}`]}>
      <Routes>
        <Route path="/reset-password" element={<ResetPasswordPage />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(await screen.findByRole('alert')).toHaveTextContent('This password reset link is invalid or has expired.');
});

test('offers retry instead of hanging when token validation fails transiently or is cancelled', async () => {
  const user = userEvent.setup();
  const token = 'c'.repeat(43);
  validatePasswordResetToken
    .mockRejectedValueOnce(new ApiError(0, 'request_cancelled', 'This action was interrupted before it finished. Please try again.'))
    .mockResolvedValueOnce({ valid: true });

  render(
    <MemoryRouter initialEntries={[`/reset-password#token=${token}`]}>
      <Routes>
        <Route path="/reset-password" element={<ResetPasswordPage />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(await screen.findByRole('alert')).toHaveTextContent('This action was interrupted before it finished. Please try again.');
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByLabelText('New password')).toBeInTheDocument();
});
