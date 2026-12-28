import { createHash } from 'node:crypto';
import type {
  PasswordResetConfirmResponse,
  PasswordResetRequestResponse,
  PasswordResetValidateResponse
} from '@yaskapp/shared';

import { env } from '../../config/env.js';
import { consumeRateLimit } from '../../config/rate-limit.js';
import { realtimeBus } from '../../realtime/realtime.bus.js';
import { disconnectUser } from '../../realtime/realtime.hub.js';
import { createPasswordResetMailer, type MailLogger } from '../mail/mail.service.js';
import type { MailSender } from '../mail/mail.transport.js';
import { hashPassword } from './password.js';
import {
  consumePasswordResetTokenAndUpdatePassword,
  findPasswordResetAccountByEmail,
  generatePasswordResetToken,
  hasActivePermanentBan,
  hashPasswordResetToken,
  isPasswordResetTokenValid,
  issuePasswordResetToken
} from './password-reset.repository.js';

export const passwordResetRequestSuccessMessage =
  'If an account with that email exists, we have sent password reset instructions.';
export const passwordResetConfirmSuccessMessage =
  'Your password has been updated. Please sign in with your new password.';
export const defaultPasswordResetCooldownMs = 60_000;

const emailThrottleLimit = 3;
const emailThrottleWindowMs = 15 * 60_000;
const emailThrottleFallbackBuckets = new Map<string, { count: number; expiresAt: number }>();

export class InvalidPasswordResetTokenError extends Error {
  constructor(message = 'This password reset link is invalid or has expired.') {
    super(message);
  }
}

export type PasswordResetLogger = MailLogger & {
  info: (obj: Record<string, unknown>, message: string) => void;
};

export type PasswordResetServiceOptions = {
  mailSender?: MailSender;
  cooldownMs?: number;
  tokenTtlMinutes?: number;
  publicWebUrl?: string;
  tokenSecret?: string;
  skipEmailThrottle?: boolean;
  awaitMailDelivery?: boolean;
  logger?: PasswordResetLogger;
};

function consumeMemoryEmailThrottle(key: string): boolean {
  const now = Date.now();
  if (emailThrottleFallbackBuckets.size >= 20_000) {
    for (const [entryKey, entry] of emailThrottleFallbackBuckets) {
      if (entry.expiresAt <= now) emailThrottleFallbackBuckets.delete(entryKey);
    }
    if (emailThrottleFallbackBuckets.size >= 20_000) emailThrottleFallbackBuckets.clear();
  }
  const existing = emailThrottleFallbackBuckets.get(key);
  if (!existing || existing.expiresAt <= now) {
    emailThrottleFallbackBuckets.set(key, { count: 1, expiresAt: now + emailThrottleWindowMs });
    return true;
  }
  existing.count += 1;
  return existing.count <= emailThrottleLimit;
}

async function allowEmailPasswordResetRequest(
  normalizedEmail: string,
  options: PasswordResetServiceOptions
): Promise<boolean> {
  const skip = options.skipEmailThrottle ?? process.env.NODE_ENV === 'test';
  if (skip) return true;

  const emailHash = createHash('sha256').update(normalizedEmail).digest('hex');
  const key = `ratelimit:auth-password-reset-request-email:${emailHash}`;
  try {
    const result = await consumeRateLimit(key, emailThrottleLimit, emailThrottleWindowMs);
    return result.allowed;
  } catch (error) {
    options.logger?.warn(
      { err: error, event: 'auth.password_reset.email_throttle_fallback' },
      'Password reset per-email Redis throttle failed; falling back to memory'
    );
    return consumeMemoryEmailThrottle(key);
  }
}

export function buildPasswordResetUrl(publicWebUrl: string, token: string): string {
  const base = publicWebUrl.replace(/\/+$/, '');
  return `${base}/reset-password#token=${encodeURIComponent(token)}`;
}

export async function requestPasswordReset(
  input: { email: string; requestId?: string },
  options: PasswordResetServiceOptions = {}
): Promise<PasswordResetRequestResponse> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const allowed = await allowEmailPasswordResetRequest(normalizedEmail, options);
  if (!allowed) {
    options.logger?.info(
      { event: 'auth.password_reset.throttled_email', requestId: input.requestId },
      'Password reset request suppressed by per-email throttle'
    );
    return { message: passwordResetRequestSuccessMessage };
  }

  const account = await findPasswordResetAccountByEmail(normalizedEmail);
  if (!account) {
    return { message: passwordResetRequestSuccessMessage };
  }

  if (await hasActivePermanentBan(account.id)) {
    return { message: passwordResetRequestSuccessMessage };
  }

  const tokenSecret = options.tokenSecret ?? env.PASSWORD_RESET_TOKEN_SECRET;
  const ttlMinutes = options.tokenTtlMinutes ?? env.PASSWORD_RESET_TOKEN_TTL_MINUTES;
  const cooldownMs = options.cooldownMs ?? defaultPasswordResetCooldownMs;
  const publicWebUrl = options.publicWebUrl ?? env.PUBLIC_WEB_URL;

  const { token, tokenHash } = generatePasswordResetToken(tokenSecret);
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);
  const issued = await issuePasswordResetToken({
    userId: account.id,
    tokenHash,
    expiresAt,
    cooldownMs
  });

  if (!issued.issued) {
    options.logger?.info(
      {
        event: 'auth.password_reset.suppressed',
        reason: issued.reason,
        userId: account.id,
        requestId: input.requestId
      },
      'Password reset token was not issued'
    );
    return { message: passwordResetRequestSuccessMessage };
  }

  const resetUrl = buildPasswordResetUrl(publicWebUrl, token);
  const mailer = createPasswordResetMailer(options.mailSender);
  const sendPromise = mailer.sendPasswordResetEmail(
    {
      to: account.email,
      displayName: account.displayName,
      resetUrl,
      expiresInMinutes: ttlMinutes
    },
    { logger: options.logger }
  );

  options.logger?.info(
    { event: 'auth.password_reset.requested', userId: account.id, requestId: input.requestId },
    'Password reset token issued'
  );

  if (options.awaitMailDelivery) {
    await sendPromise;
  } else {
    void sendPromise.catch(() => undefined);
  }

  return { message: passwordResetRequestSuccessMessage };
}

export async function validatePasswordResetToken(
  input: { token: string },
  options: PasswordResetServiceOptions = {}
): Promise<PasswordResetValidateResponse> {
  const tokenSecret = options.tokenSecret ?? env.PASSWORD_RESET_TOKEN_SECRET;
  const tokenHash = hashPasswordResetToken(input.token, tokenSecret);
  const valid = await isPasswordResetTokenValid(tokenHash);
  if (!valid) {
    throw new InvalidPasswordResetTokenError();
  }
  return { valid: true };
}

export async function confirmPasswordReset(
  input: { token: string; newPassword: string; requestIp: string; requestId?: string },
  options: PasswordResetServiceOptions = {}
): Promise<PasswordResetConfirmResponse> {
  const tokenSecret = options.tokenSecret ?? env.PASSWORD_RESET_TOKEN_SECRET;
  const tokenHash = hashPasswordResetToken(input.token, tokenSecret);

  const validBeforeHash = await isPasswordResetTokenValid(tokenHash);
  if (!validBeforeHash) {
    throw new InvalidPasswordResetTokenError();
  }

  const passwordHash = await hashPassword(input.newPassword);
  const consumed = await consumePasswordResetTokenAndUpdatePassword({
    tokenHash,
    passwordHash,
    requestIp: input.requestIp
  });

  if (!consumed) {
    throw new InvalidPasswordResetTokenError();
  }

  disconnectUser(consumed.userId, 'session_revoked');
  void realtimeBus
    .publish(consumed.userId, {
      type: 'session.revoked',
      payload: { userId: consumed.userId, reason: 'password_reset' }
    })
    .catch(() => undefined);

  options.logger?.info(
    {
      event: 'auth.password_reset.completed',
      userId: consumed.userId,
      role: consumed.role,
      requestId: input.requestId
    },
    'Password reset completed'
  );

  const mailer = createPasswordResetMailer(options.mailSender);
  const notifyPromise = mailer.sendPasswordChangedEmail(
    { to: consumed.email, displayName: consumed.displayName },
    { logger: options.logger }
  );

  if (options.awaitMailDelivery) {
    await notifyPromise;
  } else {
    void notifyPromise.catch(() => undefined);
  }

  return { message: passwordResetConfirmSuccessMessage };
}
