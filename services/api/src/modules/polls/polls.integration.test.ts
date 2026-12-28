import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  countryCatalogVersion,
  supportedCountryCodes
} from '../countries.js';
import {
  cleanupPollPaginationFixtures,
  expandPollPaginationFixtures,
  readPollPaginationFixtures,
  seedPollPaginationFixtures
} from './poll-pagination.fixtures.js';

process.env.NODE_ENV = 'test';

const { env } = await import('../../config/env.js');

const [
  { buildApp },
  { closeDatabaseConnection, db },
  { closeRedisConnection },
  { closeStorageConnection },
  { createPollCursorOwnerKey }
] = await Promise.all([
  import('../../app.js'),
  import('../../config/database.js'),
  import('../../config/redis.js'),
  import('../../config/storage.js'),
  import('./poll-pagination.js')
]);

const app = buildApp();
app.get('/test-error-handler', async () => {
  throw new Error('sensitive internal detail');
});
const createdUserIds = new Set<string>();

test('country catalog contains unique uppercase ISO alpha-2 codes', () => {
  assert.equal(countryCatalogVersion, 1);
  assert.equal(new Set(supportedCountryCodes).size, supportedCountryCodes.length);
  assert.ok(supportedCountryCodes.every((code) => /^[A-Z]{2}$/.test(code)));
});

type AuthResponse = {
  user: {
    id: string;
    username: string;
    role: 'user' | 'moderator' | 'superadmin';
    profile: {
      displayName: string;
      bio: string | null;
      countryCode: string | null;
      avatarObjectKey: string | null;
      avatarUrl: string | null;
      pollsCount: number;
    };
  };
  accessToken: string;
};

type ProfileResponse = {
  user: {
    id: string;
    profile: {
      displayName: string;
      bio: string | null;
      countryCode: string | null;
    };
  };
};

type PollResponse = {
  poll: {
    id: string;
    authorId: string;
    question: string;
    imageUrl?: string | null;
    options: Array<{
      id: string;
      text: string;
      votesCount: number;
    }>;
    votesCount: number;
    commentsCount: number;
    likesCount: number;
    viewerHasLiked: boolean;
    viewerVoteOptionId: string | null;
    stateRevisions: { votes: string; likes: string; comments: string };
  };
};

type ListPollsResponse = {
  items: Array<PollResponse['poll']>;
  nextCursor?: string | null;
};

type ListCommentsResponse = {
  items: Array<{
    id: string;
    pollId: string;
    author: {
      id: string;
      username: string;
      displayName: string;
    };
    body: string;
    likesCount: number;
    viewerHasLiked: boolean;
    parentCommentId: string | null;
    repliesCount: number;
  }>;
  nextCursor: string | null;
};

type CreateCommentResponse = {
  comment: ListCommentsResponse['items'][number];
  poll: PollResponse['poll'];
};

type VoteResponse = {
  poll: {
    id: string;
    votesCount: number;
    viewerVoteOptionId: string | null;
  };
  vote: {
    pollId: string;
    optionId: string;
    votesCount: number;
  };
};

type FollowResponse = {
  following: boolean;
  followerFollowingCount: number;
  followeeFollowersCount: number;
};

function uniqueSuffix() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function registerTestUser() {
  const suffix = uniqueSuffix();
  const password = 'password123';
  const username = `test_${suffix}`;

  const response = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `${username}@yaskapp.test`,
      username,
      password,
      displayName: 'Test User',
      countryCode: 'BY'
    }
  });

  assert.equal(response.statusCode, 201, response.body);

  const auth = response.json<AuthResponse>();
  assert.equal(auth.user.profile.countryCode, 'BY');
  createdUserIds.add(auth.user.id);

  return {
    ...auth,
    password
  };
}

async function createPopularFixturePoll(author: AuthResponse, question: string, votesCount: number) {
  const response = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: { question, options: ['Yes', 'No'] }
  });
  assert.equal(response.statusCode, 201, response.body);
  const poll = response.json<PollResponse>().poll;
  await db.query(
    'UPDATE polls SET votes_count = $2, likes_count = 0, comments_count = 0 WHERE id = $1',
    [poll.id, votesCount]
  );
  return poll;
}

async function cleanupPopularFixturePolls(ownerId: string, pollIds: string[]) {
  const ownerKey = createPollCursorOwnerKey({ type: 'user', userId: ownerId });
  await db.query('DELETE FROM poll_feed_snapshots WHERE owner_key = $1', [ownerKey]);
  if (pollIds.length > 0) {
    await db.query('DELETE FROM polls WHERE id = ANY($1::uuid[])', [pollIds]);
  }
}

test('newly registered users receive the default user role', async () => {
  const auth = await registerTestUser();
  assert.equal(auth.user.role, 'user');
});

test('admin capabilities are resolved on the backend without exposing them in AuthUser', async () => {
  const user = await registerTestUser();
  const forbiddenResponse = await app.inject({
    method: 'GET',
    url: '/admin/capabilities',
    headers: bearer(user.accessToken)
  });
  assert.equal(forbiddenResponse.statusCode, 403, forbiddenResponse.body);

  await db.query('UPDATE users SET role = $1 WHERE id = $2', ['moderator', user.user.id]);
  const capabilitiesResponse = await app.inject({
    method: 'GET',
    url: '/admin/capabilities',
    headers: bearer(user.accessToken)
  });
  assert.equal(capabilitiesResponse.statusCode, 200, capabilitiesResponse.body);
  assert.deepEqual(capabilitiesResponse.json<{ permissions: string[] }>().permissions, [
    'admin.users.read',
    'admin.users.block',
    'admin.users.unblock',
    'admin.polls.read',
    'admin.polls.delete',
    'admin.comments.delete'
  ]);
});

test('moderator can block a user and the blocked session stops working', async () => {
  const moderator = await registerTestUser();
  const target = await registerTestUser();

  await db.query('UPDATE users SET role = $1 WHERE id = $2', [
    'moderator',
    moderator.user.id
  ]);

  const forbiddenResponse = await app.inject({
    method: 'POST',
    url: `/admin/users/${target.user.id}/block`,
    headers: bearer(target.accessToken),
    payload: { reason: 'Attempted self-service moderation.' }
  });

  assert.equal(forbiddenResponse.statusCode, 403, forbiddenResponse.body);

  const missingReasonResponse = await app.inject({
    method: 'POST',
    url: `/admin/users/${target.user.id}/block`,
    headers: bearer(moderator.accessToken),
    payload: {}
  });

  assert.equal(missingReasonResponse.statusCode, 400, missingReasonResponse.body);

  const blockResponse = await app.inject({
    method: 'POST',
    url: `/admin/users/${target.user.id}/block`,
    headers: bearer(moderator.accessToken),
    payload: { reason: 'Spam content.' }
  });

  assert.equal(blockResponse.statusCode, 200, blockResponse.body);
  assert.equal(blockResponse.json<{ user: { status: string } }>().user.status, 'blocked');

  const blockedSessionResponse = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: bearer(target.accessToken)
  });

  assert.equal(blockedSessionResponse.statusCode, 401, blockedSessionResponse.body);
});

test('moderator can list and delete polls and comments', async () => {
  const moderator = await registerTestUser();
  const author = await registerTestUser();
  const superadmin = await registerTestUser();

  await db.query('UPDATE users SET role = $1 WHERE id = $2', [
    'moderator',
    moderator.user.id
  ]);
  await db.query('UPDATE users SET role = $1 WHERE id = $2', [
    'superadmin',
    superadmin.user.id
  ]);

  const pollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'Which poll should moderation inspect?',
      options: ['First', 'Second']
    }
  });
  assert.equal(pollResponse.statusCode, 201, pollResponse.body);
  const poll = pollResponse.json<PollResponse>().poll;

  const forbiddenResponse = await app.inject({
    method: 'GET',
    url: '/admin/polls',
    headers: bearer(author.accessToken)
  });
  assert.equal(forbiddenResponse.statusCode, 403, forbiddenResponse.body);

  const listResponse = await app.inject({
    method: 'GET',
    url: '/admin/polls?limit=10',
    headers: bearer(moderator.accessToken)
  });
  assert.equal(listResponse.statusCode, 200, listResponse.body);
  assert.ok(
    listResponse.json<{ items: Array<{ id: string }> }>().items.some(
      (item) => item.id === poll.id
    )
  );

  const deletePollResponse = await app.inject({
    method: 'DELETE',
    url: `/admin/polls/${poll.id}`,
    headers: bearer(moderator.accessToken),
    payload: { reason: 'Violates content rules.' }
  });
  assert.equal(deletePollResponse.statusCode, 204, deletePollResponse.body);

  const moderatorAuditResponse = await app.inject({
    method: 'GET',
    url: '/admin/audit',
    headers: bearer(moderator.accessToken)
  });
  assert.equal(moderatorAuditResponse.statusCode, 403, moderatorAuditResponse.body);

  const superadminAuditResponse = await app.inject({
    method: 'GET',
    url: `/admin/audit?targetType=poll&targetId=${poll.id}`,
    headers: bearer(superadmin.accessToken)
  });
  assert.equal(superadminAuditResponse.statusCode, 200, superadminAuditResponse.body);
  const pollAuditItems = superadminAuditResponse.json<{
    items: Array<{ action: string; targetId: string; reason: string }>
  }>().items;
  assert.equal(
    pollAuditItems.filter((item) => item.action === 'poll.deleted_by_admin').length,
    1
  );
  assert.equal(pollAuditItems[0]?.targetId, poll.id);
  assert.equal(pollAuditItems[0]?.reason, 'Violates content rules.');

  const repeatedDeleteResponse = await app.inject({
    method: 'DELETE',
    url: `/admin/polls/${poll.id}`,
    headers: bearer(moderator.accessToken),
    payload: { reason: 'Repeated moderation request.' }
  });
  assert.equal(repeatedDeleteResponse.statusCode, 204, repeatedDeleteResponse.body);

  const secondPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'Which comment should moderation remove?',
      options: ['Keep', 'Remove']
    }
  });
  assert.equal(secondPollResponse.statusCode, 201, secondPollResponse.body);
  const secondPoll = secondPollResponse.json<PollResponse>().poll;
  const commentInsert = await db.query<{ id: string }>(
    `
      INSERT INTO comments (poll_id, author_id, body)
      VALUES ($1, $2, $3)
      RETURNING id
    `,
    [secondPoll.id, author.user.id, 'This comment violates the rules.']
  );
  const commentId = commentInsert.rows[0]?.id;
  assert.ok(commentId);

  const deleteCommentResponse = await app.inject({
    method: 'DELETE',
    url: `/admin/comments/${commentId}`,
    headers: bearer(moderator.accessToken),
    payload: { reason: 'Abusive comment.' }
  });
  assert.equal(deleteCommentResponse.statusCode, 204, deleteCommentResponse.body);
});

test('superadmin can manage user lifecycle through the admin API', async () => {
  const superadmin = await registerTestUser();
  const target = await registerTestUser();
  const regular = await registerTestUser();

  await db.query('UPDATE users SET role = $1 WHERE id = $2', [
    'superadmin',
    superadmin.user.id
  ]);

  const regularListResponse = await app.inject({
    method: 'GET',
    url: '/admin/users',
    headers: bearer(regular.accessToken)
  });
  assert.equal(regularListResponse.statusCode, 403, regularListResponse.body);

  const listResponse = await app.inject({
    method: 'GET',
    url: '/admin/users?limit=1',
    headers: bearer(superadmin.accessToken)
  });
  assert.equal(listResponse.statusCode, 200, listResponse.body);
  assert.equal(typeof listResponse.json<{ nextCursor: string | null }>().nextCursor, 'string');
  assert.equal(listResponse.json<{ items: Array<{ id: string }> }>().items.length, 1);

  const cursorResponse = await app.inject({
    method: 'GET',
    url: `/admin/users?limit=1&cursor=${encodeURIComponent(listResponse.json<{ nextCursor: string }>().nextCursor)}`,
    headers: bearer(superadmin.accessToken)
  });
  assert.equal(cursorResponse.statusCode, 200, cursorResponse.body);

  const dateFilteredUsersResponse = await app.inject({
    method: 'GET',
    url: `/admin/users?createdFrom=2000-01-01T00:00:00.000Z&createdTo=2100-01-01T00:00:00.000Z&limit=10`,
    headers: bearer(superadmin.accessToken)
  });
  assert.equal(dateFilteredUsersResponse.statusCode, 200, dateFilteredUsersResponse.body);

  const detailResponse = await app.inject({
    method: 'GET',
    url: `/admin/users/${target.user.id}`,
    headers: bearer(superadmin.accessToken)
  });
  assert.equal(detailResponse.statusCode, 200, detailResponse.body);

  const roleResponse = await app.inject({
    method: 'PATCH',
    url: `/admin/users/${target.user.id}/role`,
    headers: bearer(superadmin.accessToken),
    payload: { role: 'moderator', reason: 'Promoted for moderation duties.' }
  });
  assert.equal(roleResponse.statusCode, 200, roleResponse.body);
  assert.equal(roleResponse.json<{ user: { role: string } }>().user.role, 'moderator');

  const blockResponse = await app.inject({
    method: 'POST',
    url: `/admin/users/${target.user.id}/block`,
    headers: bearer(superadmin.accessToken),
    payload: { reason: 'Temporary restriction.' }
  });
  assert.equal(blockResponse.statusCode, 200, blockResponse.body);

  const unblockResponse = await app.inject({
    method: 'POST',
    url: `/admin/users/${target.user.id}/unblock`,
    headers: bearer(superadmin.accessToken),
    payload: { reason: 'Restriction lifted.' }
  });
  assert.equal(unblockResponse.statusCode, 200, unblockResponse.body);
  assert.equal(
    unblockResponse.json<{ user: { status: string } }>().user.status,
    'active'
  );

  const deleteResponse = await app.inject({
    method: 'DELETE',
    url: `/admin/users/${target.user.id}`,
    headers: bearer(superadmin.accessToken),
    payload: { reason: 'Account violates platform rules.' }
  });
  assert.equal(deleteResponse.statusCode, 204, deleteResponse.body);

  const selfRoleResponse = await app.inject({
    method: 'PATCH',
    url: `/admin/users/${superadmin.user.id}/role`,
    headers: bearer(superadmin.accessToken),
    payload: { role: 'user', reason: 'Invalid self-demotion.' }
  });
  assert.equal(selfRoleResponse.statusCode, 409, selfRoleResponse.body);

  const deletedDetailResponse = await app.inject({
    method: 'GET',
    url: `/admin/users/${target.user.id}`,
    headers: bearer(superadmin.accessToken)
  });
  assert.equal(deletedDetailResponse.statusCode, 200, deletedDetailResponse.body);
  assert.equal(
    deletedDetailResponse.json<{ user: { status: string } }>().user.status,
    'deleted'
  );

  const userAuditResponse = await app.inject({
    method: 'GET',
    url: `/admin/audit?targetType=user&targetId=${target.user.id}`,
    headers: bearer(superadmin.accessToken)
  });
  assert.equal(userAuditResponse.statusCode, 200, userAuditResponse.body);
  assert.deepEqual(
    userAuditResponse.json<{ items: Array<{ action: string; reason: string }> }>().items
      .map((item) => item.action),
    ['user.deleted', 'user.unblocked', 'user.blocked', 'user.role_changed']
  );
});

function bearer(accessToken: string) {
  return {
    authorization: `Bearer ${accessToken}`
  };
}

function multipartFileBody(
  boundary: string,
  fieldName: string,
  content: string | Buffer
) {
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="avatar.png"\r\n` +
      'Content-Type: image/png\r\n\r\n'
  );
  const body = typeof content === 'string' ? Buffer.from(content) : content;
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);

  return Buffer.concat([header, body, footer]);
}

function multipartPollBody(
  boundary: string,
  image: Buffer,
  visibility?: 'public' | 'followers' | 'private'
) {
  const fields = [
    ['question', 'Poll with an image'],
    ['options', JSON.stringify(['Yes', 'No'])],
    ...(visibility ? [['visibility', visibility]] : [])
  ].map(([name, value]) =>
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
        `${value}\r\n`
    )
  );
  const fileHeader = Buffer.from(
    `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="image"; filename="poll.png"\r\n' +
      'Content-Type: image/png\r\n\r\n'
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);

  return Buffer.concat([...fields, fileHeader, image, footer]);
}

function animatedWebpBody() {
  const body = Buffer.alloc(12 + 8 + 10);

  body.write('RIFF', 0, 'ascii');
  body.writeUInt32LE(body.length - 8, 4);
  body.write('WEBP', 8, 'ascii');
  body.write('VP8X', 12, 'ascii');
  body.writeUInt32LE(10, 16);
  body[20] = 0x02;

  return body;
}

test('global error handler returns safe and consistent errors', async () => {
  const notFoundResponse = await app.inject({
    method: 'GET',
    url: '/route-that-does-not-exist'
  });

  assert.equal(notFoundResponse.statusCode, 404, notFoundResponse.body);
  assert.deepEqual(notFoundResponse.json(), {
    error: 'not_found',
    message: 'Route was not found.'
  });

  const malformedJsonResponse = await app.inject({
    method: 'POST',
    url: '/auth/register',
    headers: {
      'content-type': 'application/json'
    },
    payload: '{"email":'
  });

  assert.equal(malformedJsonResponse.statusCode, 400, malformedJsonResponse.body);
  assert.deepEqual(malformedJsonResponse.json(), {
    error: 'validation_error',
    message: 'Request input is invalid.'
  });

  const internalErrorResponse = await app.inject({
    method: 'GET',
    url: '/test-error-handler'
  });

  assert.equal(internalErrorResponse.statusCode, 500, internalErrorResponse.body);
  assert.deepEqual(internalErrorResponse.json(), {
    error: 'internal_server_error',
    message: 'An unexpected error occurred.'
  });
});

test('health endpoints report service status', async () => {
  const healthResponse = await app.inject({
    method: 'GET',
    url: '/health'
  });

  assert.equal(healthResponse.statusCode, 200, healthResponse.body);
  assert.deepEqual(healthResponse.json(), {
    status: 'ok',
    service: 'api'
  });

  const databaseHealthResponse = await app.inject({
    method: 'GET',
    url: '/health/db'
  });

  assert.equal(databaseHealthResponse.statusCode, 200, databaseHealthResponse.body);
  assert.equal(databaseHealthResponse.json<{ status: string }>().status, 'ok');

  const readinessResponse = await app.inject({
    method: 'GET',
    url: '/health/ready'
  });

  assert.ok([200, 503].includes(readinessResponse.statusCode), readinessResponse.body);

  if (readinessResponse.statusCode === 503) {
    assert.deepEqual(readinessResponse.json(), {
      status: 'unavailable',
      service: 'api'
    });
    return;
  }

  const readiness = readinessResponse.json<{
    status: string;
    database: { connected: boolean };
    redis: { connected: boolean };
    storage: { connected: boolean };
  }>();
  assert.equal(readiness.status, 'ready');
  assert.equal(readiness.database.connected, true);
  assert.equal(readiness.redis.connected, true);
  assert.equal(readiness.storage.connected, true);
});

test('authentication rejects invalid credentials and duplicate registration', async () => {
  const registered = await registerTestUser();

  const duplicateResponse = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `${registered.user.username}@yaskapp.test`,
      username: registered.user.username,
      password: registered.password,
      countryCode: 'BY'
    }
  });

  assert.equal(duplicateResponse.statusCode, 409, duplicateResponse.body);
  assert.equal(duplicateResponse.json<{ error: string }>().error, 'conflict');

  const wrongPasswordResponse = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: {
      login: registered.user.username,
      password: 'wrong-password'
    }
  });

  assert.equal(wrongPasswordResponse.statusCode, 401, wrongPasswordResponse.body);
  assert.equal(wrongPasswordResponse.json<{ error: string }>().error, 'unauthorized');
});

test('poll creation rejects invalid dates and supports up to six options', async () => {
  const registered = await registerTestUser();

  const pastPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'This poll should be rejected.',
      options: ['Yes', 'No'],
      endsAt: '2020-01-01T00:00:00.000Z'
    }
  });

  assert.equal(pastPollResponse.statusCode, 400, pastPollResponse.body);

  const sixOptionsResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'This poll has too many options.',
      options: ['1', '2', '3', '4', '5', '6']
    }
  });

  assert.equal(sixOptionsResponse.statusCode, 201, sixOptionsResponse.body);
});

after(async () => {
  for (const userId of createdUserIds) {
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
  }

  await app.close();
  await closeDatabaseConnection();
  await closeRedisConnection();
  closeStorageConnection();
});

test('auth and polls happy path works end to end', async () => {
  const registered = await registerTestUser();

  const loginResponse = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: {
      login: registered.user.username,
      password: registered.password
    }
  });

  assert.equal(loginResponse.statusCode, 200, loginResponse.body);

  const login = loginResponse.json<AuthResponse>();
  assert.equal(login.user.id, registered.user.id);
  assert.equal(login.user.profile.countryCode, 'BY');
  assert.ok(login.accessToken);

  const meResponse = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: bearer(login.accessToken)
  });

  assert.equal(meResponse.statusCode, 200, meResponse.body);
  assert.equal(
    meResponse.json<AuthResponse>().user.profile.countryCode,
    'BY'
  );

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(login.accessToken),
    payload: {
      question: 'Which backend integration path should stay green?',
      options: ['Register', 'Create poll', 'Vote']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;
  assert.equal(createdPoll.options.length, 3);
  assert.equal(createdPoll.votesCount, 0);

  const listPollsResponse = await app.inject({
    method: 'GET',
    url: '/polls?limit=5'
  });

  assert.equal(listPollsResponse.statusCode, 200, listPollsResponse.body);

  const polls = listPollsResponse.json<ListPollsResponse>();
  assert.ok(polls.items.some((poll) => poll.id === createdPoll.id));

  const optionId = createdPoll.options[0]?.id;
  assert.ok(optionId);

  const voteResponse = await app.inject({
    method: 'POST',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(login.accessToken),
    payload: {
      optionId
    }
  });

  assert.equal(voteResponse.statusCode, 201, voteResponse.body);

  const vote = voteResponse.json<VoteResponse>();
  assert.equal(vote.poll.id, createdPoll.id);
  assert.equal(vote.poll.votesCount, 1);
  assert.equal(vote.poll.viewerVoteOptionId, optionId);
  assert.equal(vote.vote.pollId, createdPoll.id);
  assert.equal(vote.vote.optionId, optionId);
  assert.equal(vote.vote.votesCount, 1);

  const duplicateVoteResponse = await app.inject({
    method: 'POST',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(login.accessToken),
    payload: {
      optionId
    }
  });

  assert.equal(duplicateVoteResponse.statusCode, 409, duplicateVoteResponse.body);

  const duplicateVoteState = await db.query<{
    poll_votes_count: string;
    option_votes_count: number;
    poll_votes_total: number;
    votes_revision: string;
  }>(
    `
      SELECT
        (SELECT count(*) FROM poll_votes WHERE poll_id = $1 AND voter_id = $2)
          AS poll_votes_count,
        (SELECT votes_count FROM poll_options WHERE id = $3)
          AS option_votes_count,
        (SELECT votes_count FROM polls WHERE id = $1)
          AS poll_votes_total,
        (SELECT votes_revision::text FROM polls WHERE id = $1)
          AS votes_revision
    `,
    [createdPoll.id, login.user.id, optionId]
  );

  assert.equal(duplicateVoteState.rows[0]?.poll_votes_count, '1');
  assert.equal(duplicateVoteState.rows[0]?.option_votes_count, 1);
  assert.equal(duplicateVoteState.rows[0]?.poll_votes_total, 1);
  assert.equal(duplicateVoteState.rows[0]?.votes_revision, '1');

  const legacyChangeResponse = await app.inject({
    method: 'POST',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(login.accessToken),
    payload: {
      optionId: createdPoll.options[1]?.id
    }
  });

  assert.equal(legacyChangeResponse.statusCode, 409, legacyChangeResponse.body);
  assert.equal(
    legacyChangeResponse.json<{ error: string }>().error,
    'already_voted'
  );

  const changeVoteResponse = await app.inject({
    method: 'PUT',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(login.accessToken),
    payload: {
      optionId: createdPoll.options[1]?.id
    }
  });

  assert.equal(changeVoteResponse.statusCode, 409, changeVoteResponse.body);
  assert.equal(
    changeVoteResponse.json<{ error: string }>().error,
    'already_voted'
  );

  const authenticatedPollsResponse = await app.inject({
    method: 'GET',
    url: '/polls?limit=10',
    headers: bearer(login.accessToken)
  });

  assert.equal(authenticatedPollsResponse.statusCode, 200, authenticatedPollsResponse.body);
  const authenticatedPoll = authenticatedPollsResponse
    .json<ListPollsResponse>()
    .items.find((poll) => poll.id === createdPoll.id);
  assert.equal(authenticatedPoll?.viewerVoteOptionId, optionId);

  const unauthenticatedPolls = (await app.inject({
    method: 'GET',
    url: '/polls?limit=10'
  }))
    .json<ListPollsResponse>();
  assert.ok(
    unauthenticatedPolls.items.every(
      (poll) => poll.viewerVoteOptionId === null
    )
  );
  assert.equal(
    unauthenticatedPolls.items.find((poll) => poll.id === createdPoll.id)
      ?.viewerVoteOptionId,
    null
  );
});

test('authenticated user can create a poll with an image using multipart form data', async () => {
  const user = await registerTestUser();
  const boundary = `poll-image-${uniqueSuffix()}`;
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );

  const response = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: {
      ...bearer(user.accessToken),
      'content-type': `multipart/form-data; boundary=${boundary}`
    },
    payload: multipartPollBody(boundary, image)
  });

  assert.equal(response.statusCode, 201, response.body);
  const createdPoll = response.json<PollResponse>().poll;
  assert.equal(createdPoll.question, 'Poll with an image');
  assert.equal(createdPoll.imageUrl, `/media/polls/${createdPoll.id}`);
  assert.equal('imageObjectKey' in (createdPoll as Record<string, unknown>), false);

  const imageResponse = await app.inject({
    method: 'GET',
    url: createdPoll.imageUrl
  });

  assert.equal(imageResponse.statusCode, 200, imageResponse.body);
  assert.equal(imageResponse.headers['content-type'], 'image/webp');
});

test('rejects poll images larger than 5 MB with a client error', async () => {
  const user = await registerTestUser();
  const boundary = `poll-image-too-large-${uniqueSuffix()}`;
  const oversizedImage = Buffer.alloc(5 * 1024 * 1024 + 1, 0);

  const response = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: {
      ...bearer(user.accessToken),
      'content-type': `multipart/form-data; boundary=${boundary}`
    },
    payload: multipartPollBody(boundary, oversizedImage)
  });

  assert.equal(response.statusCode, 400, response.body);
  assert.equal(response.json<{ error: string }>().error, 'poll_image_too_large');
});

test('uses private caching for protected poll images', async () => {
  const author = await registerTestUser();
  const boundary = `poll-private-image-${uniqueSuffix()}`;
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );

  const createResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: {
      ...bearer(author.accessToken),
      'content-type': `multipart/form-data; boundary=${boundary}`
    },
    payload: multipartPollBody(boundary, image, 'private')
  });
  assert.equal(createResponse.statusCode, 201, createResponse.body);

  const pollId = createResponse.json<PollResponse>().poll.id;
  const imageResponse = await app.inject({
    method: 'GET',
    url: `/media/polls/${pollId}`,
    headers: bearer(author.accessToken)
  });

  assert.equal(imageResponse.statusCode, 200, imageResponse.body);
  assert.equal(imageResponse.headers['cache-control'], 'private, no-store');
  assert.equal(imageResponse.headers.vary, 'Authorization, Cookie');
});

test('poll creation and voting require authentication', async () => {
  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    payload: {
      question: 'Should this request be rejected?',
      options: ['Yes', 'No']
    }
  });

  assert.equal(createPollResponse.statusCode, 401, createPollResponse.body);

  const voteResponse = await app.inject({
    method: 'POST',
    url: '/polls/00000000-0000-0000-0000-000000000000/votes',
    payload: {
      optionId: '00000000-0000-0000-0000-000000000000'
    }
  });

  assert.equal(voteResponse.statusCode, 401, voteResponse.body);

  const invalidTokenVoteResponse = await app.inject({
    method: 'POST',
    url: '/polls/00000000-0000-0000-0000-000000000000/votes',
    headers: bearer('invalid-token'),
    payload: {
      optionId: '00000000-0000-0000-0000-000000000000'
    }
  });

  assert.equal(invalidTokenVoteResponse.statusCode, 401, invalidTokenVoteResponse.body);
  assert.equal(
    invalidTokenVoteResponse.json<{ error: string }>().error,
    'unauthorized'
  );

  const unauthenticatedSetVoteResponse = await app.inject({
    method: 'PUT',
    url: '/polls/00000000-0000-0000-0000-000000000000/votes',
    payload: {
      optionId: '00000000-0000-0000-0000-000000000000'
    }
  });

  assert.equal(unauthenticatedSetVoteResponse.statusCode, 401);

  const unauthenticatedCancelVoteResponse = await app.inject({
    method: 'DELETE',
    url: '/polls/00000000-0000-0000-0000-000000000000/votes'
  });

  assert.equal(unauthenticatedCancelVoteResponse.statusCode, 401);

  const unauthenticatedDeletePollResponse = await app.inject({
    method: 'DELETE',
    url: '/polls/00000000-0000-0000-0000-000000000000'
  });

  assert.equal(unauthenticatedDeletePollResponse.statusCode, 401);
});

test('poll author can delete a poll but other users cannot', async () => {
  const author = await registerTestUser();
  const otherUser = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'Can this poll be deleted?',
      options: ['Yes', 'No']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);
  const pollId = createPollResponse.json<PollResponse>().poll.id;

  const forbiddenDeleteResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${pollId}`,
    headers: bearer(otherUser.accessToken)
  });

  assert.equal(forbiddenDeleteResponse.statusCode, 404);

  const deleteResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${pollId}`,
    headers: bearer(author.accessToken)
  });

  assert.equal(deleteResponse.statusCode, 204, deleteResponse.body);

  const listResponse = await app.inject({
    method: 'GET',
    url: '/polls?limit=50'
  });

  assert.equal(listResponse.statusCode, 200);
  assert.equal(
    listResponse.json<ListPollsResponse>().items.some((poll) => poll.id === pollId),
    false
  );
});

test('deleting a poll removes its image from the media endpoint', async () => {
  const author = await registerTestUser();
  const boundary = `poll-delete-image-${uniqueSuffix()}`;
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const createResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: {
      ...bearer(author.accessToken),
      'content-type': `multipart/form-data; boundary=${boundary}`
    },
    payload: multipartPollBody(boundary, image)
  });
  assert.equal(createResponse.statusCode, 201, createResponse.body);
  const poll = createResponse.json<PollResponse>().poll;

  const deleteResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${poll.id}`,
    headers: bearer(author.accessToken)
  });
  assert.equal(deleteResponse.statusCode, 204, deleteResponse.body);

  const imageResponse = await app.inject({
    method: 'GET',
    url: `/media/polls/${poll.id}`
  });
  assert.equal(imageResponse.statusCode, 404, imageResponse.body);
});

test('authenticated user can vote once and cancel that vote', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Can a vote be set through the idempotent endpoint?',
      options: ['Yes', 'No'],
      allowVoteCancellation: true
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);
  const createdPoll = createPollResponse.json<PollResponse>().poll;
  const optionId = createdPoll.options[0]?.id;
  const secondOptionId = createdPoll.options[1]?.id;
  assert.ok(optionId);
  assert.ok(secondOptionId);

  const otherPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Which option must not be accepted by another poll?',
      options: ['Other yes', 'Other no']
    }
  });

  assert.equal(otherPollResponse.statusCode, 201, otherPollResponse.body);
  const otherOptionId = otherPollResponse.json<PollResponse>().poll.options[0]?.id;
  assert.ok(otherOptionId);

  const foreignOptionResponse = await app.inject({
    method: 'PUT',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(registered.accessToken),
    payload: { optionId: otherOptionId }
  });

  assert.equal(foreignOptionResponse.statusCode, 404, foreignOptionResponse.body);

  const invalidOptionResponse = await app.inject({
    method: 'PUT',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(registered.accessToken),
    payload: {
      optionId: '00000000-0000-0000-0000-000000000000'
    }
  });

  assert.equal(invalidOptionResponse.statusCode, 404, invalidOptionResponse.body);
  assert.equal(
    invalidOptionResponse.json<{ error: string }>().error,
    'not_found'
  );

  const response = await app.inject({
    method: 'PUT',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(registered.accessToken),
    payload: { optionId }
  });

  assert.equal(response.statusCode, 201, response.body);
  const vote = response.json<VoteResponse>();
  assert.equal(vote.poll.id, createdPoll.id);
  assert.equal(vote.poll.viewerVoteOptionId, optionId);
  assert.equal(vote.vote.optionId, optionId);

  const createdVoteState = await db.query<{
    poll_votes_count: string;
    selected_option_votes_count: number;
    other_option_votes_count: number;
    poll_votes_total: number;
  }>(
    `
      SELECT
        (SELECT count(*) FROM poll_votes WHERE poll_id = $1 AND voter_id = $2)
          AS poll_votes_count,
        (SELECT votes_count FROM poll_options WHERE id = $3)
          AS selected_option_votes_count,
        (SELECT votes_count FROM poll_options WHERE id = $4)
          AS other_option_votes_count,
        (SELECT votes_count FROM polls WHERE id = $1)
          AS poll_votes_total
    `,
    [createdPoll.id, registered.user.id, optionId, secondOptionId]
  );

  assert.equal(createdVoteState.rows[0]?.poll_votes_count, '1');
  assert.equal(createdVoteState.rows[0]?.selected_option_votes_count, 1);
  assert.equal(createdVoteState.rows[0]?.other_option_votes_count, 0);
  assert.equal(createdVoteState.rows[0]?.poll_votes_total, 1);

  const changeResponse = await app.inject({
    method: 'PUT',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(registered.accessToken),
    payload: { optionId: secondOptionId }
  });

  assert.equal(changeResponse.statusCode, 409, changeResponse.body);
  assert.equal(
    changeResponse.json<{ error: string }>().error,
    'already_voted'
  );

  const failedChangeResponse = await app.inject({
    method: 'PUT',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(registered.accessToken),
    payload: { optionId: '00000000-0000-0000-0000-000000000000' }
  });

  assert.equal(failedChangeResponse.statusCode, 404, failedChangeResponse.body);

  const unchangedVoteState = await db.query<{
    current_option_id: string;
    selected_option_votes_count: number;
    other_option_votes_count: number;
    poll_votes_total: number;
  }>(
    `
      SELECT
        (SELECT option_id FROM poll_votes WHERE poll_id = $1 AND voter_id = $2)
          AS current_option_id,
        (SELECT votes_count FROM poll_options WHERE id = $3)
          AS selected_option_votes_count,
        (SELECT votes_count FROM poll_options WHERE id = $4)
          AS other_option_votes_count,
        (SELECT votes_count FROM polls WHERE id = $1)
          AS poll_votes_total
    `,
    [createdPoll.id, registered.user.id, optionId, secondOptionId]
  );

  assert.equal(unchangedVoteState.rows[0]?.current_option_id, optionId);
  assert.equal(unchangedVoteState.rows[0]?.selected_option_votes_count, 1);
  assert.equal(unchangedVoteState.rows[0]?.other_option_votes_count, 0);
  assert.equal(unchangedVoteState.rows[0]?.poll_votes_total, 1);

  const cancelResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(cancelResponse.statusCode, 200, cancelResponse.body);
  const canceledVote = cancelResponse.json<VoteResponse>();
  assert.equal(canceledVote.poll.votesCount, 0);
  assert.equal(canceledVote.poll.viewerVoteOptionId, null);

  const canceledVoteState = await db.query<{
    poll_votes_count: string;
    selected_option_votes_count: number;
    poll_votes_total: number;
  }>(
    `
      SELECT
        (SELECT count(*) FROM poll_votes WHERE poll_id = $1 AND voter_id = $2)
          AS poll_votes_count,
        (SELECT votes_count FROM poll_options WHERE id = $3)
          AS selected_option_votes_count,
        (SELECT votes_count FROM polls WHERE id = $1)
          AS poll_votes_total
    `,
    [createdPoll.id, registered.user.id, optionId]
  );

  assert.equal(canceledVoteState.rows[0]?.poll_votes_count, '0');
  assert.equal(canceledVoteState.rows[0]?.selected_option_votes_count, 0);
  assert.equal(canceledVoteState.rows[0]?.poll_votes_total, 0);

  const repeatedCancelResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${createdPoll.id}/votes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(repeatedCancelResponse.statusCode, 200, repeatedCancelResponse.body);
  const repeatedCanceledVote = repeatedCancelResponse.json<VoteResponse>();
  assert.equal(repeatedCanceledVote.poll.id, createdPoll.id);
  assert.equal(repeatedCanceledVote.poll.votesCount, 0);
  assert.equal(repeatedCanceledVote.poll.viewerVoteOptionId, null);

  const repeatedCancelState = await db.query<{
    selected_option_votes_count: number;
    poll_votes_total: number;
  }>(
    `
      SELECT
        (SELECT votes_count FROM poll_options WHERE id = $1)
          AS selected_option_votes_count,
        (SELECT votes_count FROM polls WHERE id = $2)
          AS poll_votes_total
    `,
    [optionId, createdPoll.id]
  );

  assert.equal(repeatedCancelState.rows[0]?.selected_option_votes_count, 0);
  assert.equal(repeatedCancelState.rows[0]?.poll_votes_total, 0);
  assert.ok((repeatedCancelState.rows[0]?.selected_option_votes_count ?? 0) >= 0);
  assert.ok((repeatedCancelState.rows[0]?.poll_votes_total ?? 0) >= 0);
});

test('concurrent votes keep poll and option counters consistent', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Can concurrent vote changes stay consistent?',
      options: ['First', 'Second']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);
  const createdPoll = createPollResponse.json<PollResponse>().poll;
  const firstOptionId = createdPoll.options[0]?.id;
  const secondOptionId = createdPoll.options[1]?.id;
  assert.ok(firstOptionId);
  assert.ok(secondOptionId);

  const responses = await Promise.all([
    app.inject({
      method: 'POST',
      url: `/polls/${createdPoll.id}/votes`,
      headers: bearer(registered.accessToken),
      payload: { optionId: firstOptionId }
    }),
    app.inject({
      method: 'POST',
      url: `/polls/${createdPoll.id}/votes`,
      headers: bearer(registered.accessToken),
      payload: { optionId: secondOptionId }
    })
  ]);

  assert.equal(
    responses.filter((response) => response.statusCode === 201).length,
    1
  );
  assert.equal(
    responses.filter((response) => response.statusCode === 409).length,
    1
  );

  const state = await db.query<{
    vote_rows: string;
    first_option_votes: number;
    second_option_votes: number;
    poll_votes_total: number;
  }>(
    `
      SELECT
        (SELECT count(*) FROM poll_votes WHERE poll_id = $1 AND voter_id = $2)
          AS vote_rows,
        (SELECT votes_count FROM poll_options WHERE id = $3)
          AS first_option_votes,
        (SELECT votes_count FROM poll_options WHERE id = $4)
          AS second_option_votes,
        (SELECT votes_count FROM polls WHERE id = $1)
          AS poll_votes_total
    `,
    [createdPoll.id, registered.user.id, firstOptionId, secondOptionId]
  );

  const row = state.rows[0];
  assert.equal(row?.vote_rows, '1');
  const versionedPoll = await app.inject({ method: 'GET', url: `/polls/${createdPoll.id}`, headers: bearer(registered.accessToken) });
  assert.deepEqual(versionedPoll.json<PollResponse>().poll.stateRevisions, { votes: '1', likes: '0', comments: '0' });
  assert.equal((row?.first_option_votes ?? 0) + (row?.second_option_votes ?? 0), 1);
  assert.equal(row?.poll_votes_total, 1);
});

test('vote revision overflow rolls back the vote row and all counters', async () => {
  const registered = await registerTestUser();
  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'A failed revision update must roll back every vote write.',
      options: ['Yes', 'No']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);
  const poll = createPollResponse.json<PollResponse>().poll;
  const optionId = poll.options[0]?.id;
  assert.ok(optionId);

  await db.query(
    'UPDATE polls SET votes_revision = 9223372036854775807 WHERE id = $1',
    [poll.id]
  );

  const voteResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/votes`,
    headers: bearer(registered.accessToken),
    payload: { optionId }
  });

  assert.equal(voteResponse.statusCode, 500, voteResponse.body);

  const state = await db.query<{
    vote_rows: string;
    option_votes_count: number;
    poll_votes_count: number;
    votes_revision: string;
  }>(
    `
      SELECT
        (SELECT count(*)::text FROM poll_votes WHERE poll_id = $1 AND voter_id = $2)
          AS vote_rows,
        (SELECT votes_count FROM poll_options WHERE id = $3)
          AS option_votes_count,
        p.votes_count AS poll_votes_count,
        p.votes_revision::text AS votes_revision
      FROM polls p
      WHERE p.id = $1
    `,
    [poll.id, registered.user.id, optionId]
  );

  assert.deepEqual(state.rows[0], {
    vote_rows: '0',
    option_votes_count: 0,
    poll_votes_count: 0,
    votes_revision: '9223372036854775807'
  });
});

test('vote mutations are rejected after a poll closes', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Should closed vote mutations be rejected?',
      options: ['Yes', 'No']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);
  const createdPoll = createPollResponse.json<PollResponse>().poll;
  const optionId = createdPoll.options[0]?.id;
  assert.ok(optionId);

  await db.query('UPDATE polls SET ends_at = now() WHERE id = $1', [createdPoll.id]);

  const requests = await Promise.all([
    app.inject({
      method: 'POST',
      url: `/polls/${createdPoll.id}/votes`,
      headers: bearer(registered.accessToken),
      payload: { optionId }
    }),
    app.inject({
      method: 'PUT',
      url: `/polls/${createdPoll.id}/votes`,
      headers: bearer(registered.accessToken),
      payload: { optionId }
    }),
    app.inject({
      method: 'DELETE',
      url: `/polls/${createdPoll.id}/votes`,
      headers: bearer(registered.accessToken)
    })
  ]);

  for (const response of requests) {
    assert.equal(response.statusCode, 422, response.body);
    assert.equal(response.json<{ error: string }>().error, 'poll_closed');
  }

  const state = await db.query<{
    vote_rows: string;
    option_votes_count: number;
    poll_votes_total: number;
  }>(
    `
      SELECT
        (SELECT count(*) FROM poll_votes WHERE poll_id = $1 AND voter_id = $2)
          AS vote_rows,
        (SELECT votes_count FROM poll_options WHERE id = $3)
          AS option_votes_count,
        (SELECT votes_count FROM polls WHERE id = $1)
          AS poll_votes_total
    `,
    [createdPoll.id, registered.user.id, optionId]
  );

  assert.equal(state.rows[0]?.vote_rows, '0');
  assert.equal(state.rows[0]?.option_votes_count, 0);
  assert.equal(state.rows[0]?.poll_votes_total, 0);
});

test('poll creation validates request body', async () => {
  const registered = await registerTestUser();

  const response = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: '',
      options: ['Same option', 'Same option']
    }
  });

  assert.equal(response.statusCode, 400, response.body);
});

test('request validation rejects unknown fields', async () => {
  const registerResponse = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `strict_${uniqueSuffix()}@yaskapp.test`,
      username: `strict_${uniqueSuffix()}`,
      password: 'password123',
      unexpected: 'field'
    }
  });

  assert.equal(registerResponse.statusCode, 400, registerResponse.body);

  const pollsResponse = await app.inject({
    method: 'GET',
    url: '/polls?limit=5&unexpected=field'
  });

  assert.equal(pollsResponse.statusCode, 400, pollsResponse.body);
});

test('profile can be updated by the current user', async () => {
  const registered = await registerTestUser();

  const updateResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: {
      displayName: 'Updated Tester',
      bio: 'I test profile updates.',
      countryCode: 'pl'
    }
  });

  assert.equal(updateResponse.statusCode, 200, updateResponse.body);

  const updatedProfile = updateResponse.json<ProfileResponse>();
  assert.equal(updatedProfile.user.id, registered.user.id);
  assert.equal(updatedProfile.user.profile.displayName, 'Updated Tester');
  assert.equal(updatedProfile.user.profile.bio, 'I test profile updates.');
  assert.equal(updatedProfile.user.profile.countryCode, 'PL');

  const clearCountryResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: {
      countryCode: null
    }
  });

  assert.equal(clearCountryResponse.statusCode, 400, clearCountryResponse.body);

  const clearBioResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: {
      bio: null
    }
  });

  assert.equal(clearBioResponse.statusCode, 200, clearBioResponse.body);

  const clearedProfile = clearBioResponse.json<ProfileResponse>();
  assert.equal(clearedProfile.user.profile.displayName, 'Updated Tester');
  assert.equal(clearedProfile.user.profile.bio, null);
});

test('avatar upload requires authentication and a multipart file', async () => {
  const unauthorizedResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar'
  });

  assert.equal(unauthorizedResponse.statusCode, 401, unauthorizedResponse.body);

  const invalidTokenResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: bearer('invalid-token')
  });

  assert.equal(invalidTokenResponse.statusCode, 401, invalidTokenResponse.body);

  const registered = await registerTestUser();
  const missingFileResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: {
      ...bearer(registered.accessToken),
      'content-type': 'multipart/form-data; boundary=avatar-test'
    },
    payload: '--avatar-test--\r\n'
  });

  assert.equal(missingFileResponse.statusCode, 400, missingFileResponse.body);

  const wrongFieldBoundary = 'wrong-avatar-field';
  const wrongFieldResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: {
      ...bearer(registered.accessToken),
      'content-type': `multipart/form-data; boundary=${wrongFieldBoundary}`
    },
    payload: multipartFileBody(wrongFieldBoundary, 'file', 'not-an-avatar')
  });

  assert.equal(wrongFieldResponse.statusCode, 400, wrongFieldResponse.body);

  const tooLargeBoundary = 'too-large-avatar';
  const tooLargeResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: {
      ...bearer(registered.accessToken),
      'content-type': `multipart/form-data; boundary=${tooLargeBoundary}`
    },
    payload: multipartFileBody(
      tooLargeBoundary,
      'avatar',
      'x'.repeat(5 * 1024 * 1024 + 1)
    )
  });

  assert.equal(tooLargeResponse.statusCode, 400, tooLargeResponse.body);
  assert.equal(tooLargeResponse.json<{ error: string }>().error, 'avatar_too_large');

  const unsupportedTypeBoundary = 'unsupported-avatar-type';
  const unsupportedTypeResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: {
      ...bearer(registered.accessToken),
      'content-type': `multipart/form-data; boundary=${unsupportedTypeBoundary}`
    },
    payload: multipartFileBody(
      unsupportedTypeBoundary,
      'avatar',
      'not-an-image'
    ).toString().replace('Content-Type: image/png', 'Content-Type: text/plain')
  });

  assert.equal(unsupportedTypeResponse.statusCode, 400, unsupportedTypeResponse.body);
  assert.equal(
    unsupportedTypeResponse.json<{ error: string }>().error,
    'avatar_unsupported_type'
  );

  const invalidSignatureBoundary = 'invalid-avatar-signature';
  const invalidSignatureResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: {
      ...bearer(registered.accessToken),
      'content-type': `multipart/form-data; boundary=${invalidSignatureBoundary}`
    },
    payload: multipartFileBody(
      invalidSignatureBoundary,
      'avatar',
      'not-a-png-file'
    )
  });

  assert.equal(invalidSignatureResponse.statusCode, 400, invalidSignatureResponse.body);
  assert.equal(
    invalidSignatureResponse.json<{ error: string }>().error,
    'avatar_unsupported_type'
  );

  const invalidImageBoundary = 'invalid-avatar-image';
  const invalidImageResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: {
      ...bearer(registered.accessToken),
      'content-type': `multipart/form-data; boundary=${invalidImageBoundary}`
    },
    payload: multipartFileBody(
      invalidImageBoundary,
      'avatar',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    )
  });

  assert.equal(invalidImageResponse.statusCode, 400, invalidImageResponse.body);
  assert.equal(
    invalidImageResponse.json<{ error: string }>().error,
    'avatar_invalid'
  );

  const animatedBoundary = 'animated-avatar';
  const animatedResponse = await app.inject({
    method: 'POST',
    url: '/profiles/me/avatar',
    headers: {
      ...bearer(registered.accessToken),
      'content-type': `multipart/form-data; boundary=${animatedBoundary}`
    },
    payload: multipartFileBody(animatedBoundary, 'avatar', animatedWebpBody())
  });

  assert.equal(animatedResponse.statusCode, 400, animatedResponse.body);
  assert.equal(
    animatedResponse.json<{ error: string }>().error,
    'avatar_unsupported_type'
  );
});

test('avatar deletion requires authentication and is idempotent', async () => {
  const unauthorizedResponse = await app.inject({
    method: 'DELETE',
    url: '/profiles/me/avatar'
  });

  assert.equal(unauthorizedResponse.statusCode, 401, unauthorizedResponse.body);

  const invalidTokenResponse = await app.inject({
    method: 'DELETE',
    url: '/profiles/me/avatar',
    headers: bearer('invalid-token')
  });

  assert.equal(invalidTokenResponse.statusCode, 401, invalidTokenResponse.body);

  const registered = await registerTestUser();
  const firstDeleteResponse = await app.inject({
    method: 'DELETE',
    url: '/profiles/me/avatar',
    headers: bearer(registered.accessToken)
  });

  assert.equal(firstDeleteResponse.statusCode, 200, firstDeleteResponse.body);
  assert.doesNotMatch(
    firstDeleteResponse.body,
    /passwordHash|password_hash|JWT_SECRET|S3_ACCESS_KEY_ID|S3_SECRET_ACCESS_KEY|secretAccessKey/
  );
  assert.equal(
    firstDeleteResponse.json<AuthResponse>().user.profile.avatarObjectKey,
    null
  );

  const secondDeleteResponse = await app.inject({
    method: 'DELETE',
    url: '/profiles/me/avatar',
    headers: bearer(registered.accessToken)
  });

  assert.equal(secondDeleteResponse.statusCode, 200, secondDeleteResponse.body);
  assert.equal(
    secondDeleteResponse.json<AuthResponse>().user.profile.avatarObjectKey,
    null
  );
});

test('profile update requires authentication and validates body', async () => {
  const unauthorizedResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    payload: {
      displayName: 'No Token'
    }
  });

  assert.equal(unauthorizedResponse.statusCode, 401, unauthorizedResponse.body);

  const registered = await registerTestUser();
  const invalidResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: {
      displayName: '',
      bio: 'x'.repeat(501)
    }
  });

  assert.equal(invalidResponse.statusCode, 400, invalidResponse.body);

  const unsupportedCountryResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: {
      countryCode: 'ZZ'
    }
  });

  assert.equal(
    unsupportedCountryResponse.statusCode,
    400,
    unsupportedCountryResponse.body
  );
});

test('profile update requires at least one known field', async () => {
  const registered = await registerTestUser();

  const emptyResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: {}
  });

  assert.equal(emptyResponse.statusCode, 400, emptyResponse.body);

  const unknownResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: { headline: 'Unknown field' }
  });

  assert.equal(unknownResponse.statusCode, 400, unknownResponse.body);
});

test('public profile returns safe data and viewer relationship state', async () => {
  const viewer = await registerTestUser();
  const target = await registerTestUser();

  const emptyAvatarProfileResponse = await app.inject({
    method: 'GET',
    url: `/users/${target.user.id}`
  });
  const emptyAvatarProfile = emptyAvatarProfileResponse.json<{
    user: { profile: { avatarObjectKey: string | null; avatarUrl: string | null } };
  }>().user;
  assert.equal(emptyAvatarProfile.profile.avatarObjectKey, null);
  assert.equal(emptyAvatarProfile.profile.avatarUrl, null);

  const missingAvatarResponse = await app.inject({
    method: 'GET',
    url: `/media/avatars/${target.user.id}`
  });
  assert.equal(missingAvatarResponse.statusCode, 404, missingAvatarResponse.body);

  await db.query(
    'UPDATE profiles SET avatar_object_key = $2 WHERE user_id = $1',
    [target.user.id, 'avatars/target/opaque-key.webp']
  );

  const createdPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(target.accessToken),
    payload: {
      question: 'A poll visible on a public profile?',
      options: ['Yes', 'Not yet']
    }
  });
  assert.equal(createdPollResponse.statusCode, 201, createdPollResponse.body);
  const createdPoll = createdPollResponse.json<PollResponse>().poll;

  const anonymousResponse = await app.inject({
    method: 'GET',
    url: `/users/${target.user.id}`
  });

  assert.equal(anonymousResponse.statusCode, 200, anonymousResponse.body);
  const anonymousProfile = anonymousResponse.json<{
    user: {
      id: string;
      username: string;
      viewerIsFollowing: boolean;
      profile: {
        followersCount: number;
        countryCode: string | null;
        avatarObjectKey: string | null;
        avatarUrl: string | null;
      };
      email?: string;
    };
  }>().user;
  assert.equal(anonymousProfile.id, target.user.id);
  assert.equal(anonymousProfile.username, target.user.username);
  assert.equal(anonymousProfile.viewerIsFollowing, false);
  assert.equal(anonymousProfile.profile.followersCount, 0);
  assert.equal(anonymousProfile.profile.countryCode, 'BY');
  assert.equal(anonymousProfile.profile.avatarObjectKey, 'avatars/target/opaque-key.webp');
  assert.equal(
    anonymousProfile.profile.avatarUrl,
    `/media/avatars/${target.user.id}?v=opaque-key`
  );
  assert.equal(anonymousProfile.email, undefined);

  const publicPollsResponse = await app.inject({
    method: 'GET',
    url: `/users/${target.user.id}/polls`
  });
  assert.equal(publicPollsResponse.statusCode, 200, publicPollsResponse.body);
  const publicPolls = publicPollsResponse.json<{ items: PollResponse['poll'][] }>();
  assert.ok(publicPolls.items.some((poll) => poll.id === createdPoll.id));

  const followResponse = await app.inject({
    method: 'POST',
    url: `/users/${target.user.id}/follow`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(followResponse.statusCode, 201, followResponse.body);

  const authenticatedResponse = await app.inject({
    method: 'GET',
    url: `/users/${target.user.id}`,
    headers: bearer(viewer.accessToken)
  });

  assert.equal(authenticatedResponse.statusCode, 200, authenticatedResponse.body);
  const authenticatedProfile = authenticatedResponse.json<{
    user: { viewerIsFollowing: boolean; profile: { followersCount: number } };
  }>().user;
  assert.equal(authenticatedProfile.viewerIsFollowing, true);
  assert.equal(authenticatedProfile.profile.followersCount, 1);

  const missingResponse = await app.inject({
    method: 'GET',
    url: '/users/00000000-0000-0000-0000-000000000000'
  });
  assert.equal(missingResponse.statusCode, 404, missingResponse.body);

  const invalidParamsResponse = await app.inject({
    method: 'GET',
    url: '/users/not-a-uuid'
  });
  assert.equal(invalidParamsResponse.statusCode, 400, invalidParamsResponse.body);
});

test('legacy users without a country remain compatible', async () => {
  const registered = await registerTestUser();

  await db.query(
    'UPDATE profiles SET country_code = NULL WHERE user_id = $1',
    [registered.user.id]
  );

  const legacyUpdateResponse = await app.inject({
    method: 'PATCH',
    url: '/profiles/me',
    headers: bearer(registered.accessToken),
    payload: {
      countryCode: null
    }
  });

  assert.equal(legacyUpdateResponse.statusCode, 200, legacyUpdateResponse.body);

  const meResponse = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: bearer(registered.accessToken)
  });

  assert.equal(meResponse.statusCode, 200, meResponse.body);
  assert.equal(
    meResponse.json<AuthResponse>().user.profile.countryCode,
    null
  );
});

test('following and followers lists return stable public profiles', async () => {
  const viewer = await registerTestUser();
  const followedUser = await registerTestUser();
  const secondFollower = await registerTestUser();

  const followViewerResponse = await app.inject({
    method: 'POST',
    url: `/users/${followedUser.user.id}/follow`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(followViewerResponse.statusCode, 201, followViewerResponse.body);

  const followSecondResponse = await app.inject({
    method: 'POST',
    url: `/users/${followedUser.user.id}/follow`,
    headers: bearer(secondFollower.accessToken)
  });
  assert.equal(followSecondResponse.statusCode, 201, followSecondResponse.body);

  const followingResponse = await app.inject({
    method: 'GET',
    url: '/profiles/me/following?limit=10',
    headers: bearer(viewer.accessToken)
  });

  assert.equal(followingResponse.statusCode, 200, followingResponse.body);
  const following = followingResponse.json<{
    items: Array<{ id: string; username: string; viewerIsFollowing: boolean; email?: string }>;
  }>();
  assert.equal(following.items.length, 1);
  assert.equal(following.items[0]?.id, followedUser.user.id);
  assert.equal(following.items[0]?.username, followedUser.user.username);
  assert.equal(following.items[0]?.viewerIsFollowing, true);
  assert.equal(following.items[0]?.email, undefined);

  const followersResponse = await app.inject({
    method: 'GET',
    url: `/users/${followedUser.user.id}/followers?limit=10`,
    headers: bearer(viewer.accessToken)
  });

  assert.equal(followersResponse.statusCode, 200, followersResponse.body);
  const followers = followersResponse.json<{
    items: Array<{ id: string; viewerIsFollowing: boolean }>;
  }>();
  assert.equal(followers.items.length, 2);
  assert.ok(followers.items.some((item) => item.id === viewer.user.id));
  assert.ok(followers.items.some((item) => item.id === secondFollower.user.id));
  assert.equal(
    followers.items.find((item) => item.id === viewer.user.id)?.viewerIsFollowing,
    false
  );

  const unauthenticatedFollowersResponse = await app.inject({
    method: 'GET',
    url: `/users/${followedUser.user.id}/followers?limit=1`
  });
  assert.equal(unauthenticatedFollowersResponse.statusCode, 200);
  assert.equal(unauthenticatedFollowersResponse.json<{ items: unknown[] }>().items.length, 1);

  const invalidLimitResponse = await app.inject({
    method: 'GET',
    url: '/profiles/me/following?limit=0',
    headers: bearer(viewer.accessToken)
  });
  assert.equal(invalidLimitResponse.statusCode, 400, invalidLimitResponse.body);

  const missingFollowersResponse = await app.inject({
    method: 'GET',
    url: '/users/00000000-0000-0000-0000-000000000000/followers'
  });
  assert.equal(missingFollowersResponse.statusCode, 404, missingFollowersResponse.body);
});

test('subscription feed returns only public polls from followed users', async () => {
  const viewer = await registerTestUser();
  const followedAuthor = await registerTestUser();
  const unfollowedAuthor = await registerTestUser();

  const followResponse = await app.inject({
    method: 'POST',
    url: `/users/${followedAuthor.user.id}/follow`,
    headers: bearer(viewer.accessToken)
  });

  assert.equal(followResponse.statusCode, 201, followResponse.body);

  async function createPoll(author: AuthResponse, question: string, visibility?: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/polls',
      headers: bearer(author.accessToken),
      payload: {
        question,
        options: ['Yes', 'No'],
        ...(visibility ? { visibility } : {})
      }
    });

    assert.equal(response.statusCode, 201, response.body);
    return response.json<PollResponse>().poll;
  }

  const followedPublicPoll = await createPoll(followedAuthor, 'Followed public poll');
  const followedPrivatePoll = await createPoll(
    followedAuthor,
    'Followed private poll',
    'private'
  );
  const unfollowedPublicPoll = await createPoll(
    unfollowedAuthor,
    'Unfollowed public poll'
  );

  const unauthenticatedResponse = await app.inject({
    method: 'GET',
    url: '/polls/subscriptions'
  });
  assert.equal(unauthenticatedResponse.statusCode, 401, unauthenticatedResponse.body);

  const emptyFeedResponse = await app.inject({
    method: 'GET',
    url: '/polls/subscriptions?limit=10',
    headers: bearer(unfollowedAuthor.accessToken)
  });
  assert.equal(emptyFeedResponse.statusCode, 200, emptyFeedResponse.body);
  assert.deepEqual(emptyFeedResponse.json<ListPollsResponse>().items, []);

  const subscriptionResponse = await app.inject({
    method: 'GET',
    url: '/polls/subscriptions?limit=10',
    headers: bearer(viewer.accessToken)
  });
  assert.equal(subscriptionResponse.statusCode, 200, subscriptionResponse.body);

  const subscriptionPolls = subscriptionResponse.json<ListPollsResponse>().items;
  assert.deepEqual(
    subscriptionPolls.map((poll) => poll.id),
    [followedPublicPoll.id]
  );
  assert.equal(subscriptionPolls[0]?.viewerHasLiked, false);
  assert.equal(subscriptionPolls.some((poll) => poll.id === followedPrivatePoll.id), false);
  assert.equal(subscriptionPolls.some((poll) => poll.id === unfollowedPublicPoll.id), false);

  const unfollowResponse = await app.inject({
    method: 'DELETE',
    url: `/users/${followedAuthor.user.id}/follow`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(unfollowResponse.statusCode, 200, unfollowResponse.body);

  const refreshedResponse = await app.inject({
    method: 'GET',
    url: '/polls/subscriptions?limit=10',
    headers: bearer(viewer.accessToken)
  });
  assert.equal(refreshedResponse.statusCode, 200, refreshedResponse.body);
  assert.deepEqual(refreshedResponse.json<ListPollsResponse>().items, []);

  const invalidLimitResponse = await app.inject({
    method: 'GET',
    url: '/polls/subscriptions?limit=51',
    headers: bearer(viewer.accessToken)
  });
  assert.equal(invalidLimitResponse.statusCode, 400, invalidLimitResponse.body);
});

test('pagination indexes cover the chronological tuple orders and availability predicates', async () => {
  const indexNames = [
    'polls_public_created_at_id_idx',
    'comments_poll_root_created_at_id_idx',
    'comments_parent_reply_created_at_id_idx'
  ];
  const result = await db.query<{ indexname: string; indexdef: string }>(
    `SELECT indexname, indexdef
     FROM pg_indexes
     WHERE schemaname = current_schema() AND indexname = ANY($1::text[])`,
    [indexNames]
  );
  const indexes = new Map(result.rows.map(({ indexname, indexdef }) => [indexname, indexdef]));

  assert.deepEqual([...indexes.keys()].sort(), [...indexNames].sort());
  assert.match(indexes.get('polls_public_created_at_id_idx') ?? '', /\(created_at DESC, id DESC\)/i);
  assert.match(indexes.get('polls_public_created_at_id_idx') ?? '', /WHERE .*visibility.*public.*deleted_at IS NULL/i);
  assert.match(indexes.get('comments_poll_root_created_at_id_idx') ?? '', /\(poll_id, created_at DESC, id DESC\)/i);
  assert.match(indexes.get('comments_poll_root_created_at_id_idx') ?? '', /WHERE .*parent_comment_id IS NULL.*deleted_at IS NULL/i);
  assert.match(indexes.get('comments_parent_reply_created_at_id_idx') ?? '', /\(parent_comment_id, created_at, id\)/i);
  assert.match(indexes.get('comments_parent_reply_created_at_id_idx') ?? '', /WHERE .*parent_comment_id IS NOT NULL.*deleted_at IS NULL/i);
});

test('newest feed traverses 125 polls without gaps across tied timestamps and a deleted boundary', async () => {
  const seed = `t05-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const seeded = await seedPollPaginationFixtures(db, seed);
  const expanded = expandPollPaginationFixtures(readPollPaginationFixtures(), seed);
  const fixturePollIds = new Set(seeded.ids.polls);
  let expectedPollIds = expanded.expectedIds.polls.filter((id) => fixturePollIds.has(id));
  assert.equal(expectedPollIds.length, 125);

  try {
    // Keep this fixture ahead of unrelated rows in a shared test database.
    await db.query(
      "UPDATE polls SET created_at = created_at + interval '10 years' WHERE id = ANY($1::uuid[])",
      [seeded.ids.polls]
    );

    // Put a tied timestamp group across the first page boundary, and another
    // fractional tied group across the second page boundary.
    for (const [start, fractionalMicroseconds] of [[18, 0], [38, 100]] as const) {
      const tiedIds = expectedPollIds.slice(start, start + 3);
      await db.query(
        `UPDATE polls
         SET created_at = (
           SELECT created_at + ($3::integer * interval '1 microsecond')
           FROM polls
           WHERE id = $1
         )
         WHERE id = ANY($2::uuid[])`,
        [tiedIds[0], tiedIds, fractionalMicroseconds]
      );
      const tiedIdsInDescendingIdOrder = [...tiedIds].sort((left, right) =>
        left === right ? 0 : left > right ? -1 : 1
      );
      expectedPollIds = [
        ...expectedPollIds.slice(0, start),
        ...tiedIdsInDescendingIdOrder,
        ...expectedPollIds.slice(start + tiedIds.length)
      ];
    }

    await db.query(
      'DELETE FROM polls WHERE id = ANY($1::uuid[])',
      [[...seeded.ids.targetPolls, ...seeded.ids.contextPolls]]
    );

    const guestFirstResponse = await app.inject({ method: 'GET', url: '/polls' });
    assert.equal(guestFirstResponse.statusCode, 200, guestFirstResponse.body);
    const guestFirstPage = guestFirstResponse.json<ListPollsResponse>();
    assert.equal(guestFirstPage.items.length, 20, 'cursorless newest keeps the legacy default limit');
    assert.deepEqual(guestFirstPage.items.map((poll) => poll.id), expectedPollIds.slice(0, 20));
    assert.equal(typeof guestFirstPage.nextCursor, 'string');
    assert.ok(guestFirstPage.nextCursor);
    assert.equal(guestFirstPage.items[0]?.viewerHasLiked, false);

    const viewer = await registerTestUser();
    const likeResponse = await app.inject({
      method: 'POST',
      url: `/polls/${expectedPollIds[0]}/likes`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(likeResponse.statusCode, 201, likeResponse.body);

    const viewerFirstResponse = await app.inject({
      method: 'GET',
      url: '/polls?limit=20',
      headers: bearer(viewer.accessToken)
    });
    assert.equal(viewerFirstResponse.statusCode, 200, viewerFirstResponse.body);
    const viewerFirstPage = viewerFirstResponse.json<ListPollsResponse>();
    assert.equal(viewerFirstPage.items[0]?.id, expectedPollIds[0]);
    assert.equal(viewerFirstPage.items[0]?.viewerHasLiked, true);

    const guestRefreshResponse = await app.inject({ method: 'GET', url: '/polls?limit=1' });
    assert.equal(guestRefreshResponse.statusCode, 200, guestRefreshResponse.body);
    assert.equal(guestRefreshResponse.json<ListPollsResponse>().items[0]?.viewerHasLiked, false);

    const foreignCursorResponse = await app.inject({
      method: 'GET',
      url: `/polls?cursor=${encodeURIComponent(guestFirstPage.nextCursor)}`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(foreignCursorResponse.statusCode, 400, foreignCursorResponse.body);
    assert.equal(foreignCursorResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const newPollResponse = await app.inject({
      method: 'POST',
      url: '/polls',
      headers: bearer(viewer.accessToken),
      payload: { question: 'Created after the first feed page', options: ['Yes', 'No'] }
    });
    assert.equal(newPollResponse.statusCode, 201, newPollResponse.body);
    const newPollId = newPollResponse.json<PollResponse>().poll.id;
    await db.query("UPDATE polls SET created_at = '2040-01-01T00:00:00Z' WHERE id = $1", [newPollId]);

    const deletedBoundaryId = expectedPollIds[19]!;
    await db.query('DELETE FROM polls WHERE id = $1', [deletedBoundaryId]);

    let fixtureIdsSeen = guestFirstPage.items
      .map((poll) => poll.id)
      .filter((id) => fixturePollIds.has(id));
    let cursor: string | undefined = guestFirstPage.nextCursor;
    let pageStart = 20;
    let pageRequests = 0;
    let terminalPage: ListPollsResponse | undefined;

    while (cursor) {
      assert.ok(pageRequests < 100, 'feed traversal reaches a terminal page within the safety bound');
      pageRequests += 1;
      assert.ok(cursor, 'every non-final fixture page must provide a continuation cursor');
      const pageResponse: Awaited<ReturnType<typeof app.inject>> = await app.inject({
        method: 'GET',
        url: `/polls?limit=20&cursor=${encodeURIComponent(cursor)}`
      });
      assert.equal(pageResponse.statusCode, 200, pageResponse.body);
      const page = pageResponse.json() as ListPollsResponse;
      assert.ok(!page.items.some((poll) => poll.id === newPollId), 'new rows above the captured watermark stay out of this traversal');

      const fixtureIdsOnPage = page.items
        .map((poll) => poll.id)
        .filter((id) => fixturePollIds.has(id));
      const expectedPageIds = expectedPollIds.slice(pageStart, pageStart + 20);
      assert.deepEqual(fixtureIdsOnPage, expectedPageIds, `fixture window beginning at ${pageStart}`);
      fixtureIdsSeen.push(...fixtureIdsOnPage);
      pageStart += 20;
      terminalPage = page;
      cursor = page.nextCursor ?? undefined;
    }

    assert.deepEqual(fixtureIdsSeen, expectedPollIds);
    assert.equal(new Set(fixtureIdsSeen).size, 125);
    assert.equal(terminalPage?.nextCursor, null, 'the complete feed walk observes the terminal page');

    const popularResponse = await app.inject({ method: 'GET', url: '/polls?sort=popular' });
    assert.equal(popularResponse.statusCode, 200, popularResponse.body);
    const popularPage = popularResponse.json<ListPollsResponse>();
    assert.equal(popularPage.items.length, 20);
    assert.ok(popularPage.nextCursor, 'popular first page exposes a continuation for the saved snapshot');
  } finally {
    await cleanupPollPaginationFixtures(db, seeded);
  }
});

test('popular continuation keeps the original rank after scores change and refresh captures the new rank', async () => {
  const viewer = await registerTestUser();
  const polls: PollResponse['poll'][] = [];

  try {
    polls.push(await createPopularFixturePoll(viewer, 'T23 popular rank one', 4_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 popular rank two', 3_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 popular rank three', 2_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 popular rank four', 1_000_000));

    const firstResponse = await app.inject({
      method: 'GET',
      url: '/polls?sort=popular&limit=2',
      headers: bearer(viewer.accessToken)
    });
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    const firstPage = firstResponse.json<ListPollsResponse>();
    assert.deepEqual(firstPage.items.map(({ id }) => id), polls.slice(0, 2).map(({ id }) => id));
    assert.ok(firstPage.nextCursor);

    await db.query('UPDATE polls SET votes_count = $2 WHERE id = $1', [polls[2]!.id, 9_000_000]);
    await db.query('UPDATE polls SET votes_count = $2 WHERE id = $1', [polls[0]!.id, 8_000_000]);

    const continuationResponse = await app.inject({
      method: 'GET',
      url: `/polls?sort=popular&limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(continuationResponse.statusCode, 200, continuationResponse.body);
    const continuationPage = continuationResponse.json<ListPollsResponse>();
    assert.deepEqual(continuationPage.items.map(({ id }) => id), polls.slice(2).map(({ id }) => id));
    assert.equal(continuationPage.items[0]?.votesCount, 9_000_000, 'continuation hydrates current poll counters');

    const fixturePollIds = new Set(polls.map(({ id }) => id));
    const fixturePollIdsSeen = [
      ...firstPage.items.map(({ id }) => id).filter((id) => fixturePollIds.has(id)),
      ...continuationPage.items.map(({ id }) => id).filter((id) => fixturePollIds.has(id))
    ];
    let cursor = continuationPage.nextCursor ?? undefined;
    let pageRequests = 0;
    while (cursor) {
      assert.ok(pageRequests < 100, 'the stable popular walk reaches the snapshot end');
      pageRequests += 1;
      const pageResponse = await app.inject({
        method: 'GET',
        url: `/polls?sort=popular&limit=2&cursor=${encodeURIComponent(cursor)}`,
        headers: bearer(viewer.accessToken)
      });
      assert.equal(pageResponse.statusCode, 200, pageResponse.body);
      const page = pageResponse.json<ListPollsResponse>();
      fixturePollIdsSeen.push(...page.items.map(({ id }) => id).filter((id) => fixturePollIds.has(id)));
      cursor = page.nextCursor ?? undefined;
    }
    assert.deepEqual(fixturePollIdsSeen, polls.map(({ id }) => id));
    assert.equal(new Set(fixturePollIdsSeen).size, polls.length, 'each fixture poll appears once in the saved snapshot');

    const refreshResponse = await app.inject({
      method: 'GET',
      url: '/polls?sort=popular&limit=2',
      headers: bearer(viewer.accessToken)
    });
    assert.equal(refreshResponse.statusCode, 200, refreshResponse.body);
    const refreshedPage = refreshResponse.json<ListPollsResponse>();
    assert.deepEqual(refreshedPage.items.map(({ id }) => id), [polls[2]!.id, polls[0]!.id]);
    assert.ok(refreshedPage.nextCursor);
    assert.notEqual(refreshedPage.nextCursor, firstPage.nextCursor, 'refresh starts a new popular snapshot');
  } finally {
    await cleanupPopularFixturePolls(viewer.user.id, polls.map(({ id }) => id));
  }
});

test('popular continuation advances across an empty range after polls and an author become unavailable', async () => {
  const viewer = await registerTestUser();
  const moderatedAuthor = await registerTestUser();
  const polls: Array<PollResponse['poll']> = [];
  const ownerKey = createPollCursorOwnerKey({ type: 'user', userId: viewer.user.id });

  try {
    polls.push(await createPopularFixturePoll(viewer, 'T23 available rank one', 7_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 available rank two', 6_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 available rank three', 5_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 deleted rank four', 4_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 hidden rank five', 3_000_000));
    polls.push(await createPopularFixturePoll(moderatedAuthor, 'T23 moderated author rank six', 2_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 available rank seven', 1_000_000));

    const firstResponse = await app.inject({
      method: 'GET',
      url: '/polls?sort=popular&limit=3',
      headers: bearer(viewer.accessToken)
    });
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    const firstPage = firstResponse.json<ListPollsResponse>();
    assert.deepEqual(firstPage.items.map(({ id }) => id), polls.slice(0, 3).map(({ id }) => id));
    assert.ok(firstPage.nextCursor);

    await db.query('DELETE FROM polls WHERE id = $1', [polls[3]!.id]);
    await db.query('UPDATE polls SET visibility = $2 WHERE id = $1', [polls[4]!.id, 'private']);
    await db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [moderatedAuthor.user.id]);

    const emptyRangeResponse = await app.inject({
      method: 'GET',
      url: `/polls?sort=popular&limit=3&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(emptyRangeResponse.statusCode, 200, emptyRangeResponse.body);
    const emptyRangePage = emptyRangeResponse.json<ListPollsResponse>();
    assert.deepEqual(emptyRangePage.items, []);
    assert.ok(emptyRangePage.nextCursor, 'scanned snapshot positions advance even when no poll remains visible');
    assert.notEqual(emptyRangePage.nextCursor, firstPage.nextCursor);

    const tailResponse = await app.inject({
      method: 'GET',
      url: `/polls?sort=popular&limit=3&cursor=${encodeURIComponent(emptyRangePage.nextCursor)}`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(tailResponse.statusCode, 200, tailResponse.body);
    const tailPage = tailResponse.json<ListPollsResponse>();
    const fixturePollIds = new Set(polls.map(({ id }) => id));
    const fixturePollIdsSeen = tailPage.items.map(({ id }) => id).filter((id) => fixturePollIds.has(id));
    let cursor = tailPage.nextCursor ?? undefined;
    let pageRequests = 0;
    while (cursor) {
      assert.ok(pageRequests < 100, 'the continuation after an empty range reaches the snapshot end');
      pageRequests += 1;
      const pageResponse = await app.inject({
        method: 'GET',
        url: `/polls?sort=popular&limit=3&cursor=${encodeURIComponent(cursor)}`,
        headers: bearer(viewer.accessToken)
      });
      assert.equal(pageResponse.statusCode, 200, pageResponse.body);
      const page = pageResponse.json<ListPollsResponse>();
      fixturePollIdsSeen.push(...page.items.map(({ id }) => id).filter((id) => fixturePollIds.has(id)));
      cursor = page.nextCursor ?? undefined;
    }
    assert.deepEqual(fixturePollIdsSeen, [polls[6]!.id]);
    assert.equal(new Set(fixturePollIdsSeen).size, 1, 'the final fixture poll appears once after the empty range');
  } finally {
    await db.query('UPDATE users SET deleted_at = NULL WHERE id = $1', [moderatedAuthor.user.id]);
    await db.query('DELETE FROM poll_feed_snapshots WHERE owner_key = $1', [ownerKey]);
    if (polls.length > 0) {
      await db.query('DELETE FROM polls WHERE id = ANY($1::uuid[])', [polls.map(({ id }) => id)]);
    }
  }
});

test('popular cursors reject another viewer and return pagination_expired for an expired snapshot', async () => {
  const viewer = await registerTestUser();
  const otherViewer = await registerTestUser();
  const polls: PollResponse['poll'][] = [];
  const ownerKey = createPollCursorOwnerKey({ type: 'user', userId: viewer.user.id });

  try {
    polls.push(await createPopularFixturePoll(viewer, 'T23 cursor owner rank one', 2_000_000));
    polls.push(await createPopularFixturePoll(viewer, 'T23 cursor owner rank two', 1_000_000));

    const firstResponse = await app.inject({
      method: 'GET',
      url: '/polls?sort=popular&limit=1',
      headers: bearer(viewer.accessToken)
    });
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    const firstPage = firstResponse.json<ListPollsResponse>();
    assert.ok(firstPage.nextCursor);

    const foreignCursorResponse = await app.inject({
      method: 'GET',
      url: `/polls?sort=popular&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(otherViewer.accessToken)
    });
    assert.equal(foreignCursorResponse.statusCode, 400, foreignCursorResponse.body);
    assert.equal(foreignCursorResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const snapshotResult = await db.query<{ id: string }>(
      `SELECT id::text AS id
       FROM poll_feed_snapshots
       WHERE owner_key = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [ownerKey]
    );
    const snapshotId = snapshotResult.rows[0]?.id;
    assert.ok(snapshotId, 'first popular page persists an owner-bound snapshot');
    await db.query(
      `WITH elapsed AS (SELECT clock_timestamp() - INTERVAL '31 minutes' AS created_at)
       UPDATE poll_feed_snapshots AS snapshot
       SET created_at = elapsed.created_at,
           expires_at = elapsed.created_at + INTERVAL '30 minutes'
       FROM elapsed
       WHERE snapshot.id = $1`,
      [snapshotId]
    );

    const expiredResponse = await app.inject({
      method: 'GET',
      url: `/polls?sort=popular&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(expiredResponse.statusCode, 410, expiredResponse.body);
    assert.equal(expiredResponse.json<{ error: string }>().error, 'pagination_expired');
  } finally {
    await cleanupPopularFixturePolls(viewer.user.id, polls.map(({ id }) => id));
  }
});

test('subscriptions paginate only followed public authors and bind cursors to the viewer', async () => {
  const viewerA = await registerTestUser();
  const viewerB = await registerTestUser();
  const authorA = await registerTestUser();
  const authorB = await registerTestUser();

  for (const [viewer, author] of [[viewerA, authorA], [viewerB, authorB]] as const) {
    const followResponse = await app.inject({
      method: 'POST',
      url: `/users/${author.user.id}/follow`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(followResponse.statusCode, 201, followResponse.body);
  }

  async function createPoll(author: AuthResponse, question: string, visibility?: 'public' | 'private') {
    const response = await app.inject({
      method: 'POST',
      url: '/polls',
      headers: bearer(author.accessToken),
      payload: { question, options: ['Yes', 'No'], ...(visibility ? { visibility } : {}) }
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<PollResponse>().poll;
  }

  async function seedPublicPolls(authorId: string, count: number, questionPrefix: string): Promise<string[]> {
    const result = await db.query<{ poll_id: string }>(
      `WITH inserted_polls AS (
         INSERT INTO polls (id, author_id, question, visibility, options_count, comments_count, created_at)
         SELECT gen_random_uuid(), $1::uuid, $2 || poll_number::text, 'public', 2, 0,
                '2050-01-01T00:00:00Z'::timestamptz - poll_number * interval '1 second'
         FROM generate_series(1, $3::integer) AS series(poll_number)
         RETURNING id
       )
       INSERT INTO poll_options (id, poll_id, text, position)
       SELECT gen_random_uuid(), inserted_polls.id, 'Boundary option ' || option_number::text, option_number - 1
       FROM inserted_polls
       CROSS JOIN generate_series(1, 2) AS option_series(option_number)
       RETURNING poll_id`,
      [authorId, questionPrefix, count]
    );
    return [...new Set(result.rows.map(({ poll_id }) => poll_id))];
  }

  const authorAPoll1 = await createPoll(authorA, 'A poll before private poll');
  const authorAPoll2 = await createPoll(authorA, 'A newer public A poll');
  const authorAPrivatePoll = await createPoll(authorA, 'Private A poll stays hidden', 'private');
  const authorBPoll1 = await createPoll(authorB, 'B poll one');
  const authorBPoll2 = await createPoll(authorB, 'B poll two');

  const firstAResponse = await app.inject({
    method: 'GET',
    url: '/polls/subscriptions?limit=1',
    headers: bearer(viewerA.accessToken)
  });
  assert.equal(firstAResponse.statusCode, 200, firstAResponse.body);
  const firstA = firstAResponse.json<ListPollsResponse>();
  assert.equal(firstA.items.length, 1);
  assert.equal(firstA.items[0]?.authorId, authorA.user.id);
  assert.equal(firstA.items[0]?.id, authorAPoll2.id);
  assert.equal(typeof firstA.nextCursor, 'string');
  assert.ok(firstA.nextCursor);

  const firstBResponse = await app.inject({
    method: 'GET',
    url: '/polls/subscriptions?limit=1',
    headers: bearer(viewerB.accessToken)
  });
  assert.equal(firstBResponse.statusCode, 200, firstBResponse.body);
  const firstB = firstBResponse.json<ListPollsResponse>();
  assert.equal(firstB.items[0]?.authorId, authorB.user.id);
  assert.equal(firstB.items[0]?.id, authorBPoll2.id);

  const foreignCursorResponse = await app.inject({
    method: 'GET',
    url: `/polls/subscriptions?limit=1&cursor=${encodeURIComponent(firstA.nextCursor)}`,
    headers: bearer(viewerB.accessToken)
  });
  assert.equal(foreignCursorResponse.statusCode, 400, foreignCursorResponse.body);
  assert.equal(foreignCursorResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

  const secondAResponse = await app.inject({
    method: 'GET',
    url: `/polls/subscriptions?limit=1&cursor=${encodeURIComponent(firstA.nextCursor)}`,
    headers: bearer(viewerA.accessToken)
  });
  assert.equal(secondAResponse.statusCode, 200, secondAResponse.body);
  const secondA = secondAResponse.json<ListPollsResponse>();
  assert.deepEqual(secondA.items.map((poll) => poll.id), [authorAPoll1.id]);
  assert.equal(secondA.nextCursor, null);
  assert.ok(!secondA.items.some((poll) => poll.id === authorAPrivatePoll.id || poll.authorId === authorB.user.id));

  const secondBResponse = await app.inject({
    method: 'GET',
    url: `/polls/subscriptions?limit=1&cursor=${encodeURIComponent(firstB.nextCursor!)}`,
    headers: bearer(viewerB.accessToken)
  });
  assert.equal(secondBResponse.statusCode, 200, secondBResponse.body);
  const secondB = secondBResponse.json<ListPollsResponse>();
  assert.deepEqual(secondB.items.map((poll) => poll.id), [authorBPoll1.id]);
  assert.equal(secondB.nextCursor, null);

  const boundaryPollIds: string[] = [];
  try {
    boundaryPollIds.push(...await seedPublicPolls(authorB.user.id, 18, 'Exactly 20 public polls: '));
    const exactly20Response = await app.inject({
      method: 'GET',
      url: '/polls/subscriptions?limit=20',
      headers: bearer(viewerB.accessToken)
    });
    assert.equal(exactly20Response.statusCode, 200, exactly20Response.body);
    const exactly20 = exactly20Response.json<ListPollsResponse>();
    assert.equal(exactly20.items.length, 20);
    assert.equal(new Set(exactly20.items.map((poll) => poll.id)).size, 20);
    assert.equal(exactly20.nextCursor, null, 'exactly 20 available polls end on the first page');

    boundaryPollIds.push(...await seedPublicPolls(authorA.user.id, 38, 'Exactly 40 public polls: '));
    const exactly40FirstResponse = await app.inject({
      method: 'GET',
      url: '/polls/subscriptions?limit=20',
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(exactly40FirstResponse.statusCode, 200, exactly40FirstResponse.body);
    const exactly40First = exactly40FirstResponse.json<ListPollsResponse>();
    assert.equal(exactly40First.items.length, 20);
    assert.ok(exactly40First.nextCursor);

    const exactly40SecondResponse = await app.inject({
      method: 'GET',
      url: `/polls/subscriptions?limit=20&cursor=${encodeURIComponent(exactly40First.nextCursor!)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(exactly40SecondResponse.statusCode, 200, exactly40SecondResponse.body);
    const exactly40Second = exactly40SecondResponse.json<ListPollsResponse>();
    assert.equal(exactly40Second.items.length, 20);
    assert.equal(exactly40Second.nextCursor, null, 'exactly 40 available polls end on the second page');
    assert.equal(
      new Set([...exactly40First.items, ...exactly40Second.items].map((poll) => poll.id)).size,
      40
    );

    const defaultLimitResponse = await app.inject({
      method: 'GET',
      url: '/polls/subscriptions',
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(defaultLimitResponse.statusCode, 200, defaultLimitResponse.body);
    const defaultLimitPage = defaultLimitResponse.json<ListPollsResponse>();
    assert.equal(defaultLimitPage.items.length, 20);
    assert.ok(defaultLimitPage.nextCursor);
  } finally {
    if (boundaryPollIds.length > 0) {
      await db.query('DELETE FROM polls WHERE id = ANY($1::uuid[])', [boundaryPollIds]);
    }
  }
});

test('newest feed continuation rechecks visibility and deletion against its high-watermark', async () => {
  const activeAuthor = await registerTestUser();
  const hiddenAuthor = await registerTestUser();

  async function createPoll(author: AuthResponse, question: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/polls',
      headers: bearer(author.accessToken),
      payload: { question, options: ['Yes', 'No'] }
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<PollResponse>().poll;
  }

  const newest = await createPoll(activeAuthor, 'Newest T07 availability poll');
  const hidden = await createPoll(hiddenAuthor, 'T07 poll from a hidden author');
  const next = await createPoll(activeAuthor, 'T07 next visible poll');
  const privatePoll = await createPoll(activeAuthor, 'T07 poll that becomes private');
  const deletedPoll = await createPoll(activeAuthor, 'T07 poll that is deleted');
  const timestamps = [
    '2050-04-05T00:00:00Z',
    '2050-04-04T00:00:00Z',
    '2050-04-03T00:00:00Z',
    '2050-04-02T00:00:00Z',
    '2050-04-01T00:00:00Z'
  ];
  for (const [poll, createdAt] of [
    [newest, timestamps[0]],
    [hidden, timestamps[1]],
    [next, timestamps[2]],
    [privatePoll, timestamps[3]],
    [deletedPoll, timestamps[4]]
  ] as const) {
    await db.query('UPDATE polls SET created_at = $2::timestamptz WHERE id = $1', [poll.id, createdAt]);
  }

  const firstResponse = await app.inject({ method: 'GET', url: '/polls?limit=2' });
  assert.equal(firstResponse.statusCode, 200, firstResponse.body);
  const firstPage = firstResponse.json<ListPollsResponse>();
  assert.deepEqual(firstPage.items.map(({ id }) => id), [newest.id, hidden.id]);
  assert.ok(firstPage.nextCursor);

  await db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [hiddenAuthor.user.id]);
  await db.query('UPDATE polls SET visibility = $2 WHERE id = $1', [privatePoll.id, 'private']);
  await db.query('UPDATE polls SET deleted_at = now() WHERE id = $1', [deletedPoll.id]);
  const latePoll = await createPoll(activeAuthor, 'T07 poll above the captured high-watermark');
  await db.query("UPDATE polls SET created_at = '2050-04-06T00:00:00Z' WHERE id = $1", [latePoll.id]);

  const nextResponse = await app.inject({
    method: 'GET',
    url: `/polls?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`
  });
  assert.equal(nextResponse.statusCode, 200, nextResponse.body);
  const nextPage = nextResponse.json<ListPollsResponse>();
  const fixturePollIds = new Set([
    newest.id,
    hidden.id,
    next.id,
    privatePoll.id,
    deletedPoll.id,
    latePoll.id
  ]);
  assert.deepEqual(
    nextPage.items.map(({ id }) => id).filter((id) => fixturePollIds.has(id)),
    [next.id],
    `unexpected continuation rows: ${nextPage.items.map(({ question }) => question).join(', ')}`
  );
  assert.ok(
    !nextPage.items.some(({ id }) =>
      [hidden.id, privatePoll.id, deletedPoll.id, latePoll.id].includes(id)
    )
  );
});

test('current user can list their own polls and see poll counter', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Which profile section should show my polls?',
      options: ['Profile', 'Explore']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;

  const myPollsResponse = await app.inject({
    method: 'GET',
    url: '/profiles/me/polls?limit=10',
    headers: bearer(registered.accessToken)
  });

  assert.equal(myPollsResponse.statusCode, 200, myPollsResponse.body);

  const myPolls = myPollsResponse.json<ListPollsResponse>();
  assert.ok(myPolls.items.some((poll) => poll.id === createdPoll.id));

  const meResponse = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: bearer(registered.accessToken)
  });

  assert.equal(meResponse.statusCode, 200, meResponse.body);

  const me = meResponse.json<{ user: AuthResponse['user'] }>();
  assert.equal(me.user.profile.pollsCount, 1);
});

test('listing current user polls requires authentication', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/profiles/me/polls'
  });

  assert.equal(response.statusCode, 401, response.body);
});

test('poll comments can be listed for an existing public poll', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Which comments path should work?',
      options: ['List', 'Create']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;

  const firstCommentResult = await db.query<{ id: string }>(
    `
      INSERT INTO comments (poll_id, author_id, body)
      VALUES ($1, $2, $3)
      RETURNING id
    `,
    [createdPoll.id, registered.user.id, 'This comment should be listed.']
  );
  await db.query(
    `
      INSERT INTO comments (poll_id, author_id, body)
      VALUES ($1, $2, $3)
    `,
    [createdPoll.id, registered.user.id, 'This comment should be hidden by limit.']
  );

  const firstCommentId = firstCommentResult.rows[0]?.id;
  assert.ok(firstCommentId);

  const listCommentsResponse = await app.inject({
    method: 'GET',
    url: `/polls/${createdPoll.id}/comments?limit=1`
  });

  assert.equal(listCommentsResponse.statusCode, 200, listCommentsResponse.body);

  const comments = listCommentsResponse.json<ListCommentsResponse>();
  assert.equal(comments.items.length, 1);
  assert.equal(comments.items[0]?.id, firstCommentId);
  assert.equal(comments.items[0]?.pollId, createdPoll.id);
  assert.equal(comments.items[0]?.author.id, registered.user.id);
  assert.equal(comments.items[0]?.author.username, registered.user.username);
  assert.equal(comments.items[0]?.body, 'This comment should be listed.');
  assert.equal(comments.items[0]?.likesCount, 0);

  const invalidLimitResponse = await app.inject({
    method: 'GET',
    url: `/polls/${createdPoll.id}/comments?limit=0`
  });

  assert.equal(invalidLimitResponse.statusCode, 400, invalidLimitResponse.body);
});

test('poll comments are listed from oldest to newest', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Which comment should appear first?',
      options: ['Oldest', 'Newest']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;

  await db.query(
    `
      INSERT INTO comments (poll_id, author_id, body, created_at, updated_at)
      VALUES
        ($1, $2, $3, $4, $4),
        ($1, $2, $5, $6, $6),
        ($1, $2, $7, $8, $8)
    `,
    [
      createdPoll.id,
      registered.user.id,
      'Newest comment.',
      new Date('2026-07-21T10:03:00.000Z'),
      'Oldest comment.',
      new Date('2026-07-21T10:01:00.000Z'),
      'Middle comment.',
      new Date('2026-07-21T10:02:00.000Z')
    ]
  );

  const listCommentsResponse = await app.inject({
    method: 'GET',
    url: `/polls/${createdPoll.id}/comments`
  });

  assert.equal(listCommentsResponse.statusCode, 200, listCommentsResponse.body);

  const comments = listCommentsResponse.json<ListCommentsResponse>();
  assert.deepEqual(
    comments.items.map((comment) => comment.body),
    ['Oldest comment.', 'Middle comment.', 'Newest comment.']
  );
});

test('comment roots paginate newest and oldest across 125 fixture roots and keep the legacy default', async () => {
  const seed = `t06-roots-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const seeded = await seedPollPaginationFixtures(db, seed);
  const expanded = expandPollPaginationFixtures(readPollPaginationFixtures(), seed);
  const pollId = seeded.ids.polls[0]!;
  const expectedNewest = expanded.expectedIds.roots;
  const expectedOldest = [...expectedNewest].reverse();
  const viewer = await registerTestUser();

  try {
    const defaultResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments`
    });
    assert.equal(defaultResponse.statusCode, 200, defaultResponse.body);
    const defaultPage = defaultResponse.json<ListCommentsResponse>();
    assert.equal(Object.hasOwn(defaultPage, 'status'), false);
    assert.equal(defaultPage.items.length, 50);
    assert.deepEqual(defaultPage.items.map(({ id }) => id), expectedOldest.slice(0, 50));
    assert.ok(defaultPage.nextCursor);

    const likedRootId = expectedOldest[0]!;
    const likeRootResponse = await app.inject({
      method: 'POST',
      url: `/polls/${pollId}/comments/${likedRootId}/likes`,
      headers: bearer(viewer.accessToken)
    });
    assert.equal(likeRootResponse.statusCode, 201, likeRootResponse.body);

    async function collectRootPages(order: 'newest' | 'oldest', accessToken?: string) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pageCount = 0;

      do {
        const query = new URLSearchParams({ order, limit: '20' });
        if (cursor) query.set('cursor', cursor);
        const response = await app.inject({
          method: 'GET',
          url: `/polls/${pollId}/comments?${query}`,
          ...(accessToken ? { headers: bearer(accessToken) } : {})
        });
        assert.equal(response.statusCode, 200, response.body);
        const page = response.json<ListCommentsResponse>();
        assert.ok(page.items.every(({ parentCommentId }) => parentCommentId === null));
        seen.push(...page.items.map(({ id }) => id));
        if (pageCount === 0 && order === 'oldest' && accessToken) {
          assert.equal(page.items[0]?.id, likedRootId);
          assert.equal(page.items[0]?.viewerHasLiked, true);
          assert.equal(page.items[0]?.repliesCount, 65);
        }
        cursor = page.nextCursor;
        if (cursor) assert.match(cursor, /^c1\./);
        pageCount += 1;
        assert.ok(pageCount <= 7, 'the 125 roots terminate within seven pages');
      } while (cursor);

      return seen;
    }

    assert.deepEqual(await collectRootPages('newest'), expectedNewest);
    assert.deepEqual(await collectRootPages('oldest', viewer.accessToken), expectedOldest);
  } finally {
    await cleanupPollPaginationFixtures(db, seeded);
  }
});

test('replies paginate 65 rows in ASC order with scoped v1 and compatible legacy cursors', async () => {
  const seed = `t06-replies-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const seeded = await seedPollPaginationFixtures(db, seed);
  const expanded = expandPollPaginationFixtures(readPollPaginationFixtures(), seed);
  const pollId = seeded.ids.polls[0]!;
  const rootId = expanded.roots[0]!.id;
  const viewerA = await registerTestUser();
  const viewerB = await registerTestUser();

  try {
    const likeReplyResponse = await app.inject({
      method: 'POST',
      url: `/polls/${pollId}/comments/${expanded.expectedIds.replies[0]}/likes`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(likeReplyResponse.statusCode, 201, likeReplyResponse.body);

    const firstPageResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments/${rootId}/replies?limit=20`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(firstPageResponse.statusCode, 200, firstPageResponse.body);
    const firstPage = firstPageResponse.json<ListCommentsResponse>();
    assert.equal(Object.hasOwn(firstPage, 'status'), false);
    assert.equal(firstPage.items.length, 20);
    assert.equal(firstPage.items[0]?.viewerHasLiked, true);
    const firstPageCursor = firstPage.nextCursor;
    assert.ok(firstPageCursor);
    assert.match(firstPageCursor, /^c1\./);
    assert.ok(firstPage.items.every((reply) => reply.parentCommentId === rootId));
    const seen = firstPage.items.map(({ id }) => id);

    await db.query(
      `INSERT INTO comments (poll_id, author_id, body, parent_comment_id, created_at, updated_at)
       VALUES ($1, $2, 'Reply created after the first page', $3, '2055-01-01T00:00:00Z', '2055-01-01T00:00:00Z')`,
      [pollId, expanded.accounts[0]!.id, rootId]
    );

    let cursor: string | null = firstPageCursor;
    let pageCount = 1;
    while (cursor) {
      const query: URLSearchParams = new URLSearchParams({ limit: '20', cursor });
      const response: Awaited<ReturnType<typeof app.inject>> = await app.inject({
        method: 'GET',
        url: `/polls/${pollId}/comments/${rootId}/replies?${query}`,
        headers: bearer(viewerA.accessToken)
      });
      assert.equal(response.statusCode, 200, response.body);
      const page: ListCommentsResponse = response.json<ListCommentsResponse>();
      assert.ok(page.items.every((reply) => reply.parentCommentId === rootId));
      seen.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
      pageCount += 1;
      assert.ok(pageCount <= 4, 'the 65 replies terminate within four pages');
    }

    assert.deepEqual(seen, expanded.expectedIds.replies);

    const defaultLimitResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments/${rootId}/replies`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(defaultLimitResponse.statusCode, 200, defaultLimitResponse.body);
    assert.equal(defaultLimitResponse.json<ListCommentsResponse>().items.length, 20);

    const otherAccountResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments/${rootId}/replies?limit=20&cursor=${encodeURIComponent(firstPageCursor!)}`,
      headers: bearer(viewerB.accessToken)
    });
    assert.equal(otherAccountResponse.statusCode, 400, otherAccountResponse.body);
    assert.equal(otherAccountResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const otherRootId = expanded.roots[1]!.id;
    const otherRootResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments/${otherRootId}/replies?limit=20&cursor=${encodeURIComponent(firstPageCursor!)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(otherRootResponse.statusCode, 400, otherRootResponse.body);
    assert.equal(otherRootResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const otherPollId = seeded.ids.targetPolls[0]!;
    const otherPollRootId = expanded.target.roots[0]!.id;
    const otherPollResponse = await app.inject({
      method: 'GET',
      url: `/polls/${otherPollId}/comments/${otherPollRootId}/replies?limit=20&cursor=${encodeURIComponent(firstPageCursor!)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(otherPollResponse.statusCode, 400, otherPollResponse.body);
    assert.equal(otherPollResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const legacyCursor = Buffer.from(JSON.stringify({
      createdAt: expanded.replies[0]!.createdAt,
      id: expanded.replies[0]!.id
    }), 'utf8').toString('base64url');
    const legacyResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments/${rootId}/replies?limit=20&cursor=${encodeURIComponent(legacyCursor)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(legacyResponse.statusCode, 200, legacyResponse.body);
    const legacyPage = legacyResponse.json<ListCommentsResponse>();
    assert.deepEqual(legacyPage.items.map(({ id }) => id), expanded.expectedIds.replies.slice(1, 21));
    assert.match(legacyPage.nextCursor ?? '', /^c1\./);

    const originalLegacyCursorExpiry = env.LEGACY_REPLIES_CURSOR_V0_EXPIRES_AT;
    env.LEGACY_REPLIES_CURSOR_V0_EXPIRES_AT = '2026-10-19T00:00:00.000Z';
    try {
      const expiredLegacyResponse = await app.inject({
        method: 'GET',
        url: `/polls/${pollId}/comments/${rootId}/replies?limit=20&cursor=${encodeURIComponent(legacyCursor)}`,
        headers: bearer(viewerA.accessToken)
      });
      assert.equal(expiredLegacyResponse.statusCode, 400, expiredLegacyResponse.body);
      assert.equal(expiredLegacyResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');
    } finally {
      env.LEGACY_REPLIES_CURSOR_V0_EXPIRES_AT = originalLegacyCursorExpiry;
    }
  } finally {
    await cleanupPollPaginationFixtures(db, seeded);
  }
});

test('root and reply cursors preserve PostgreSQL microseconds across page boundaries', async () => {
  const author = await registerTestUser();
  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: { question: 'T07 timestamp precision poll', options: ['Yes', 'No'] }
  });
  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);
  const pollId = createPollResponse.json<PollResponse>().poll.id;

  const rootRows = await db.query<{ id: string; body: string }>(
    `INSERT INTO comments (poll_id, author_id, body, created_at, updated_at)
     VALUES
       ($1, $2, 'root microsecond 1', '2050-01-01T00:00:00.000001Z', '2050-01-01T00:00:00.000001Z'),
       ($1, $2, 'root microsecond 2', '2050-01-01T00:00:00.000002Z', '2050-01-01T00:00:00.000002Z'),
       ($1, $2, 'root microsecond 3', '2050-01-01T00:00:00.000003Z', '2050-01-01T00:00:00.000003Z')
     RETURNING id, body`,
    [pollId, author.user.id]
  );
  const rootIds = new Map(rootRows.rows.map(({ id, body }) => [body, id]));
  const expectedRoots = [
    rootIds.get('root microsecond 3')!,
    rootIds.get('root microsecond 2')!,
    rootIds.get('root microsecond 1')!
  ];
  const replyRootId = rootIds.get('root microsecond 1');
  assert.ok(replyRootId);

  const replyRows = await db.query<{ id: string; body: string }>(
    `INSERT INTO comments (poll_id, author_id, parent_comment_id, body, created_at, updated_at)
     VALUES
       ($1, $2, $3, 'reply microsecond 1', '2051-01-01T00:00:00.000001Z', '2051-01-01T00:00:00.000001Z'),
       ($1, $2, $3, 'reply microsecond 2', '2051-01-01T00:00:00.000002Z', '2051-01-01T00:00:00.000002Z'),
       ($1, $2, $3, 'reply microsecond 3', '2051-01-01T00:00:00.000003Z', '2051-01-01T00:00:00.000003Z')
     RETURNING id, body`,
    [pollId, author.user.id, replyRootId]
  );
  const replyIds = new Map(replyRows.rows.map(({ id, body }) => [body, id]));
  const expectedReplies = [
    replyIds.get('reply microsecond 1')!,
    replyIds.get('reply microsecond 2')!,
    replyIds.get('reply microsecond 3')!
  ];

  async function collectIds(url: string, order?: 'newest') {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: '1' });
      if (order) query.set('order', order);
      if (cursor) query.set('cursor', cursor);
      const response = await app.inject({
        method: 'GET',
        url: `${url}?${query}`
      });
      assert.equal(response.statusCode, 200, response.body);
      const page = response.json<ListCommentsResponse>();
      ids.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
    } while (cursor);
    return ids;
  }

  assert.deepEqual(
    await collectIds(`/polls/${pollId}/comments`, 'newest'),
    expectedRoots
  );
  assert.deepEqual(
    await collectIds(`/polls/${pollId}/comments/${replyRootId}/replies`),
    expectedReplies
  );
});

test('reply continuation survives a deleted boundary and rechecks author visibility', async () => {
  const author = await registerTestUser();
  const hiddenAuthor = await registerTestUser();
  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: { question: 'T07 reply availability poll', options: ['Yes', 'No'] }
  });
  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);
  const pollId = createPollResponse.json<PollResponse>().poll.id;
  const rootResult = await db.query<{ id: string }>(
    `INSERT INTO comments (poll_id, author_id, body, created_at, updated_at)
     VALUES ($1, $2, 'T07 reply availability root', '2050-04-01T00:00:00Z', '2050-04-01T00:00:00Z')
     RETURNING id`,
    [pollId, author.user.id]
  );
  const rootId = rootResult.rows[0]!.id;
  const replies = await db.query<{ id: string; body: string }>(
    `INSERT INTO comments (poll_id, author_id, parent_comment_id, body, created_at, updated_at)
     VALUES
       ($1, $2, $4, 'visible reply 1', '2050-04-01T01:00:01Z', '2050-04-01T01:00:01Z'),
       ($1, $2, $4, 'cursor boundary reply', '2050-04-01T01:00:02Z', '2050-04-01T01:00:02Z'),
       ($1, $3, $4, 'reply from hidden author', '2050-04-01T01:00:03Z', '2050-04-01T01:00:03Z'),
       ($1, $2, $4, 'visible reply after hidden author', '2050-04-01T01:00:04Z', '2050-04-01T01:00:04Z')
     RETURNING id, body`,
    [pollId, author.user.id, hiddenAuthor.user.id, rootId]
  );
  const replyIds = new Map(replies.rows.map(({ id, body }) => [body, id]));

  const firstResponse = await app.inject({
    method: 'GET',
    url: `/polls/${pollId}/comments/${rootId}/replies?limit=2`
  });
  assert.equal(firstResponse.statusCode, 200, firstResponse.body);
  const firstPage = firstResponse.json<ListCommentsResponse>();
  assert.deepEqual(firstPage.items.map(({ id }) => id), [
    replyIds.get('visible reply 1'),
    replyIds.get('cursor boundary reply')
  ]);
  assert.ok(firstPage.nextCursor);

  await db.query('UPDATE comments SET deleted_at = now() WHERE id = $1', [
    replyIds.get('cursor boundary reply')
  ]);
  await db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [hiddenAuthor.user.id]);
  await db.query(
    `INSERT INTO comments (poll_id, author_id, parent_comment_id, body, created_at, updated_at)
     VALUES ($1, $2, $3, 'reply above the captured high-watermark', '2050-04-02T00:00:00Z', '2050-04-02T00:00:00Z')`,
    [pollId, author.user.id, rootId]
  );

  const nextResponse = await app.inject({
    method: 'GET',
    url: `/polls/${pollId}/comments/${rootId}/replies?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`
  });
  assert.equal(nextResponse.statusCode, 200, nextResponse.body);
  const nextPage = nextResponse.json<ListCommentsResponse>();
  assert.deepEqual(nextPage.items.map(({ id }) => id), [
    replyIds.get('visible reply after hidden author')
  ]);
  assert.equal(nextPage.nextCursor, null);
});

test('root cursor continuation survives deleted boundaries and filters hidden authors', async () => {
  const seed = `t06-availability-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const seeded = await seedPollPaginationFixtures(db, seed);
  const expanded = expandPollPaginationFixtures(readPollPaginationFixtures(), seed);
  const pollId = seeded.ids.polls[0]!;
  const viewerA = await registerTestUser();
  const viewerB = await registerTestUser();

  try {
    const firstResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments?order=oldest&limit=1`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    const firstPage = firstResponse.json<ListCommentsResponse>();
    assert.ok(firstPage.nextCursor);

    const wrongOrderResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments?order=newest&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(wrongOrderResponse.statusCode, 400, wrongOrderResponse.body);
    assert.equal(wrongOrderResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const otherPollId = seeded.ids.targetPolls[0]!;
    const wrongPollResponse = await app.inject({
      method: 'GET',
      url: `/polls/${otherPollId}/comments?order=oldest&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(wrongPollResponse.statusCode, 400, wrongPollResponse.body);
    assert.equal(wrongPollResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const otherAccountResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments?order=oldest&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewerB.accessToken)
    });
    assert.equal(otherAccountResponse.statusCode, 400, otherAccountResponse.body);
    assert.equal(otherAccountResponse.json<{ error: string }>().error, 'pagination_cursor_invalid');

    const boundaryId = firstPage.items[0]!.id;
    const hiddenAuthorId = expanded.accounts.find(({ key }) => key === 'authorB')!.id;
    await db.query('UPDATE comments SET deleted_at = now() WHERE id = $1', [boundaryId]);
    const newRootResult = await db.query<{ id: string }>(
      `INSERT INTO comments (poll_id, author_id, body, created_at, updated_at)
       VALUES ($1, $2, 'Root created after the first page', '2055-01-01T00:00:00Z', '2055-01-01T00:00:00Z')
       RETURNING id`,
      [pollId, expanded.polls[0]!.author_id]
    );
    const newRootId = newRootResult.rows[0]!.id;
    await db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [hiddenAuthorId]);

    const nextResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments?order=oldest&limit=20&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(nextResponse.statusCode, 200, nextResponse.body);
    const nextPage = nextResponse.json<ListCommentsResponse>();
    const rootAuthors = new Map(expanded.roots.map(({ id, author_id }) => [id, author_id]));
    const visibleRoots = [...expanded.expectedIds.roots].reverse().filter((id) =>
      rootAuthors.get(id) !== hiddenAuthorId
    );
    const seenRoots = [...firstPage.items.map(({ id }) => id), ...nextPage.items.map(({ id }) => id)];
    assert.ok(nextPage.items.every(({ author }) => author.id !== hiddenAuthorId));
    let rootCursor = nextPage.nextCursor;
    let rootPageCount = 1;
    while (rootCursor) {
      const query = new URLSearchParams({
        order: 'oldest',
        limit: '20',
        cursor: rootCursor
      });
      const response = await app.inject({
        method: 'GET',
        url: `/polls/${pollId}/comments?${query}`,
        headers: bearer(viewerA.accessToken)
      });
      assert.equal(response.statusCode, 200, response.body);
      const page = response.json<ListCommentsResponse>();
      assert.ok(page.items.every(({ author }) => author.id !== hiddenAuthorId));
      seenRoots.push(...page.items.map(({ id }) => id));
      rootCursor = page.nextCursor;
      rootPageCount += 1;
      assert.ok(rootPageCount <= 5, 'the remaining roots terminate within five pages');
    }
    assert.deepEqual(seenRoots, visibleRoots);
    assert.ok(!seenRoots.includes(newRootId));

    const replyAuthors = new Map(expanded.target.replies.map(({ id, author_id }) => [id, author_id]));
    const visibleReplies = expanded.expectedIds.targetReplies.filter((id) => replyAuthors.get(id) !== hiddenAuthorId);
    const visibleRepliesResponse = await app.inject({
      method: 'GET',
      url: `/polls/${expanded.target.poll.id}/comments/${expanded.target.roots[0]!.id}/replies?limit=50`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(visibleRepliesResponse.statusCode, 200, visibleRepliesResponse.body);
    const visibleRepliesPage = visibleRepliesResponse.json<ListCommentsResponse>();
    assert.deepEqual(visibleRepliesPage.items.map(({ id }) => id), visibleReplies.slice(0, 50));
    assert.ok(visibleRepliesPage.items.every(({ author }) => author.id !== hiddenAuthorId));

    const unavailableRepliesRootId = expanded.target.roots[0]!.id;
    const unavailableRepliesPollId = expanded.target.poll.id;
    const repliesFirstResponse = await app.inject({
      method: 'GET',
      url: `/polls/${unavailableRepliesPollId}/comments/${unavailableRepliesRootId}/replies?limit=1`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(repliesFirstResponse.statusCode, 200, repliesFirstResponse.body);
    const repliesFirstPage = repliesFirstResponse.json<ListCommentsResponse>();
    assert.ok(repliesFirstPage.nextCursor);
    await db.query('UPDATE comments SET deleted_at = now() WHERE id = $1', [unavailableRepliesRootId]);

    const unavailableRootResponse = await app.inject({
      method: 'GET',
      url: `/polls/${unavailableRepliesPollId}/comments/${unavailableRepliesRootId}/replies?limit=1&cursor=${encodeURIComponent(repliesFirstPage.nextCursor)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(unavailableRootResponse.statusCode, 404, unavailableRootResponse.body);

    const pollAuthorId = expanded.polls[0]!.author_id as string;
    await db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [pollAuthorId]);
    const unavailablePollResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments?order=oldest&limit=20&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      headers: bearer(viewerA.accessToken)
    });
    assert.equal(unavailablePollResponse.statusCode, 404, unavailablePollResponse.body);
  } finally {
    await cleanupPollPaginationFixtures(db, seeded);
  }
});

test('creating a poll comment requires authentication', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/polls/00000000-0000-0000-0000-000000000000/comments',
    payload: {
      body: 'This should require auth.'
    }
  });

  assert.equal(response.statusCode, 401, response.body);
  assert.equal(response.json<{ error: string }>().error, 'unauthorized');
});

test('comment authors can delete their own comment and other users cannot', async () => {
  const author = await registerTestUser();
  const otherUser = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'Who can delete this comment?',
      options: ['The author', 'Nobody']
    }
  });
  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const poll = createPollResponse.json<PollResponse>().poll;
  const createCommentResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(author.accessToken),
    payload: { body: 'Only the author should delete this.' }
  });
  assert.equal(createCommentResponse.statusCode, 201, createCommentResponse.body);

  const comment = createCommentResponse.json<CreateCommentResponse>().comment;
  const otherDeleteResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${poll.id}/comments/${comment.id}`,
    headers: bearer(otherUser.accessToken)
  });
  assert.equal(otherDeleteResponse.statusCode, 404, otherDeleteResponse.body);

  const deleteResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${poll.id}/comments/${comment.id}`,
    headers: bearer(author.accessToken)
  });
  assert.equal(deleteResponse.statusCode, 204, deleteResponse.body);

  const listResponse = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}/comments`
  });
  assert.equal(listResponse.statusCode, 200, listResponse.body);
  assert.deepEqual(listResponse.json<ListCommentsResponse>().items, []);

  const counterResponse = await db.query<{ comments_count: number }>(
    'SELECT comments_count FROM polls WHERE id = $1',
    [poll.id]
  );
  assert.equal(counterResponse.rows[0]?.comments_count, 0);
});

test('deleting a poll comment requires authentication', async () => {
  const response = await app.inject({
    method: 'DELETE',
    url: '/polls/00000000-0000-0000-0000-000000000000/comments/00000000-0000-0000-0000-000000000000'
  });

  assert.equal(response.statusCode, 401, response.body);
  assert.equal(response.json<{ error: string }>().error, 'unauthorized');
});

test('poll comment creation validates request body', async () => {
  const registered = await registerTestUser();

  const emptyBodyResponse = await app.inject({
    method: 'POST',
    url: '/polls/00000000-0000-0000-0000-000000000000/comments',
    headers: bearer(registered.accessToken),
    payload: {
      body: '   '
    }
  });

  assert.equal(emptyBodyResponse.statusCode, 400, emptyBodyResponse.body);

  const tooLongBodyResponse = await app.inject({
    method: 'POST',
    url: '/polls/00000000-0000-0000-0000-000000000000/comments',
    headers: bearer(registered.accessToken),
    payload: {
      body: 'x'.repeat(1001)
    }
  });

  assert.equal(tooLongBodyResponse.statusCode, 400, tooLongBodyResponse.body);
});

test('authenticated user can create a poll comment', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Which comment should be created?',
      options: ['First', 'Second']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;

  const createCommentResponse = await app.inject({
    method: 'POST',
    url: `/polls/${createdPoll.id}/comments`,
    headers: bearer(registered.accessToken),
    payload: {
      body: '  This comment should be created.  '
    }
  });

  assert.equal(createCommentResponse.statusCode, 201, createCommentResponse.body);

  const createdCommentResponse = createCommentResponse.json<CreateCommentResponse>();
  const createdComment = createdCommentResponse.comment;
  assert.equal(createdComment.pollId, createdPoll.id);
  assert.equal(createdComment.author.id, registered.user.id);
  assert.equal(createdComment.author.username, registered.user.username);
  assert.equal(createdComment.body, 'This comment should be created.');
  assert.equal(createdComment.likesCount, 0);
  assert.equal(createdCommentResponse.poll.id, createdPoll.id);
  assert.equal(createdCommentResponse.poll.commentsCount, 1);
  assert.deepEqual(createdCommentResponse.poll.stateRevisions, { votes: '0', likes: '0', comments: '1' });

  const commentRowResult = await db.query<{
    poll_id: string;
    author_id: string;
    body: string;
  }>(
    `
      SELECT poll_id, author_id, body
      FROM comments
      WHERE id = $1
    `,
    [createdComment.id]
  );

  assert.equal(commentRowResult.rows[0]?.poll_id, createdPoll.id);
  assert.equal(commentRowResult.rows[0]?.author_id, registered.user.id);
  assert.equal(commentRowResult.rows[0]?.body, 'This comment should be created.');

  const pollCounterResult = await db.query<{ comments_count: number }>(
    'SELECT comments_count FROM polls WHERE id = $1',
    [createdPoll.id]
  );

  assert.equal(pollCounterResult.rows[0]?.comments_count, 1);

  const listPollsResponse = await app.inject({
    method: 'GET',
    url: '/polls?limit=10'
  });

  assert.equal(listPollsResponse.statusCode, 200, listPollsResponse.body);

  const feedPoll = listPollsResponse
    .json<ListPollsResponse>()
    .items.find((poll) => poll.id === createdPoll.id);

  assert.equal(feedPoll?.commentsCount, 1);
});

test('poll comments return not found for missing deleted or non-public polls', async () => {
  const registered = await registerTestUser();

  const privatePollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Should private poll comments be hidden?',
      options: ['Yes', 'No'],
      visibility: 'private'
    }
  });

  assert.equal(privatePollResponse.statusCode, 201, privatePollResponse.body);

  const privatePoll = privatePollResponse.json<PollResponse>().poll;

  const deletedPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Should deleted poll comments be hidden?',
      options: ['Yes', 'No']
    }
  });

  assert.equal(deletedPollResponse.statusCode, 201, deletedPollResponse.body);

  const deletedPoll = deletedPollResponse.json<PollResponse>().poll;

  await db.query('UPDATE polls SET deleted_at = now() WHERE id = $1', [deletedPoll.id]);

  const otherUser = await registerTestUser();
  const pollIds = [
    '00000000-0000-0000-0000-000000000000',
    privatePoll.id,
    deletedPoll.id
  ];

  for (const pollId of pollIds) {
    const listResponse = await app.inject({
      method: 'GET',
      url: `/polls/${pollId}/comments`
    });

    assert.equal(listResponse.statusCode, 404, listResponse.body);

    const createResponse = await app.inject({
      method: 'POST',
      url: `/polls/${pollId}/comments`,
      headers: bearer(otherUser.accessToken),
      payload: {
        body: 'This should not be created.'
      }
    });

    assert.equal(createResponse.statusCode, 404, createResponse.body);
  }
});

test('current user can like a poll once', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Should this poll be liked?',
      options: ['Yes', 'Also yes']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;

  const likeResponse = await app.inject({
    method: 'POST',
    url: `/polls/${createdPoll.id}/likes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(likeResponse.statusCode, 201, likeResponse.body);
  const likedPoll = likeResponse.json<PollResponse>().poll;
  assert.equal(likedPoll.id, createdPoll.id);
  assert.equal(likedPoll.likesCount, 1);
  assert.equal(likedPoll.viewerHasLiked, true);
  assert.deepEqual(likedPoll.stateRevisions, { votes: '0', likes: '1', comments: '0' });

  const likedPollCounterResult = await db.query<{ likes_count: number }>(
    'SELECT likes_count FROM polls WHERE id = $1',
    [createdPoll.id]
  );

  assert.equal(likedPollCounterResult.rows[0]?.likes_count, 1);

  const likeRowResult = await db.query<{ count: string }>(
    `
      SELECT count(*) AS count
      FROM likes
      WHERE user_id = $1
        AND poll_id = $2
    `,
    [registered.user.id, createdPoll.id]
  );

  assert.equal(likeRowResult.rows[0]?.count, '1');

  const duplicateLikeResponse = await app.inject({
    method: 'POST',
    url: `/polls/${createdPoll.id}/likes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(duplicateLikeResponse.statusCode, 201, duplicateLikeResponse.body);
  const duplicateLikedPoll = duplicateLikeResponse.json<PollResponse>().poll;
  assert.equal(duplicateLikedPoll.id, createdPoll.id);
  assert.equal(duplicateLikedPoll.likesCount, 1);
  assert.equal(duplicateLikedPoll.viewerHasLiked, true);
  assert.deepEqual(duplicateLikedPoll.stateRevisions, { votes: '0', likes: '1', comments: '0' });

  const unauthenticatedFeedResponse = await app.inject({
    method: 'GET',
    url: '/polls?limit=10'
  });

  assert.equal(unauthenticatedFeedResponse.statusCode, 200, unauthenticatedFeedResponse.body);

  const unauthenticatedFeed = unauthenticatedFeedResponse.json<{
    items: Array<PollResponse['poll']>;
  }>();
  const unauthenticatedFeedPoll = unauthenticatedFeed.items.find(
    (poll) => poll.id === createdPoll.id
  );

  assert.equal(unauthenticatedFeedPoll?.viewerHasLiked, false);

  const authenticatedFeedResponse = await app.inject({
    method: 'GET',
    url: '/polls?limit=10',
    headers: bearer(registered.accessToken)
  });

  assert.equal(authenticatedFeedResponse.statusCode, 200, authenticatedFeedResponse.body);

  const authenticatedFeed = authenticatedFeedResponse.json<{
    items: Array<PollResponse['poll']>;
  }>();
  const authenticatedFeedPoll = authenticatedFeed.items.find(
    (poll) => poll.id === createdPoll.id
  );

  assert.equal(authenticatedFeedPoll?.viewerHasLiked, true);

  const duplicateLikedPollCounterResult = await db.query<{ likes_count: number }>(
    'SELECT likes_count FROM polls WHERE id = $1',
    [createdPoll.id]
  );

  assert.equal(duplicateLikedPollCounterResult.rows[0]?.likes_count, 1);

  const duplicateLikeRowResult = await db.query<{ count: string }>(
    `
      SELECT count(*) AS count
      FROM likes
      WHERE user_id = $1
        AND poll_id = $2
    `,
    [registered.user.id, createdPoll.id]
  );

  assert.equal(duplicateLikeRowResult.rows[0]?.count, '1');
});

test('liking a poll requires authentication and an existing poll', async () => {
  const unauthorizedResponse = await app.inject({
    method: 'POST',
    url: '/polls/00000000-0000-0000-0000-000000000000/likes'
  });

  assert.equal(unauthorizedResponse.statusCode, 401, unauthorizedResponse.body);

  const registered = await registerTestUser();
  const missingPollResponse = await app.inject({
    method: 'POST',
    url: '/polls/00000000-0000-0000-0000-000000000000/likes',
    headers: bearer(registered.accessToken)
  });

  assert.equal(missingPollResponse.statusCode, 404, missingPollResponse.body);
});

test('current user can unlike a poll safely', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Should this poll be unliked?',
      options: ['Yes', 'No']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;

  const likeResponse = await app.inject({
    method: 'POST',
    url: `/polls/${createdPoll.id}/likes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(likeResponse.statusCode, 201, likeResponse.body);
  assert.equal(likeResponse.json<PollResponse>().poll.likesCount, 1);

  const unlikeResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${createdPoll.id}/likes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(unlikeResponse.statusCode, 200, unlikeResponse.body);
  const unlikedPoll = unlikeResponse.json<PollResponse>().poll;
  assert.equal(unlikedPoll.id, createdPoll.id);
  assert.equal(unlikedPoll.likesCount, 0);
  assert.equal(unlikedPoll.viewerHasLiked, false);
  assert.deepEqual(unlikedPoll.stateRevisions, { votes: '0', likes: '2', comments: '0' });

  const unlikedPollCounterResult = await db.query<{ likes_count: number }>(
    'SELECT likes_count FROM polls WHERE id = $1',
    [createdPoll.id]
  );

  assert.equal(unlikedPollCounterResult.rows[0]?.likes_count, 0);

  const likeRowResult = await db.query<{ count: string }>(
    `
      SELECT count(*) AS count
      FROM likes
      WHERE user_id = $1
        AND poll_id = $2
    `,
    [registered.user.id, createdPoll.id]
  );

  assert.equal(likeRowResult.rows[0]?.count, '0');

  const duplicateUnlikeResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${createdPoll.id}/likes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(duplicateUnlikeResponse.statusCode, 200, duplicateUnlikeResponse.body);
  const duplicateUnlikedPoll = duplicateUnlikeResponse.json<PollResponse>().poll;
  assert.equal(duplicateUnlikedPoll.id, createdPoll.id);
  assert.equal(duplicateUnlikedPoll.likesCount, 0);
  assert.equal(duplicateUnlikedPoll.viewerHasLiked, false);
  assert.deepEqual(duplicateUnlikedPoll.stateRevisions, { votes: '0', likes: '2', comments: '0' });

  const duplicateUnlikedPollCounterResult = await db.query<{ likes_count: number }>(
    'SELECT likes_count FROM polls WHERE id = $1',
    [createdPoll.id]
  );

  assert.equal(duplicateUnlikedPollCounterResult.rows[0]?.likes_count, 0);
});

test('unliking a poll requires authentication and an existing poll', async () => {
  const unauthorizedResponse = await app.inject({
    method: 'DELETE',
    url: '/polls/00000000-0000-0000-0000-000000000000/likes'
  });

  assert.equal(unauthorizedResponse.statusCode, 401, unauthorizedResponse.body);

  const registered = await registerTestUser();
  const missingPollResponse = await app.inject({
    method: 'DELETE',
    url: '/polls/00000000-0000-0000-0000-000000000000/likes',
    headers: bearer(registered.accessToken)
  });

  assert.equal(missingPollResponse.statusCode, 404, missingPollResponse.body);
});

test('unliking a poll without a prior like is safe', async () => {
  const registered = await registerTestUser();

  const createPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(registered.accessToken),
    payload: {
      question: 'Can unlike be safe without a like?',
      options: ['Yes', 'Definitely']
    }
  });

  assert.equal(createPollResponse.statusCode, 201, createPollResponse.body);

  const createdPoll = createPollResponse.json<PollResponse>().poll;
  assert.equal(createdPoll.likesCount, 0);

  const unlikeResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${createdPoll.id}/likes`,
    headers: bearer(registered.accessToken)
  });

  assert.equal(unlikeResponse.statusCode, 200, unlikeResponse.body);
  assert.equal(unlikeResponse.json<PollResponse>().poll.likesCount, 0);

  const likeRowResult = await db.query<{ count: string }>(
    `
      SELECT count(*) AS count
      FROM likes
      WHERE user_id = $1
        AND poll_id = $2
    `,
    [registered.user.id, createdPoll.id]
  );

  assert.equal(likeRowResult.rows[0]?.count, '0');
});

test('users can follow and unfollow safely', async () => {
  const follower = await registerTestUser();
  const followee = await registerTestUser();

  const unauthenticatedResponse = await app.inject({
    method: 'POST',
    url: `/users/${followee.user.id}/follow`
  });

  assert.equal(unauthenticatedResponse.statusCode, 401);

  const followResponse = await app.inject({
    method: 'POST',
    url: `/users/${followee.user.id}/follow`,
    headers: bearer(follower.accessToken)
  });

  assert.equal(followResponse.statusCode, 201, followResponse.body);
  assert.deepEqual(followResponse.json<FollowResponse>(), {
    following: true,
    followerFollowingCount: 1,
    followeeFollowersCount: 1
  });

  const duplicateFollowResponse = await app.inject({
    method: 'POST',
    url: `/users/${followee.user.id}/follow`,
    headers: bearer(follower.accessToken)
  });

  assert.equal(duplicateFollowResponse.statusCode, 201);
  assert.deepEqual(duplicateFollowResponse.json<FollowResponse>(), {
    following: true,
    followerFollowingCount: 1,
    followeeFollowersCount: 1
  });

  const selfFollowResponse = await app.inject({
    method: 'POST',
    url: `/users/${follower.user.id}/follow`,
    headers: bearer(follower.accessToken)
  });

  assert.equal(selfFollowResponse.statusCode, 400);

  const unfollowResponse = await app.inject({
    method: 'DELETE',
    url: `/users/${followee.user.id}/follow`,
    headers: bearer(follower.accessToken)
  });

  assert.equal(unfollowResponse.statusCode, 200, unfollowResponse.body);
  assert.deepEqual(unfollowResponse.json<FollowResponse>(), {
    following: false,
    followerFollowingCount: 0,
    followeeFollowersCount: 0
  });

  const duplicateUnfollowResponse = await app.inject({
    method: 'DELETE',
    url: `/users/${followee.user.id}/follow`,
    headers: bearer(follower.accessToken)
  });

  assert.equal(duplicateUnfollowResponse.statusCode, 200);
  assert.deepEqual(duplicateUnfollowResponse.json<FollowResponse>(), {
    following: false,
    followerFollowingCount: 0,
    followeeFollowersCount: 0
  });
});

test('follow graph hides deleted targets consistently', async () => {
  const follower = await registerTestUser();
  const deletedTarget = await registerTestUser();

  await db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [deletedTarget.user.id]);

  const followResponse = await app.inject({
    method: 'POST',
    url: `/users/${deletedTarget.user.id}/follow`,
    headers: bearer(follower.accessToken)
  });
  assert.equal(followResponse.statusCode, 404, followResponse.body);
  assert.equal(followResponse.json<{ error: string }>().error, 'not_found');

  const unfollowResponse = await app.inject({
    method: 'DELETE',
    url: `/users/${deletedTarget.user.id}/follow`,
    headers: bearer(follower.accessToken)
  });
  assert.equal(unfollowResponse.statusCode, 404, unfollowResponse.body);
  assert.equal(unfollowResponse.json<{ error: string }>().error, 'not_found');
});

test('concurrent follow and unfollow requests keep counters consistent', async () => {
  const follower = await registerTestUser();
  const followee = await registerTestUser();
  const followUrl = `/users/${followee.user.id}/follow`;

  const followResponses = await Promise.all(
    Array.from({ length: 8 }, () =>
      app.inject({
        method: 'POST',
        url: followUrl,
        headers: bearer(follower.accessToken)
      })
    )
  );

  assert.ok(followResponses.every((response) => response.statusCode === 201));

  const followedCounts = await db.query<{
    follower_following_count: number;
    followee_followers_count: number;
    relationship_count: string;
  }>(
    `
      SELECT
        (SELECT following_count FROM profiles WHERE user_id = $1) AS follower_following_count,
        (SELECT followers_count FROM profiles WHERE user_id = $2) AS followee_followers_count,
        (SELECT count(*)::text FROM follows WHERE follower_id = $1 AND followee_id = $2)
          AS relationship_count
    `,
    [follower.user.id, followee.user.id]
  );

  assert.equal(followedCounts.rows[0]?.follower_following_count, 1);
  assert.equal(followedCounts.rows[0]?.followee_followers_count, 1);
  assert.equal(followedCounts.rows[0]?.relationship_count, '1');

  const unfollowResponses = await Promise.all(
    Array.from({ length: 8 }, () =>
      app.inject({
        method: 'DELETE',
        url: followUrl,
        headers: bearer(follower.accessToken)
      })
    )
  );

  assert.ok(unfollowResponses.every((response) => response.statusCode === 200));

  const unfollowedCounts = await db.query<{
    follower_following_count: number;
    followee_followers_count: number;
    relationship_count: string;
  }>(
    `
      SELECT
        (SELECT following_count FROM profiles WHERE user_id = $1) AS follower_following_count,
        (SELECT followers_count FROM profiles WHERE user_id = $2) AS followee_followers_count,
        (SELECT count(*)::text FROM follows WHERE follower_id = $1 AND followee_id = $2)
          AS relationship_count
    `,
    [follower.user.id, followee.user.id]
  );

  assert.equal(unfollowedCounts.rows[0]?.follower_following_count, 0);
  assert.equal(unfollowedCounts.rows[0]?.followee_followers_count, 0);
  assert.equal(unfollowedCounts.rows[0]?.relationship_count, '0');
});

test('first comment like creates one complete notification after commit', async () => {
  const author = await registerTestUser();
  const liker = await registerTestUser();

  const pollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: { question: 'Which comment deserves a like?', options: ['This one', 'That one'] }
  });
  assert.equal(pollResponse.statusCode, 201, pollResponse.body);
  const poll = pollResponse.json<PollResponse>().poll;

  const commentResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(author.accessToken),
    payload: { body: 'A comment to like.' }
  });
  assert.equal(commentResponse.statusCode, 201, commentResponse.body);
  const comment = commentResponse.json<CreateCommentResponse>().comment;

  const likeResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments/${comment.id}/likes`,
    headers: bearer(liker.accessToken)
  });
  assert.equal(likeResponse.statusCode, 201, likeResponse.body);

  const notificationsResponse = await app.inject({
    method: 'GET',
    url: '/notifications',
    headers: bearer(author.accessToken)
  });
  assert.equal(notificationsResponse.statusCode, 200, notificationsResponse.body);
  const notifications = notificationsResponse.json<{
    items: Array<{ type: string; commentId: string | null; pollId: string | null; actor: { id: string } | null; payload: Record<string, unknown> }>;
  }>().items;
  const commentLikes = notifications.filter((item) => item.type === 'like' && item.commentId === comment.id);
  assert.equal(commentLikes.length, 1);
  assert.equal(commentLikes[0]?.pollId, poll.id);
  assert.equal(commentLikes[0]?.actor?.id, liker.user.id);
  assert.deepEqual(commentLikes[0]?.payload, {});

  const duplicateLikeResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments/${comment.id}/likes`,
    headers: bearer(liker.accessToken)
  });
  assert.equal(duplicateLikeResponse.statusCode, 201, duplicateLikeResponse.body);

  const unlikeResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${poll.id}/comments/${comment.id}/likes`,
    headers: bearer(liker.accessToken)
  });
  assert.equal(unlikeResponse.statusCode, 200, unlikeResponse.body);

  const afterUnlike = await app.inject({
    method: 'GET',
    url: '/notifications',
    headers: bearer(author.accessToken)
  });
  assert.equal(afterUnlike.statusCode, 200, afterUnlike.body);
  assert.equal(afterUnlike.json<{ items: typeof notifications }>().items.filter((item) => item.type === 'like' && item.commentId === comment.id).length, 1);
});

test('polls can be loaded by id only when the viewer can see them', async () => {
  const author = await registerTestUser();
  const viewer = await registerTestUser();
  const publicPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'A public notification target',
      options: ['One', 'Two']
    }
  });
  assert.equal(publicPollResponse.statusCode, 201, publicPollResponse.body);
  const publicPollId = publicPollResponse.json<PollResponse>().poll.id;

  const publicResponse = await app.inject({
    method: 'GET',
    url: `/polls/${publicPollId}`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(publicResponse.statusCode, 200, publicResponse.body);
  assert.equal(
    publicResponse.json<PollResponse>().poll.question,
    'A public notification target'
  );

  const anonymousPublicResponse = await app.inject({
    method: 'GET',
    url: `/polls/${publicPollId}`
  });
  assert.equal(anonymousPublicResponse.statusCode, 200, anonymousPublicResponse.body);
  assert.equal(
    anonymousPublicResponse.json<PollResponse>().poll.question,
    'A public notification target'
  );

  const privatePollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'A private notification target',
      options: ['One', 'Two'],
      visibility: 'private'
    }
  });
  assert.equal(privatePollResponse.statusCode, 201, privatePollResponse.body);
  const privatePollId = privatePollResponse.json<PollResponse>().poll.id;

  const anonymousPrivateResponse = await app.inject({
    method: 'GET',
    url: `/polls/${privatePollId}`
  });
  assert.equal(anonymousPrivateResponse.statusCode, 404, anonymousPrivateResponse.body);

  const hiddenResponse = await app.inject({
    method: 'GET',
    url: `/polls/${privatePollId}`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(hiddenResponse.statusCode, 404, hiddenResponse.body);

  const ownerResponse = await app.inject({
    method: 'GET',
    url: `/polls/${privatePollId}`,
    headers: bearer(author.accessToken)
  });
  assert.equal(ownerResponse.statusCode, 200, ownerResponse.body);

  const followersPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'A followers notification target',
      options: ['One', 'Two'],
      visibility: 'followers'
    }
  });
  assert.equal(followersPollResponse.statusCode, 201, followersPollResponse.body);
  const followersPollId = followersPollResponse.json<PollResponse>().poll.id;

  const unfollowedResponse = await app.inject({
    method: 'GET',
    url: `/polls/${followersPollId}`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(unfollowedResponse.statusCode, 404, unfollowedResponse.body);

  const followResponse = await app.inject({
    method: 'POST',
    url: `/users/${author.user.id}/follow`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(followResponse.statusCode, 201, followResponse.body);

  const followedResponse = await app.inject({
    method: 'GET',
    url: `/polls/${followersPollId}`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(followedResponse.statusCode, 200, followedResponse.body);

  await db.query(
    'UPDATE users SET session_version = session_version + 1 WHERE id = $1',
    [viewer.user.id]
  );
  const revokedSessionResponse = await app.inject({
    method: 'GET',
    url: `/polls/${publicPollId}`,
    headers: bearer(viewer.accessToken)
  });
  assert.equal(revokedSessionResponse.statusCode, 401, revokedSessionResponse.body);
});

test('poll notification comment targets can be loaded by id', async () => {
  const author = await registerTestUser();
  const commenter = await registerTestUser();
  const pollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'A comment notification target',
      options: ['One', 'Two']
    }
  });
  assert.equal(pollResponse.statusCode, 201, pollResponse.body);
  const pollId = pollResponse.json<PollResponse>().poll.id;

  await db.query(
    `
      INSERT INTO comments (poll_id, author_id, body)
      SELECT $1, $2, 'Earlier comment ' || comment_number
      FROM generate_series(1, 50) AS comment_number
    `,
    [pollId, commenter.user.id]
  );

  const createCommentResponse = await app.inject({
    method: 'POST',
    url: `/polls/${pollId}/comments`,
    headers: bearer(commenter.accessToken),
    payload: { body: 'A target comment outside the first page.' }
  });
  assert.equal(createCommentResponse.statusCode, 201, createCommentResponse.body);
  const commentId = createCommentResponse.json<CreateCommentResponse>().comment.id;

  const firstPageResponse = await app.inject({
    method: 'GET',
    url: `/polls/${pollId}/comments?limit=50`,
    headers: bearer(author.accessToken)
  });
  assert.equal(firstPageResponse.statusCode, 200, firstPageResponse.body);
  assert.equal(firstPageResponse.json<ListCommentsResponse>().items.length, 50);
  assert.equal(
    firstPageResponse.json<ListCommentsResponse>().items.some(
      (comment) => comment.id === commentId
    ),
    false
  );

  const commentResponse = await app.inject({
    method: 'GET',
    url: `/polls/${pollId}/comments/${commentId}`,
    headers: bearer(author.accessToken)
  });
  assert.equal(commentResponse.statusCode, 200, commentResponse.body);
  assert.equal(
    commentResponse.json<{ comment: { id: string; body: string } }>().comment.body,
    'A target comment outside the first page.'
  );

  const otherPollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(author.accessToken),
    payload: {
      question: 'A different public poll',
      options: ['One', 'Two']
    }
  });
  const otherPollId = otherPollResponse.json<PollResponse>().poll.id;
  const mismatchedCommentResponse = await app.inject({
    method: 'GET',
    url: `/polls/${otherPollId}/comments/${commentId}`,
    headers: bearer(author.accessToken)
  });
  assert.equal(mismatchedCommentResponse.statusCode, 404, mismatchedCommentResponse.body);
});

test('poll comment replies can be created, listed in cursor pages, and deleted with their thread', async () => {
  const pollAuthor = await registerTestUser();
  const rootAuthor = await registerTestUser();
  const replier = await registerTestUser();
  const pollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(pollAuthor.accessToken),
    payload: { question: 'A poll with a reply thread', options: ['One', 'Two'] }
  });
  assert.equal(pollResponse.statusCode, 201, pollResponse.body);
  const poll = pollResponse.json<PollResponse>().poll;

  const rootResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(rootAuthor.accessToken),
    payload: { body: 'Root comment.' }
  });
  assert.equal(rootResponse.statusCode, 201, rootResponse.body);
  const root = rootResponse.json<CreateCommentResponse>().comment;

  const replies = [] as Array<{ id: string; body: string; parentCommentId: string | null }>;
  const replyTimes = [
    '2026-09-27 10:00:00.000100+00',
    '2026-09-27 10:00:00.000200+00',
    '2026-09-27 10:00:00.000300+00'
  ];
  for (const [index, body] of ['First reply.', 'Second reply.', 'Third reply.'].entries()) {
    const response = await app.inject({
      method: 'POST',
      url: `/polls/${poll.id}/comments`,
      headers: bearer(replier.accessToken),
      payload: { body, parentCommentId: root.id }
    });
    assert.equal(response.statusCode, 201, response.body);
    const created = response.json<CreateCommentResponse>();
    assert.equal(created.comment.parentCommentId, root.id);
    assert.equal(created.poll.commentsCount, index + 2);
    replies.push(created.comment);
    await db.query('UPDATE comments SET created_at = $2::timestamptz WHERE id = $1', [
      created.comment.id,
      replyTimes[index]
    ]);
  }

  const rootListResponse = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}/comments`
  });
  assert.equal(rootListResponse.statusCode, 200, rootListResponse.body);
  const rootItems = rootListResponse.json<ListCommentsResponse>().items;
  assert.equal(rootItems.length, 1);
  assert.equal(rootItems[0]?.id, root.id);
  assert.equal(rootItems[0]?.parentCommentId, null);
  assert.equal(rootItems[0]?.repliesCount, 3);

  const firstPageResponse = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}/comments/${root.id}/replies?limit=2`
  });
  assert.equal(firstPageResponse.statusCode, 200, firstPageResponse.body);
  const firstPage = firstPageResponse.json<{
    items: Array<{ id: string; body: string; parentCommentId: string | null }>;
    nextCursor: string | null;
  }>();
  assert.deepEqual(firstPage.items.map((item) => item.body), ['First reply.', 'Second reply.']);
  assert.ok(firstPage.items.every((item) => item.parentCommentId === root.id));
  assert.equal(typeof firstPage.nextCursor, 'string');

  const secondPageResponse = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}/comments/${root.id}/replies?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor ?? '')}`
  });
  assert.equal(secondPageResponse.statusCode, 200, secondPageResponse.body);
  const secondPage = secondPageResponse.json<{
    items: Array<{ id: string; body: string }>;
    nextCursor: string | null;
  }>();
  assert.deepEqual(secondPage.items.map((item) => item.body), ['Third reply.']);
  assert.equal(secondPage.nextCursor, null);
  const targetReplyResponse = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}/comments/${replies[2]?.id}`,
    headers: bearer(pollAuthor.accessToken)
  });
  assert.equal(targetReplyResponse.statusCode, 200, targetReplyResponse.body);
  assert.equal(
    targetReplyResponse.json<{ comment: { parentCommentId: string | null } }>().comment.parentCommentId,
    root.id
  );

  const deleteReplyResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${poll.id}/comments/${replies[1]?.id}`,
    headers: bearer(replier.accessToken)
  });
  assert.equal(deleteReplyResponse.statusCode, 204, deleteReplyResponse.body);
  const afterReplyDelete = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}`,
    headers: bearer(pollAuthor.accessToken)
  });
  assert.equal(afterReplyDelete.json<PollResponse>().poll.commentsCount, 3);

  const deleteRootResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${poll.id}/comments/${root.id}`,
    headers: bearer(rootAuthor.accessToken)
  });
  assert.equal(deleteRootResponse.statusCode, 204, deleteRootResponse.body);
  const afterRootDelete = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}`,
    headers: bearer(pollAuthor.accessToken)
  });
  assert.equal(afterRootDelete.json<PollResponse>().poll.commentsCount, 0);
  const activeThreadRows = await db.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM comments WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL',
    [[root.id, ...replies.map((reply) => reply.id)]]
  );
  assert.equal(activeThreadRows.rows[0]?.count, '0');
  const unavailableReplyTarget = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}/comments/${replies[2]?.id}`,
    headers: bearer(pollAuthor.accessToken)
  });
  assert.equal(unavailableReplyTarget.statusCode, 404, unavailableReplyTarget.body);
  const unavailableThreadResponse = await app.inject({
    method: 'GET',
    url: `/polls/${poll.id}/comments/${root.id}/replies`
  });
  assert.equal(unavailableThreadResponse.statusCode, 404, unavailableThreadResponse.body);
});

test('poll comment replies reject missing, cross-poll, deleted, and reply-level parents', async () => {
  const pollAuthor = await registerTestUser();
  const commenter = await registerTestUser();
  const createPoll = async (question: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/polls',
      headers: bearer(pollAuthor.accessToken),
      payload: { question, options: ['One', 'Two'] }
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<PollResponse>().poll;
  };
  const poll = await createPoll('Reply validation poll');
  const otherPoll = await createPoll('Other reply validation poll');
  const createRoot = async (pollId: string, body: string) => {
    const response = await app.inject({
      method: 'POST',
      url: `/polls/${pollId}/comments`,
      headers: bearer(commenter.accessToken),
      payload: { body }
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<CreateCommentResponse>().comment;
  };
  const root = await createRoot(poll.id, 'Root for validation.');
  const otherRoot = await createRoot(otherPoll.id, 'Root in another poll.');
  const nestedReplyResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(commenter.accessToken),
    payload: { body: 'First-level reply.', parentCommentId: root.id }
  });
  assert.equal(nestedReplyResponse.statusCode, 201, nestedReplyResponse.body);
  const nestedReply = nestedReplyResponse.json<CreateCommentResponse>().comment;
  const invalidParents = [
    { pollId: poll.id, parentCommentId: '00000000-0000-0000-0000-000000000000' },
    { pollId: poll.id, parentCommentId: otherRoot.id },
    { pollId: poll.id, parentCommentId: nestedReply.id }
  ];
  for (const invalidParent of invalidParents) {
    const response = await app.inject({
      method: 'POST',
      url: `/polls/${invalidParent.pollId}/comments`,
      headers: bearer(commenter.accessToken),
      payload: {
        body: 'This reply must not be created.',
        parentCommentId: invalidParent.parentCommentId
      }
    });
    assert.equal(response.statusCode, 404, response.body);
    assert.equal(response.json<{ error: string }>().error, 'not_found');
  }

  const deleteParentResponse = await app.inject({
    method: 'DELETE',
    url: `/polls/${poll.id}/comments/${root.id}`,
    headers: bearer(commenter.accessToken)
  });
  assert.equal(deleteParentResponse.statusCode, 204, deleteParentResponse.body);
  const deletedParentResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(commenter.accessToken),
    payload: { body: 'This reply must not be created.', parentCommentId: root.id }
  });
  assert.equal(deletedParentResponse.statusCode, 404, deletedParentResponse.body);
  assert.equal(deletedParentResponse.json<{ error: string }>().error, 'not_found');
});

test('comment_reply is stored for the root comment author with no comment body payload', async () => {
  const pollAuthor = await registerTestUser();
  const rootAuthor = await registerTestUser();
  const replier = await registerTestUser();
  const pollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(pollAuthor.accessToken),
    payload: { question: 'Reply notification recipients', options: ['One', 'Two'] }
  });
  assert.equal(pollResponse.statusCode, 201, pollResponse.body);
  const poll = pollResponse.json<PollResponse>().poll;
  const rootResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(rootAuthor.accessToken),
    payload: { body: 'Root author should receive replies.' }
  });
  assert.equal(rootResponse.statusCode, 201, rootResponse.body);
  const root = rootResponse.json<CreateCommentResponse>().comment;
  const replyBody = 'Sensitive reply text must not enter notification payloads.';
  const replyResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(replier.accessToken),
    payload: { body: replyBody, parentCommentId: root.id }
  });
  assert.equal(replyResponse.statusCode, 201, replyResponse.body);
  const reply = replyResponse.json<CreateCommentResponse>().comment;
  const notificationRows = await db.query<{
    recipient_user_id: string;
    actor_user_id: string | null;
    type: string;
    poll_id: string | null;
    comment_id: string | null;
    payload: Record<string, unknown>;
  }>(
    `SELECT recipient_user_id, actor_user_id, type, poll_id, comment_id, payload
     FROM notifications WHERE comment_id = $1`,
    [reply.id]
  );
  assert.equal(notificationRows.rows.length, 1);
  assert.deepEqual(notificationRows.rows[0], {
    recipient_user_id: rootAuthor.user.id,
    actor_user_id: replier.user.id,
    type: 'comment_reply',
    poll_id: poll.id,
    comment_id: reply.id,
    payload: {}
  });
  assert.equal(JSON.stringify(notificationRows.rows[0]?.payload).includes(replyBody), false);
});

test('self replies and disabled in-app preferences persist without reply notifications', async () => {
  const pollAuthor = await registerTestUser();
  const selfReplyAuthor = await registerTestUser();
  const disabledReplyAuthor = await registerTestUser();
  const replyActor = await registerTestUser();
  const pollResponse = await app.inject({
    method: 'POST',
    url: '/polls',
    headers: bearer(pollAuthor.accessToken),
    payload: { question: 'Reply notification suppression', options: ['One', 'Two'] }
  });
  assert.equal(pollResponse.statusCode, 201, pollResponse.body);
  const poll = pollResponse.json<PollResponse>().poll;
  const createRoot = async (author: AuthResponse, body: string) => {
    const response = await app.inject({
      method: 'POST',
      url: `/polls/${poll.id}/comments`,
      headers: bearer(author.accessToken),
      payload: { body }
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<CreateCommentResponse>().comment;
  };
  const selfRoot = await createRoot(selfReplyAuthor, 'A comment I wrote.');
  const selfReplyResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(selfReplyAuthor.accessToken),
    payload: { body: 'I am replying to myself.', parentCommentId: selfRoot.id }
  });
  assert.equal(selfReplyResponse.statusCode, 201, selfReplyResponse.body);
  const selfReply = selfReplyResponse.json<CreateCommentResponse>().comment;
  assert.equal(selfReplyResponse.json<CreateCommentResponse>().poll.commentsCount, 2);
  const selfNotifications = await db.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM notifications WHERE comment_id = $1',
    [selfReply.id]
  );
  assert.equal(selfNotifications.rows[0]?.count, '0');

  const disabledRoot = await createRoot(disabledReplyAuthor, 'In-app replies are disabled.');
  const preferencesResponse = await app.inject({
    method: 'PATCH',
    url: '/notification-preferences',
    headers: bearer(disabledReplyAuthor.accessToken),
    payload: { comment_reply: { inApp: false } }
  });
  assert.equal(preferencesResponse.statusCode, 200, preferencesResponse.body);
  const disabledReplyResponse = await app.inject({
    method: 'POST',
    url: `/polls/${poll.id}/comments`,
    headers: bearer(replyActor.accessToken),
    payload: { body: 'This reply should not notify.', parentCommentId: disabledRoot.id }
  });
  assert.equal(disabledReplyResponse.statusCode, 201, disabledReplyResponse.body);
  const disabledReply = disabledReplyResponse.json<CreateCommentResponse>().comment;
  assert.equal(disabledReplyResponse.json<CreateCommentResponse>().poll.commentsCount, 4);
  const disabledNotifications = await db.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM notifications WHERE comment_id = $1',
    [disabledReply.id]
  );
  assert.equal(disabledNotifications.rows[0]?.count, '0');
});
