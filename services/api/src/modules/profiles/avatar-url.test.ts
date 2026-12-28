import assert from 'node:assert/strict';
import { test } from 'node:test';
import { avatarUrlForUser } from './avatar-url.js';

test('avatarUrlForUser returns null when objectKey is null', () => {
  assert.equal(avatarUrlForUser('user-1', null), null);
});

test('avatarUrlForUser appends a version query parameter derived from objectKey', () => {
  const first = avatarUrlForUser('user-1', 'avatars/user-1/rev-1.webp');
  const second = avatarUrlForUser('user-1', 'avatars/user-1/rev-2.webp');

  assert.equal(first, '/media/avatars/user-1?v=rev-1');
  assert.equal(second, '/media/avatars/user-1?v=rev-2');
  assert.notEqual(first, second);
});
