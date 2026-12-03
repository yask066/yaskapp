import assert from 'node:assert/strict';
import { test } from 'node:test';

import { renderPasswordChangedEmail, renderPasswordResetEmail } from './mail.templates.js';
import { sendMailWithRetry } from './mail.service.js';
import type { MailMessage, MailSender } from './mail.transport.js';

test('renderPasswordResetEmail escapes HTML and preserves URL and expiry in text and HTML', () => {
  const resetUrl = 'https://yaskapp.org/reset-password#token=abc_123&x=<script>';
  const rendered = renderPasswordResetEmail({
    displayName: '<b>Alice & Co</b>',
    resetUrl,
    expiresInMinutes: 30
  });

  assert.equal(rendered.subject, 'Reset your Yaskapp password');
  assert.match(rendered.text, /Hi <b>Alice & Co<\/b>,/);
  assert.match(rendered.text, /30 minutes/);
  assert.ok(rendered.text.includes(resetUrl));

  assert.ok(!rendered.html.includes('<b>Alice'));
  assert.ok(!rendered.html.includes('<script>'));
  assert.ok(rendered.html.includes('&lt;b&gt;Alice &amp; Co&lt;/b&gt;'));
  assert.ok(rendered.html.includes('&lt;script&gt;'));
  assert.match(rendered.html, /30 minutes/);
});

test('renderPasswordChangedEmail escapes HTML display names', () => {
  const rendered = renderPasswordChangedEmail({ displayName: '"Bob" <admin>' });
  assert.equal(rendered.subject, 'Your Yaskapp password was changed');
  assert.ok(rendered.html.includes('&quot;Bob&quot; &lt;admin&gt;'));
  assert.ok(!rendered.html.includes('<admin>'));
});

test('sendMailWithRetry retries transient failures and omits sensitive fields from logs', async () => {
  let attempts = 0;
  const sender: MailSender = {
    async send() {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error('temporary failure') as Error & { code?: string };
        error.code = 'ETIMEDOUT';
        throw error;
      }
    }
  };

  const warnings: Array<{ obj: Record<string, unknown>; message: string }> = [];
  const errors: Array<{ obj: Record<string, unknown>; message: string }> = [];
  const message: MailMessage = {
    to: 'secret-user@example.com',
    subject: 'Reset your Yaskapp password',
    text: 'https://yaskapp.org/reset-password#token=SUPER_SECRET_TOKEN',
    html: '<p>SUPER_SECRET_TOKEN</p>'
  };

  const delivered = await sendMailWithRetry(sender, message, {
    maxAttempts: 3,
    retryDelaysMs: [0, 0],
    sleep: async () => undefined,
    kind: 'password_reset',
    logger: {
      warn: (obj, msg) => warnings.push({ obj, message: msg }),
      error: (obj, msg) => errors.push({ obj, message: msg })
    }
  });

  assert.equal(delivered, true);
  assert.equal(attempts, 3);
  assert.equal(warnings.length, 2);
  assert.equal(errors.length, 0);
  const serializedLogs = JSON.stringify(warnings);
  assert.ok(!serializedLogs.includes('secret-user@example.com'));
  assert.ok(!serializedLogs.includes('SUPER_SECRET_TOKEN'));
});

test('sendMailWithRetry returns false and logs error once retries are exhausted', async () => {
  let attempts = 0;
  const sender: MailSender = {
    async send() {
      attempts += 1;
      throw Object.assign(new Error('smtp down'), { responseCode: 554 });
    }
  };
  const errors: Array<{ obj: Record<string, unknown>; message: string }> = [];

  const delivered = await sendMailWithRetry(
    sender,
    { to: 'a@example.com', subject: 's', text: 't', html: 'h' },
    {
      maxAttempts: 2,
      retryDelaysMs: [0],
      sleep: async () => undefined,
      logger: {
        warn: () => undefined,
        error: (obj, msg) => errors.push({ obj, message: msg })
      }
    }
  );

  assert.equal(delivered, false);
  assert.equal(attempts, 2);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].obj.errorCode, 'SMTP_554');
});
