import type {
  PasswordResetConfirmResponse,
  PasswordResetRequestResponse,
  PasswordResetValidateResponse,
} from '@yaskapp/shared';
import { apiClient } from './client';
import { decodeAuthUser, responseField, type AuthUser } from './models';

function decodeMessageResponse(body: unknown): { message: string } {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const message = (body as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) {
      return { message };
    }
  }
  throw new Error('Invalid password reset response.');
}

function decodeValidateResponse(body: unknown): PasswordResetValidateResponse {
  if (typeof body === 'object' && body !== null && !Array.isArray(body) && (body as { valid?: unknown }).valid === true) {
    return { valid: true };
  }
  throw new Error('Invalid password reset validation response.');
}

export function login(input: { login: string; password: string }): Promise<AuthUser> {
  return apiClient.send('/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-auth-mode': 'cookie' }, body: JSON.stringify(input) }, (body) => responseField(body, 'user', decodeAuthUser));
}

export function register(input: { email: string; username: string; password: string; countryCode: string; displayName?: string }): Promise<AuthUser> {
  return apiClient.send('/auth/register', { method: 'POST', headers: { 'content-type': 'application/json', 'x-auth-mode': 'cookie' }, body: JSON.stringify(input) }, (body) => responseField(body, 'user', decodeAuthUser));
}

export function getMe(signal?: AbortSignal): Promise<AuthUser> {
  return apiClient.get('/auth/me', (body) => responseField(body, 'user', decodeAuthUser), signal);
}

export function logout(): Promise<void> {
  return apiClient.send('/auth/logout', { method: 'POST', keepalive: true }, () => undefined, { cancelWithSession: false });
}

export function requestPasswordReset(input: { email: string }): Promise<PasswordResetRequestResponse> {
  return apiClient.send(
    '/auth/password-reset/request',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) },
    decodeMessageResponse,
  );
}

export function validatePasswordResetToken(
  input: { token: string },
  signal?: AbortSignal,
): Promise<PasswordResetValidateResponse> {
  return apiClient.send(
    '/auth/password-reset/validate',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal },
    decodeValidateResponse,
  );
}

export function confirmPasswordReset(input: { token: string; newPassword: string }): Promise<PasswordResetConfirmResponse> {
  return apiClient.send(
    '/auth/password-reset/confirm',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) },
    decodeMessageResponse,
  );
}
