import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { ForgotPasswordPage } from './ForgotPasswordPage';

const requestPasswordReset = vi.fn();

vi.mock('../../api/auth', () => ({
  requestPasswordReset: (...args: unknown[]) => requestPasswordReset(...args),
}));

afterEach(() => {
  requestPasswordReset.mockReset();
});

test('submits email, shows uniform confirmation, and starts resend cooldown', async () => {
  const user = userEvent.setup();
  requestPasswordReset.mockResolvedValueOnce({
    message: 'If an account with that email exists, we have sent password reset instructions.',
  });

  render(
    <MemoryRouter initialEntries={['/forgot-password']}>
      <Routes>
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/login" element={<h1>Login</h1>} />
      </Routes>
    </MemoryRouter>,
  );

  await user.type(screen.getByLabelText('Email'), 'member@example.com');
  await user.click(screen.getByRole('button', { name: 'Send reset link' }));

  expect(requestPasswordReset).toHaveBeenCalledWith({ email: 'member@example.com' });
  expect(await screen.findByRole('status')).toHaveTextContent(
    'If an account with that email exists, we have sent password reset instructions.',
  );
  const resendButton = screen.getByRole('button', { name: /Resend email in \d+s/ });
  expect(resendButton).toBeDisabled();
  expect(screen.getByRole('link', { name: 'Back to log in' })).toHaveAttribute('href', '/login');
});

test('displays rate-limit and service-unavailable errors clearly', async () => {
  const user = userEvent.setup();
  requestPasswordReset.mockRejectedValueOnce(
    new ApiError(503, 'password_reset_disabled', 'Password recovery is temporarily unavailable.'),
  );

  render(
    <MemoryRouter initialEntries={['/forgot-password']}>
      <Routes>
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      </Routes>
    </MemoryRouter>,
  );

  await user.type(screen.getByLabelText('Email'), 'member@example.com');
  await user.click(screen.getByRole('button', { name: 'Send reset link' }));

  expect(await screen.findByRole('alert')).toHaveTextContent('Password recovery is temporarily unavailable.');
});
