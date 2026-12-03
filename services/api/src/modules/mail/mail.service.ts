import { renderPasswordChangedEmail, renderPasswordResetEmail } from './mail.templates.js';
import { getDefaultMailSender, type MailMessage, type MailSender } from './mail.transport.js';

export type MailLogger = {
  warn: (obj: Record<string, unknown>, message: string) => void;
  error: (obj: Record<string, unknown>, message: string) => void;
};

export type SendRetryOptions = {
  maxAttempts?: number;
  retryDelaysMs?: readonly number[];
  logger?: MailLogger;
  kind?: string;
  sleep?: (ms: number) => Promise<void>;
};

const defaultRetryDelaysMs = [1_000, 3_000] as const;

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function safeMailErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; responseCode?: unknown };
    if (typeof candidate.code === 'string' && candidate.code.length > 0) return candidate.code;
    if (typeof candidate.responseCode === 'number') return `SMTP_${candidate.responseCode}`;
  }
  return 'mail_send_failed';
}

export async function sendMailWithRetry(
  sender: MailSender,
  message: MailMessage,
  options: SendRetryOptions = {}
): Promise<boolean> {
  const maxAttempts = Math.max(options.maxAttempts ?? 3, 1);
  const retryDelaysMs = options.retryDelaysMs ?? defaultRetryDelaysMs;
  const sleep = options.sleep ?? defaultSleep;
  const kind = options.kind ?? 'transactional';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await sender.send(message);
      return true;
    } catch (error) {
      const errorCode = safeMailErrorCode(error);
      if (attempt < maxAttempts) {
        options.logger?.warn(
          { mailKind: kind, attempt, maxAttempts, errorCode },
          'Transactional email delivery failed; retrying'
        );
        const delayMs = retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] ?? 1_000;
        if (delayMs > 0) await sleep(delayMs);
      } else {
        options.logger?.error(
          { mailKind: kind, attempt, maxAttempts, errorCode },
          'Transactional email delivery exhausted retries'
        );
      }
    }
  }

  return false;
}

export function createPasswordResetMailer(sender?: MailSender) {
  const resolveSender = () => sender ?? getDefaultMailSender();

  return {
    sendPasswordResetEmail(
      input: { to: string; displayName: string; resetUrl: string; expiresInMinutes: number },
      options?: Omit<SendRetryOptions, 'kind'>
    ) {
      const rendered = renderPasswordResetEmail({
        displayName: input.displayName,
        resetUrl: input.resetUrl,
        expiresInMinutes: input.expiresInMinutes
      });
      return sendMailWithRetry(
        resolveSender(),
        { to: input.to, ...rendered },
        { ...options, kind: 'password_reset' }
      );
    },

    sendPasswordChangedEmail(
      input: { to: string; displayName: string },
      options?: Omit<SendRetryOptions, 'kind'>
    ) {
      const rendered = renderPasswordChangedEmail({ displayName: input.displayName });
      return sendMailWithRetry(
        resolveSender(),
        { to: input.to, ...rendered },
        { ...options, kind: 'password_changed' }
      );
    }
  };
}
