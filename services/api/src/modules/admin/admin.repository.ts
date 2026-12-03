import { db } from '../../config/database.js';
import { lockActiveAccount } from '../account-deletion/account-activity.guard.js';
import { findUserById } from '../auth/auth.repository.js';
import type { UserRole } from '../auth/auth.repository.js';
import { recordAdminAudit } from './audit.repository.js';
import { decodeAdminCursor, pageWithCursor } from './pagination.js';

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, '\\$&');
}

export type BlockUserResult =
  | { status: 'blocked' | 'already_blocked' }
  | { status: 'not_found' | 'self' | 'protected' };

export type AdminPoll = {
  id: string;
  authorId: string;
  authorUsername: string;
  authorDisplayName: string;
  question: string;
  description: string | null;
  visibility: 'public' | 'followers' | 'private';
  status: 'active' | 'deleted';
  votesCount: number;
  commentsCount: number;
  likesCount: number;
  createdAt: string;
  deletedAt: string | null;
  options: Array<{ id: string; text: string; position: number; votesCount: number }>;
};

export type AdminCommentDeleteResult =
  | { status: 'deleted' | 'already_deleted'; pollId: string }
  | { status: 'not_found' };

export async function blockUser(
  actorId: string,
  targetUserId: string,
  audit: { reason: string; requestId?: string }
): Promise<BlockUserResult> {
  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const locked = new Map<string, { status: 'active' | 'blocked' | 'deleted'; role: string }>();
    for (const userId of [...new Set([actorId, targetUserId])].sort()) {
      const rowResult = await client.query<{
        id: string;
        status: 'active' | 'blocked' | 'deleted';
        role: string;
      }>(
        `
          SELECT id, status, role
          FROM users
          WHERE id = $1
            AND deleted_at IS NULL
          FOR UPDATE
        `,
        [userId]
      );
      if (rowResult.rows[0]) {
        locked.set(userId, rowResult.rows[0]);
      }
    }

    const actor = locked.get(actorId);
    const target = locked.get(targetUserId);

    if (!actor || !target) {
      await client.query('ROLLBACK');
      return { status: 'not_found' };
    }

    if (actor.status !== 'active' || (actor.role !== 'moderator' && actor.role !== 'superadmin')) {
      await client.query('ROLLBACK');
      return { status: 'protected' };
    }

    if (actorId === targetUserId) {
      await client.query('ROLLBACK');
      return { status: 'self' };
    }

    if (target.role === 'superadmin' ||
        (actor.role === 'moderator' && target.role !== 'user')) {
      await client.query('ROLLBACK');
      return { status: 'protected' };
    }

    if (target.status === 'blocked') {
      await client.query('COMMIT');
      return { status: 'already_blocked' };
    }

    await client.query(
      `
        UPDATE users
        SET status = 'blocked', session_version = session_version + 1, updated_at = now()
        WHERE id = $1
      `,
      [targetUserId]
    );

    await client.query(
      'DELETE FROM password_reset_tokens WHERE user_id = $1',
      [targetUserId]
    );

    await recordAdminAudit(client, {
      actorUserId: actorId,
      actorRole: actor.role as 'user' | 'moderator' | 'superadmin',
      action: 'user.blocked',
      targetType: 'user',
      targetId: targetUserId,
      reason: audit.reason,
      requestId: audit.requestId
    });

    await client.query('COMMIT');
    return { status: 'blocked' };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getBlockedUser(userId: string) {
  return findUserById(userId);
}

function mapAdminPoll(row: {
  id: string;
  author_id: string;
  author_username: string;
  author_display_name: string;
  question: string;
  description: string | null;
  visibility: 'public' | 'followers' | 'private';
  deleted_at: Date | null;
  votes_count: number;
  comments_count: number;
  likes_count: number;
  created_at: Date;
}): AdminPoll {
  return {
    id: row.id,
    authorId: row.author_id,
    authorUsername: row.author_username,
    authorDisplayName: row.author_display_name,
    question: row.question,
    description: row.description,
    visibility: row.visibility,
    status: row.deleted_at ? 'deleted' : 'active',
    votesCount: row.votes_count,
    commentsCount: row.comments_count,
    likesCount: row.likes_count,
    createdAt: row.created_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
    options: []
  };
}

export async function listAdminPolls(input: {
  limit: number;
  cursor?: string;
  query?: string;
  status?: 'active' | 'deleted' | 'all';
  authorId?: string;
  createdFrom?: string;
  createdTo?: string;
}) {
  const values: unknown[] = [];
  const conditions = ['TRUE'];

  if (input.query) {
    values.push(`%${escapeLikePattern(input.query)}%`);
    conditions.push(`p.question ILIKE $${values.length} ESCAPE '\\'`);
  }

  if (input.status === 'active') {
    conditions.push('p.deleted_at IS NULL');
  } else if (input.status === 'deleted') {
    conditions.push('p.deleted_at IS NOT NULL');
  }

  if (input.authorId) {
    values.push(input.authorId);
    conditions.push(`p.author_id = $${values.length}`);
  }

  if (input.createdFrom) {
    values.push(input.createdFrom);
    conditions.push(`p.created_at >= $${values.length}::timestamptz`);
  }
  if (input.createdTo) {
    values.push(input.createdTo);
    conditions.push(`p.created_at < $${values.length}::timestamptz`);
  }

  if (input.cursor) {
    const cursor = decodeAdminCursor(input.cursor);
    values.push(cursor.createdAt, cursor.id);
    conditions.push(`(p.created_at, p.id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
  }

  values.push(input.limit + 1);
  const result = await db.query<Parameters<typeof mapAdminPoll>[0]>(
    `
      SELECT
        p.id,
        p.author_id,
        u.username::text AS author_username,
        pr.display_name AS author_display_name,
        p.question,
        p.description,
        p.visibility,
        p.deleted_at,
        p.votes_count,
        p.comments_count,
        p.likes_count,
        p.created_at
      FROM polls p
      JOIN users u ON u.id = p.author_id
      JOIN profiles pr ON pr.user_id = p.author_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT $${values.length}
    `,
    values
  );

  return pageWithCursor(result.rows.map(mapAdminPoll), input.limit);
}

export async function getAdminPoll(pollId: string) {
  const result = await db.query<Parameters<typeof mapAdminPoll>[0]>(
    `
      SELECT
        p.id,
        p.author_id,
        u.username::text AS author_username,
        pr.display_name AS author_display_name,
        p.question,
        p.description,
        p.visibility,
        p.deleted_at,
        p.votes_count,
        p.comments_count,
        p.likes_count,
        p.created_at
      FROM polls p
      JOIN users u ON u.id = p.author_id
      JOIN profiles pr ON pr.user_id = p.author_id
      WHERE p.id = $1
      LIMIT 1
    `,
    [pollId]
  );

  const row = result.rows[0];
  if (!row) return null;

  const optionsResult = await db.query<{
    id: string;
    text: string;
    position: number;
    votes_count: number;
  }>(
    `SELECT id, text, position, votes_count
       FROM poll_options
      WHERE poll_id = $1
      ORDER BY position ASC, id ASC`,
    [pollId]
  );

  return {
    ...mapAdminPoll(row),
    options: optionsResult.rows.map((option) => ({
      id: option.id,
      text: option.text,
      position: option.position,
      votesCount: option.votes_count
    }))
  };
}

export async function deleteAdminPoll(
  pollId: string,
  audit: { actorUserId: string; actorRole: UserRole; reason: string; requestId?: string }
) {
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    await lockActiveAccount(client, audit.actorUserId);
    const actorRow = await client.query<{ role: UserRole }>('SELECT role FROM users WHERE id = $1', [audit.actorUserId]);
    const actorRole = actorRow.rows[0]?.role ?? audit.actorRole;
    const result = await client.query<{ id: string }>(
      `
        UPDATE polls
        SET deleted_at = now(), updated_at = now()
        WHERE id = $1
          AND deleted_at IS NULL
        RETURNING id
      `,
      [pollId]
    );

    if (result.rowCount === 1) {
      await recordAdminAudit(client, {
        ...audit,
        actorRole,
        action: 'poll.deleted_by_admin',
        targetType: 'poll',
        targetId: pollId
      });
      await client.query('COMMIT');
      return { status: 'deleted' as const };
    }

    const existing = await client.query<{ id: string }>(
      'SELECT id FROM polls WHERE id = $1',
      [pollId]
    );
    await client.query('COMMIT');

    return existing.rowCount === 1
      ? { status: 'already_deleted' as const }
      : { status: 'not_found' as const };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function deleteAdminComment(
  commentId: string,
  audit: { actorUserId: string; actorRole: UserRole; reason: string; requestId?: string }
): Promise<AdminCommentDeleteResult> {
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    await lockActiveAccount(client, audit.actorUserId);
    const actorRow = await client.query<{ role: UserRole }>('SELECT role FROM users WHERE id = $1', [audit.actorUserId]);
    const actorRole = actorRow.rows[0]?.role ?? audit.actorRole;

    const pollRef = await client.query<{ poll_id: string }>(
      'SELECT poll_id FROM comments WHERE id = $1',
      [commentId]
    );
    const pollId = pollRef.rows[0]?.poll_id;
    if (!pollId) {
      await client.query('ROLLBACK');
      return { status: 'not_found' };
    }

    const lockedPoll = await client.query(
      `SELECT id FROM polls WHERE id = $1 FOR UPDATE`,
      [pollId]
    );
    if (lockedPoll.rowCount === 0) {
      await client.query('ROLLBACK');
      return { status: 'not_found' };
    }

    const current = await client.query<{
      poll_id: string;
      deleted_at: Date | null;
    }>(
      `
        SELECT poll_id, deleted_at
        FROM comments
        WHERE id = $1 AND poll_id = $2
        FOR UPDATE
      `,
      [commentId, pollId]
    );
    const comment = current.rows[0];

    if (!comment) {
      await client.query('ROLLBACK');
      return { status: 'not_found' };
    }

    if (comment.deleted_at) {
      await client.query('COMMIT');
      return { status: 'already_deleted', pollId: comment.poll_id };
    }

    await client.query(
      `
        UPDATE comments
        SET deleted_at = now(), updated_at = now()
        WHERE id = $1
      `,
      [commentId]
    );
    await client.query(
      `
        UPDATE polls
        SET comments_count = GREATEST(comments_count - 1, 0),
            comments_revision = comments_revision + 1,
            updated_at = now()
        WHERE id = $1
      `,
      [comment.poll_id]
    );

    await recordAdminAudit(client, {
      ...audit,
      actorRole,
      action: 'comment.deleted_by_admin',
      targetType: 'comment',
      targetId: commentId,
      metadata: { pollId: comment.poll_id }
    });

    await client.query('COMMIT');
    return { status: 'deleted', pollId: comment.poll_id };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
