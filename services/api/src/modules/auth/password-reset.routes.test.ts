import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import Fastify from 'fastify';

process.env.NODE_ENV = 'test';

const [
  { closeRedisConnection },
  { realtimeBus },
  { registerPasswordResetRoutes },
  { buildPasswordResetUrl },
  { generatePasswordResetToken, hashPasswordResetToken }
] = await Promise.all([
  import('../../config/redis.js'),
  import('../../realtime/realtime.bus.js'),
  import('./password-reset.routes.js'),
  import('./password-reset.service.js'),
  import('./password-reset.repository.js')
]);

after(async () => {
  await Promise.all([closeRedisConnection(), realtimeBus.close()]);
});

test('generatePasswordResetToken produces high-entropy tokens with deterministic secret-bound HMAC hashes', () => {
  const secretA = 'secret-a-at-least-thirty-two-bytes-long!!';
  const secretB = 'secret-b-at-least-thirty-two-bytes-long!!';
  const first = generatePasswordResetToken(secretA);
  const second = generatePasswordResetToken(secretA);

  assert.notEqual(first.token, second.token);
  assert.ok(first.token.length >= 43);
  assert.match(first.tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(hashPasswordResetToken(first.token, secretA), first.tokenHash);
  assert.notEqual(hashPasswordResetToken(first.token, secretB), first.tokenHash);
});

test('buildPasswordResetUrl places the token in the URL fragment and trims trailing slashes', () => {
  const url = buildPasswordResetUrl('https://yaskapp.org///', 'tok_123+abc');
  assert.equal(url, 'https://yaskapp.org/reset-password#token=tok_123%2Babc');
});

test('password reset endpoints return 503 with no-store when disabled', async (context) => {
  const app = Fastify();
  context.after(async () => app.close());
  registerPasswordResetRoutes(app, { enabled: false });

  for (const [url, payload] of [
    ['/auth/password-reset/request', { email: 'user@yaskapp.test' }],
    ['/auth/password-reset/validate', { token: 'a'.repeat(43) }],
    ['/auth/password-reset/confirm', { token: 'a'.repeat(43), newPassword: 'newpassword123' }]
  ] as const) {
    const response = await app.inject({ method: 'POST', url, payload });
    assert.equal(response.statusCode, 503, `${url}: ${response.body}`);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.json().error, 'password_reset_disabled');
  }
});

test('password reset routes reject invalid schemas, short passwords, and >72 UTF-8 byte passwords', async (context) => {
  const app = Fastify();
  context.after(async () => app.close());
  registerPasswordResetRoutes(app, { enabled: true });

  const badEmail = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: 'not-an-email' }
  });
  assert.equal(badEmail.statusCode, 400);
  assert.equal(badEmail.json().error, 'validation_error');

  const extraField = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/request',
    payload: { email: 'user@yaskapp.test', username: 'nope' }
  });
  assert.equal(extraField.statusCode, 400);
  assert.equal(extraField.json().error, 'validation_error');

  const shortToken = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/validate',
    payload: { token: 'short' }
  });
  assert.equal(shortToken.statusCode, 400);

  const shortPassword = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/confirm',
    payload: { token: 'a'.repeat(43), newPassword: '1234567' }
  });
  assert.equal(shortPassword.statusCode, 400);
  assert.ok(shortPassword.json().details.newPassword);

  const over72BytesPassword = await app.inject({
    method: 'POST',
    url: '/auth/password-reset/confirm',
    payload: { token: 'a'.repeat(43), newPassword: '🔐'.repeat(19) }
  });
  assert.equal(over72BytesPassword.statusCode, 400);
  assert.match(String(over72BytesPassword.json().details.newPassword?.[0]), /72 UTF-8 bytes/);
});
