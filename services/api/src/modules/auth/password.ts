import bcrypt from 'bcryptjs';
import { z } from 'zod';

const passwordSaltRounds = 12;
export const maxBcryptBytes = 72;

export const newPasswordSchema = z.string().min(8).max(128).refine(
  (value) => Buffer.byteLength(value, 'utf8') <= maxBcryptBytes,
  'Password must be 72 UTF-8 bytes or fewer.'
);

export const loginPasswordSchema = z.string().min(1).max(128).refine(
  (value) => Buffer.byteLength(value, 'utf8') <= maxBcryptBytes,
  'Password must be 72 UTF-8 bytes or fewer.'
);

export async function hashPassword(password: string) {
  return bcrypt.hash(password, passwordSaltRounds);
}

export async function verifyPassword(password: string, passwordHash: string) {
  return bcrypt.compare(password, passwordHash);
}
