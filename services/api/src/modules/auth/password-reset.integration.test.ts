import assert from 'node:assert/strict';
import { after, test } from 'node:test';

process.env.NODE_ENV = 'test';

const [
  { buildApp },
  { db, closeDatabaseConnection },
  { closeRedisConnection },
  { closeStorageConnection },
  { addRealtimeClient, resetRealtimeConnectionMetrics },
  { registerNotificationDevice },
  { deleteExpiredPasswordResetTokens, hashPasswordResetToken },
  { passwordResetRequestSuccessMessage }
] = await Promise.all([
  import('../../app.js'),
  import('../../config/database.js'),
  import('../../config/redis.js'),
  import('../../config/storage.js'),
  import('../../realtime/realtime.hub.js'),
  import('../notifications/notification-devices.repository.js'),
  import('./password-reset.repository.js'),
  import('./password-reset.service.js')
]);

import type { MailMessage, MailSender } from '../mail/mail.transport.js';

const sentEmails: MailMessage[] = [];
const captureMailSender: MailSender = {
  async send(message) {
    sentEmails.push(message);
  }
};

const testSecret = 'integration-test-password-reset-secret-at-least-32-bytes';
const app = buildApp({
  passwordReset: {
    enabled: true,
    mailSender: captureMailSender,
    tokenSecret: testSecret,
    publicWebUrl: 'https://yaskapp.org',
    cooldownMs: 0,
    awaitMailDelivery: true,
    skipEmailThrottle: true
  }
});

after(async () => {
  resetRealtimeConnectionMetrics();
  await app.close();
  await closeDatabaseConnection();
  await closeRedisConnection();
  await closeStorageConnection();
});

function extractTokenFromEmail(message: MailMessage): string {
  const match = /#token=([^\s"<]+)/.exec(message.text);
  assert.ok(match?.[1], `Expected reset token fragment in email text:\n${message.text}`);
  return decodeURIComponent(match[1]);
}

async function registerTestAccount(prefix: string) {
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const email = `${prefix}_${suffix}@yaskapp.test`;
  const username = `${prefix}_${suffix}`.slice(0, 30);
  const password = 'InitialPassword123!';
  const registration = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email,
      username,
      password,
      displayName: `Test ${prefix}`,
      countryCode: 'BY'
    }
  });
  assert.equal(registration.statusCode, 201, registration.body);
  const body = registration.json<{ user: { id: string; email: string; username: string }; accessToken: string }>();
  return { ...body, password, setCookie: String(registration.headers['set-cookie']) };
}

test('full password reset flow updates password, revokes sessions/sockets/devices, and notifies user', async () => {
  sentEmails.length = 0;
  const account = await registerTestAccount('pwrst');

  const device = await registerNotificationDevice(account.user.id, `fcm_${Date.now()}_${Math.random()}`, 'android');
  let socketClosed: { code?: number; reason?: string } | null = null;
  const removeSocket = addRealtimeClient(
    {
      readyState: 1,
      send() {},
      close(code?: number, reason?: string) {
        socketClosed = { code, reason };
      }
    },
    account.user.id,
    { sessionVersion: 0 }
  );

  try {
    const reqResponse = await app.inject({
      method: 'POST',
      url: '/auth/password-reset/request',
      payload: { email: `  ${account.user.email.toUpperCase()}  ` }
    });
    assert.equal(reqResponse.statusCode, 202, reqResponse.body);
    assert.equal(reqResponse.headers['cache-control'], 'no-store');
    assert.equal(reqResponse.json().message, passwordResetRequestSuccessMessage);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, account.user.email);

    const token = extractTokenFromEmail(sentEmails[0]);
    const tokenHash = hashPasswordResetToken(token, testSecret);

    // Ensure raw token is never stored in DB.
    const stored = await db.query<{ token_hash: string }>(
      'SELECT token_hash FROM password_reset_tokens WHERE user_id = $1',
      [account.user.id]
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].token_hash, tokenHash);
    assert.notEqual(stored.rows[0].token_hash, token);

    const validateOk = await app.inject({
      method: 'POST',
      url: '/auth/password-reset/validate',
      payload: { token }
    });
    assert.equal(validateOk.statusCode, 200, validateOk.body);
    assert.deepEqual(validateOk.json(), { valid: true });

    const newPassword = 'UpdatedSecurePassword456!';
    const confirmResponse = await app.inject({
      method: 'POST',
      url: '/auth/password-reset/confirm',
      payload: { token, newPassword }
    });
    assert.equal(confirmResponse.statusCode, 200, confirmResponse.body);
    assert.equal(confirmResponse.headers['cache-control'], 'no-store');
    assert.match(String(confirmResponse.headers['set-cookie']), /yaskapp_session=;.*Max-Age=0/);

    // Old JWT Bearer & cookie sessions are invalidated via session_version + 1.
    const oldMe = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { authorization: `Bearer ${account.accessToken}` }
    });
    assert.equal(oldMe.statusCode, 401);

    const oldCookieMe = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { cookie: account.setCookie.split(';', 1)[0] }
    });
    assert.equal(oldCookieMe.statusCode, 401);

    // Active WebSocket was disconnected with session_revoked.
    assert.deepEqual(socketClosed, { code: 4003, reason: 'session_revoked' });

    // Registered push devices are revoked.
    const deviceRow = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM notification_devices WHERE id = $1',
      [device.id]
    );
    assert.ok(deviceRow.rows[0]?.revoked_at instanceof Date);

    // Password-changed notification email was sent.
    assert.equal(sentEmails.length, 2);
    assert.equal(sentEmails[1].to, account.user.email);
    assert.match(sentEmails[1].subject, /password was changed/i);

    // Token is single-use.
    const reuseValidate = await app.inject({
      method: 'POST',
      url: '/auth/password-reset/validate',
      payload: { token }
    });
    assert.equal(reuseValidate.statusCode, 400);
    assert.equal(reuseValidate.json().error, 'invalid_or_expired_token');

    const reuseConfirm = await app.inject({
      method: 'POST',
      url: '/auth/password-reset/confirm',
      payload: { token, newPassword: 'AnotherPassword789!' }
    });
    assert.equal(reuseConfirm.statusCode, 400);

    // Old password fails; new password succeeds.
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { login: account.user.email, password: account.password }
    });
    assert.equal(oldLogin.statusCode, 401);

    const newLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { login: account.user.email, password: newPassword }
    });
    assert.equal(newLogin.statusCode, 200, newLogin.body);
  } finally {
    removeSocket();
  }
});

test('request returns identical 202 and sends no mail for missing, deleted, blocked, or permanently banned users', async () => {
  sentEmails.length = 0;
  const blocked = await registerTestAccount('pwblk');
  const deleted = await registerTestAccount('pwdel');
  const banned = await registerTestAccount('pwban');

  await db.query("UPDATE users SET status = 'blocked' WHERE id = $1", [blocked.user.id]);
  await db.query("UPDATE users SET status = 'deleted', deleted_at = now() WHERE id = $1", [deleted.user.id]);
  await db.query(
    `INSERT INTO sanctions (user_id, type, status, reason, starts_at)
     VALUES ($1, 'permanent_ban', 'active', 'test permanent ban', now() - interval '1 minute')`,
    [banned.user.id]
  );

  for (const email of [
    `nonexistent_${Date.now()}@yaskapp.test`,
    blocked.user.email,
    deleted.user.email,
    banned.user.email
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/password-reset/request',
      payload: { email }
    });
    assert.equal(response.statusCode, 202, response.body);
    assert.equal(response.json().message, passwordResetRequestSuccessMessage);
  }

  assert.equal(sentEmails.length, 0);
});

test('issuing a new token revokes prior active tokens and parallel confirms succeed only once', async () => {
  sentEmails.length = 0;
  const account = await registerTestAccount('pwpar');

  await app.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: account.user.email }
  });
  const firstToken = extractTokenFromEmail(sentEmails[0]);

  await app.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: account.user.email }
  });
  const secondToken = extractTokenFromEmail(sentEmails[1]);
  assert.notEqual(firstToken, secondToken);

  const firstValidate = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/validate',
    payload: { token: firstToken }
  });
  assert.equal(firstValidate.statusCode, 400);

  const [firstAttempt, secondAttempt] = await Promise.all([
    app.inject({
      method: 'POST',
      url: '/auth/password-reset/confirm',
      payload: { token: secondToken, newPassword: 'ParallelPassword1!' }
    }),
    app.inject({
      method: 'POST',
      url: '/auth/password-reset/confirm',
      payload: { token: secondToken, newPassword: 'ParallelPassword2!' }
    })
  ]);

  const statuses = [firstAttempt.statusCode, secondAttempt.statusCode].sort();
  assert.deepEqual(statuses, [200, 400]);
});

test('cooldown suppresses duplicate reset emails while returning 202', async (context) => {
  const localEmails: MailMessage[] = [];
  const cooldownApp = buildApp({
    passwordReset: {
      enabled: true,
      mailSender: { async send(msg) { localEmails.push(msg); } },
      tokenSecret: testSecret,
      publicWebUrl: 'https://yaskapp.org',
      cooldownMs: 60_000,
      awaitMailDelivery: true,
      skipEmailThrottle: true
    }
  });
  context.after(async () => cooldownApp.close());

  const account = await registerTestAccount('pwcld');

  const first = await cooldownApp.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: account.user.email }
  });
  const second = await cooldownApp.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: account.user.email }
  });

  assert.equal(first.statusCode, 202);
  assert.equal(second.statusCode, 202);
  assert.equal(localEmails.length, 1);
});

test('expired tokens are rejected and removed by deleteExpiredPasswordResetTokens', async () => {
  sentEmails.length = 0;
  const account = await registerTestAccount('pwexp');

  await app.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: account.user.email }
  });
  const token = extractTokenFromEmail(sentEmails[0]);
  const tokenHash = hashPasswordResetToken(token, testSecret);

  await db.query(
    `UPDATE password_reset_tokens
        SET created_at = now() - interval '30 hours',
            expires_at = now() - interval '25 hours'
      WHERE token_hash = $1`,
    [tokenHash]
  );

  const validateExpired = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/validate',
    payload: { token }
  });
  assert.equal(validateExpired.statusCode, 400);

  const deletedCount = await deleteExpiredPasswordResetTokens(24);
  assert.ok(deletedCount >= 1);

  const remaining = await db.query(
    'SELECT 1 FROM password_reset_tokens WHERE token_hash = $1',
    [tokenHash]
  );
  assert.equal(remaining.rows.length, 0);
});

test('account deletion invalidates and purges active password reset tokens', async () => {
  sentEmails.length = 0;
  const account = await registerTestAccount('pwacd');

  await app.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: account.user.email }
  });
  const resetToken = extractTokenFromEmail(sentEmails[0]);

  const verifyDeletion = await app.inject({
    method: 'POST',
    url: '/auth/account-deletion/verification',
    headers: { authorization: `Bearer ${account.accessToken}` },
    payload: { password: account.password }
  });
  assert.equal(verifyDeletion.statusCode, 200, verifyDeletion.body);
  const { deletionToken } = verifyDeletion.json<{ deletionToken: string }>();

  const acceptDeletion = await app.inject({
    method: 'DELETE',
    url: '/auth/me',
    headers: { authorization: `Bearer ${deletionToken}` },
    payload: { confirm: true }
  });
  assert.equal(acceptDeletion.statusCode, 202, acceptDeletion.body);

  const rows = await db.query(
    'SELECT 1 FROM password_reset_tokens WHERE user_id = $1',
    [account.user.id]
  );
  assert.equal(rows.rows.length, 0);

  const confirmAfterDelete = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/confirm',
    payload: { token: resetToken, newPassword: 'NewPasswordAfterDelete1!' }
  });
  assert.equal(confirmAfterDelete.statusCode, 400);
});

test('per-email silent throttle suppresses requests after 3 attempts while still returning 202', async (context) => {
  const localEmails: MailMessage[] = [];
  const throttledApp = buildApp({
    passwordReset: {
      enabled: true,
      mailSender: { async send(msg) { localEmails.push(msg); } },
      tokenSecret: testSecret,
      publicWebUrl: 'https://yaskapp.org',
      cooldownMs: 0,
      awaitMailDelivery: true,
      skipEmailThrottle: false
    }
  });
  context.after(async () => throttledApp.close());

  const account = await registerTestAccount('pwthr');

  for (let i = 0; i < 4; i += 1) {
    const response = await throttledApp.inject({
      method: 'POST',
      url: '/auth/password-reset/request',
      payload: { email: account.user.email }
    });
    assert.equal(response.statusCode, 202, response.body);
  }

  assert.equal(localEmails.length, 3);
});
