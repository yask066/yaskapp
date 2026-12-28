import { createHmac, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

import { db } from '../../config/database.js';
import { env } from '../../config/env.js';
import { InactiveAccountError, lockActiveAccount } from '../account-deletion/account-activity.guard.js';
import { recordAccountIp } from '../account-deletion/account-deletion.ip.js';
import type { UserRole } from './auth.repository.js';

type QueryExecutor = Pick<Pool | PoolClient, 'query'>;

export type PasswordResetAccount = {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
};

export type IssuePasswordResetTokenResult =
  | { issued: true; id: string }
  | { issued: false; reason: 'cooldown' | 'ineligible' };

export type ConsumedPasswordResetResult = {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
};

export function hashPasswordResetToken(
  token: string,
  secret: string = env.PASSWORD_RESET_TOKEN_SECRET
): string {
  return createHmac('sha256', secret).update(token).digest('hex');
}

export function generatePasswordResetToken(secret: string = env.PASSWORD_RESET_TOKEN_SECRET) {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    tokenHash: hashPasswordResetToken(token, secret)
  };
}

export async function hasActivePermanentBan(
  userId: string,
  executor: QueryExecutor = db
): Promise<boolean> {
  const result = await executor.query<{ banned: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM sanctions
        WHERE user_id = $1
          AND type = 'permanent_ban'
          AND status = 'active'
          AND starts_at <= now()
          AND (expires_at IS NULL OR expires_at > now())
     ) AS banned`,
    [userId]
  );
  return result.rows[0]?.banned === true;
}

export async function findPasswordResetAccountByEmail(
  normalizedEmail: string,
  executor: QueryExecutor = db
): Promise<PasswordResetAccount | null> {
  const result = await executor.query<{
    id: string;
    email: string;
    display_name: string;
    role: UserRole;
  }>(
    `SELECT u.id, u.email::text AS email, p.display_name, u.role
       FROM users u
       JOIN profiles p ON p.user_id = u.id
      WHERE u.email = $1
        AND u.status = 'active'
        AND u.deleted_at IS NULL
      LIMIT 1`,
    [normalizedEmail]
  );

  const row = result.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role
  };
}

export async function issuePasswordResetToken(input: {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  cooldownMs: number;
}): Promise<IssuePasswordResetTokenResult> {
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    try {
      await lockActiveAccount(client, input.userId);
    } catch (error) {
      if (error instanceof InactiveAccountError) {
        await client.query('ROLLBACK');
        return { issued: false, reason: 'ineligible' };
      }
      throw error;
    }

    if (await hasActivePermanentBan(input.userId, client)) {
      await client.query('ROLLBACK');
      return { issued: false, reason: 'ineligible' };
    }

    if (input.cooldownMs > 0) {
      const recent = await client.query<{ id: string }>(
        `SELECT id
           FROM password_reset_tokens
          WHERE user_id = $1
            AND created_at > now() - ($2 * interval '1 millisecond')
          ORDER BY created_at DESC
          LIMIT 1`,
        [input.userId, input.cooldownMs]
      );
      if (recent.rows[0]) {
        await client.query('COMMIT');
        return { issued: false, reason: 'cooldown' };
      }
    }

    await client.query(
      `UPDATE password_reset_tokens
          SET revoked_at = now()
        WHERE user_id = $1
          AND used_at IS NULL
          AND revoked_at IS NULL`,
      [input.userId]
    );

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [input.userId, input.tokenHash, input.expiresAt]
    );

    const id = inserted.rows[0]?.id;
    if (!id) {
      throw new Error('Password reset token insert did not return an id.');
    }

    await client.query('COMMIT');
    return { issued: true, id };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function isPasswordResetTokenValid(
  tokenHash: string,
  executor: QueryExecutor = db
): Promise<boolean> {
  const result = await executor.query<{ user_id: string }>(
    `SELECT t.user_id
       FROM password_reset_tokens t
       JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1
        AND t.used_at IS NULL
        AND t.revoked_at IS NULL
        AND t.expires_at > now()
        AND u.status = 'active'
        AND u.deleted_at IS NULL
      LIMIT 1`,
    [tokenHash]
  );

  const row = result.rows[0];
  if (!row) return false;
  return !(await hasActivePermanentBan(row.user_id, executor));
}

export async function consumePasswordResetTokenAndUpdatePassword(input: {
  tokenHash: string;
  passwordHash: string;
  requestIp: string;
}): Promise<ConsumedPasswordResetResult | null> {
  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const tokenResult = await client.query<{
      id: string;
      user_id: string;
      is_usable: boolean;
    }>(
      `SELECT id,
              user_id,
              (used_at IS NULL AND revoked_at IS NULL AND expires_at > now()) AS is_usable
         FROM password_reset_tokens
        WHERE token_hash = $1
        FOR UPDATE`,
      [input.tokenHash]
    );

    const tokenRow = tokenResult.rows[0];
    if (!tokenRow || !tokenRow.is_usable) {
      await client.query('ROLLBACK');
      return null;
    }

    try {
      await lockActiveAccount(client, tokenRow.user_id);
    } catch (error) {
      if (error instanceof InactiveAccountError) {
        await client.query('ROLLBACK');
        return null;
      }
      throw error;
    }

    if (await hasActivePermanentBan(tokenRow.user_id, client)) {
      await client.query('ROLLBACK');
      return null;
    }

    const accountResult = await client.query<{
      email: string;
      display_name: string;
      role: UserRole;
    }>(
      `SELECT u.email::text AS email, p.display_name, u.role
         FROM users u
         JOIN profiles p ON p.user_id = u.id
        WHERE u.id = $1
          AND u.status = 'active'
          AND u.deleted_at IS NULL
        LIMIT 1`,
      [tokenRow.user_id]
    );

    const account = accountResult.rows[0];
    if (!account) {
      await client.query('ROLLBACK');
      return null;
    }

    const updatedUser = await client.query(
      `UPDATE users
          SET password_hash = $2,
              session_version = session_version + 1,
              updated_at = now()
        WHERE id = $1
          AND status = 'active'
          AND deleted_at IS NULL`,
      [tokenRow.user_id, input.passwordHash]
    );

    if (updatedUser.rowCount !== 1) {
      await client.query('ROLLBACK');
      return null;
    }

    await client.query(
      `UPDATE password_reset_tokens
          SET used_at = now()
        WHERE id = $1
          AND used_at IS NULL
          AND revoked_at IS NULL`,
      [tokenRow.id]
    );

    await client.query(
      `UPDATE password_reset_tokens
          SET revoked_at = now()
        WHERE user_id = $1
          AND id <> $2
          AND used_at IS NULL
          AND revoked_at IS NULL`,
      [tokenRow.user_id, tokenRow.id]
    );

    await client.query(
      `UPDATE account_deletion_permissions
          SET revoked_at = COALESCE(revoked_at, now())
        WHERE revoked_at IS NULL
          AND consumed_at IS NULL
          AND operation_id IN (
            SELECT id
              FROM account_deletion_operations
             WHERE user_id = $1
               AND status = 'not_started'
          )`,
      [tokenRow.user_id]
    );

    await client.query(
      `UPDATE notification_devices
          SET revoked_at = now()
        WHERE user_id = $1
          AND revoked_at IS NULL`,
      [tokenRow.user_id]
    );

    await recordAccountIp(tokenRow.user_id, input.requestIp, client);

    await client.query('COMMIT');

    return {
      userId: tokenRow.user_id,
      email: account.email,
      displayName: account.display_name,
      role: account.role
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function deletePasswordResetTokensForUser(
  userId: string,
  executor: QueryExecutor = db
): Promise<number> {
  const result = await executor.query(
    'DELETE FROM password_reset_tokens WHERE user_id = $1',
    [userId]
  );
  return result.rowCount ?? 0;
}

export async function deleteExpiredPasswordResetTokens(
  retentionHours = 24,
  executor: QueryExecutor = db
): Promise<number> {
  const result = await executor.query(
    `DELETE FROM password_reset_tokens
      WHERE expires_at < now() - ($1 * interval '1 hour')
         OR used_at < now() - ($1 * interval '1 hour')
         OR revoked_at < now() - ($1 * interval '1 hour')`,
    [retentionHours]
  );
  return result.rowCount ?? 0;
}
