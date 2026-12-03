import 'dotenv/config';

import { z } from 'zod';

const developmentJwtSecret = 'development-only-secret';
const developmentPaginationCursorSecret = 'development-only-pagination-cursor-secret-replace-before-production';
const developmentPasswordResetTokenSecret = 'development-only-password-reset-token-secret-replace-before-production';
const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);
const optionalRawSecret = z.preprocess(
  (value) => (typeof value === 'string' && value === '' ? undefined : value),
  z.string().min(1).optional()
);
const publicWebUrlSchema = z.string().trim().url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === 'http:' || protocol === 'https:';
}, 'PUBLIC_WEB_URL must use http or https.').transform((value) => value.replace(/\/+$/, ''));
const journalDatabaseUrlSchema = z.string().url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === 'postgres:' || protocol === 'postgresql:';
}, 'Must be a PostgreSQL connection URL.');

const envSchema = z
  .object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  CORS_ORIGINS: z.string().default('*'),
  COOKIE_SECURE: z.enum(['true', 'false']).optional().transform((value) => (value === undefined ? undefined : value === 'true')),
  STAGING_PUBLIC_IP: z.string().ip().optional(),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(16).default(developmentJwtSecret),
  PAGINATION_CURSOR_SECRET: z
    .string()
    .min(32)
    .refine((value) => Buffer.byteLength(value, 'utf8') >= 32)
    .default(developmentPaginationCursorSecret),
  PASSWORD_RESET_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  PASSWORD_RESET_TOKEN_SECRET: z
    .string()
    .min(32)
    .refine((value) => Buffer.byteLength(value, 'utf8') >= 32)
    .default(developmentPasswordResetTokenSecret),
  PASSWORD_RESET_TOKEN_TTL_MINUTES: z.coerce.number().int().min(5).max(60).default(30),
  PUBLIC_WEB_URL: publicWebUrlSchema.default('http://localhost:5173'),
  MAIL_TRANSPORT: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.enum(['smtp', 'log', 'noop']).optional()
  ),
  SMTP_HOST: optionalNonEmptyString,
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_SECURE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  SMTP_USER: optionalNonEmptyString,
  SMTP_PASS: optionalRawSecret,
  MAIL_FROM: z.string().trim().min(3).max(320).default('Yaskapp <noreply@yaskapp.org>'),
  LEGACY_REPLIES_CURSOR_V0_EXPIRES_AT: z.string().datetime({ offset: true }).optional(),
  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  ACCOUNT_DELETION_ENABLED: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  ACCOUNT_DELETION_JOURNAL_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  ACCOUNT_DELETION_JOURNAL_DATABASE_URL: journalDatabaseUrlSchema.optional(),
  ACCOUNT_DELETION_JOURNAL_RETENTION_DATABASE_URL: journalDatabaseUrlSchema.optional(),
  ACCOUNT_DELETION_JOURNAL_ID: z.string().min(1).optional(),
  ACCOUNT_DELETION_JOURNAL_HMAC_KEY: z.string().min(32).optional(),
  FIREBASE_PROJECT_ID: z.string().min(1).optional()
  })
  .superRefine((config, context) => {
    if (
      config.ACCOUNT_DELETION_JOURNAL_ENABLED &&
      (!config.ACCOUNT_DELETION_JOURNAL_DATABASE_URL ||
       !config.ACCOUNT_DELETION_JOURNAL_ID ||
       !config.ACCOUNT_DELETION_JOURNAL_HMAC_KEY)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ACCOUNT_DELETION_ENABLED'],
        message: 'Account deletion cannot be enabled without its independent durable journal.'
      });
    }
    const journalUrls = [
      ['ACCOUNT_DELETION_JOURNAL_DATABASE_URL', config.ACCOUNT_DELETION_JOURNAL_DATABASE_URL],
      ['ACCOUNT_DELETION_JOURNAL_RETENTION_DATABASE_URL', config.ACCOUNT_DELETION_JOURNAL_RETENTION_DATABASE_URL]
    ] as const;
    for (const [key, journalUrl] of journalUrls) {
      if (!journalUrl) continue;
      try {
        const parsed = new URL(journalUrl);
        const journalHost = parsed.hostname.toLowerCase();
        const sslMode = parsed.searchParams.get('sslmode');
        const isLocalHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(journalHost);
        if (isLocalHost && config.NODE_ENV !== 'test') {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'Local account deletion journal database URLs are allowed only in test configuration.'
          });
        }
        if (config.NODE_ENV === 'production' && !isLocalHost && sslMode !== 'verify-full') {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'Production account deletion journal connections must use sslmode=verify-full.'
          });
        }
      } catch {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: 'The account deletion journal database URL is invalid.'
        });
      }
    }
    if (
      config.NODE_ENV === 'production' &&
      config.CORS_ORIGINS.split(',').some((origin) => origin.trim() === '*')
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CORS_ORIGINS'],
        message: 'Wildcard CORS_ORIGINS is not allowed in production.'
      });
    }

    const isPlaceholder = config.JWT_SECRET.includes('replace-with');

    if (
      config.NODE_ENV === 'production' &&
      (config.JWT_SECRET === developmentJwtSecret || isPlaceholder || Buffer.byteLength(config.JWT_SECRET, 'utf8') < 32)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_SECRET'],
        message: 'A real staging or production JWT_SECRET of at least 32 bytes is required.'
      });
    }
    const paginationSecretIsPlaceholder =
      config.PAGINATION_CURSOR_SECRET === developmentPaginationCursorSecret ||
      config.PAGINATION_CURSOR_SECRET.includes('replace-with');

    if (config.NODE_ENV === 'production' && paginationSecretIsPlaceholder) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PAGINATION_CURSOR_SECRET'],
        message: 'A real PAGINATION_CURSOR_SECRET is required in production.'
      });
    }

    if (config.PAGINATION_CURSOR_SECRET === config.JWT_SECRET) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PAGINATION_CURSOR_SECRET'],
        message: 'PAGINATION_CURSOR_SECRET must be independent from JWT_SECRET.'
      });
    }

    if (
      config.PASSWORD_RESET_TOKEN_SECRET === config.JWT_SECRET ||
      config.PASSWORD_RESET_TOKEN_SECRET === config.PAGINATION_CURSOR_SECRET
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PASSWORD_RESET_TOKEN_SECRET'],
        message: 'PASSWORD_RESET_TOKEN_SECRET must be independent from JWT_SECRET and PAGINATION_CURSOR_SECRET.'
      });
    }

    const passwordResetSecretIsPlaceholder =
      config.PASSWORD_RESET_TOKEN_SECRET === developmentPasswordResetTokenSecret ||
      config.PASSWORD_RESET_TOKEN_SECRET.includes('replace-with');

    if (config.NODE_ENV === 'production' && config.PASSWORD_RESET_ENABLED) {
      if (passwordResetSecretIsPlaceholder) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PASSWORD_RESET_TOKEN_SECRET'],
          message: 'A real PASSWORD_RESET_TOKEN_SECRET of at least 32 bytes is required when password reset is enabled in production.'
        });
      }

      if (config.MAIL_TRANSPORT !== 'smtp') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MAIL_TRANSPORT'],
          message: 'MAIL_TRANSPORT must be set to smtp when password reset is enabled in production.'
        });
      }

      const parsedWebUrl = new URL(config.PUBLIC_WEB_URL);
      const stagingOrigin = config.STAGING_PUBLIC_IP
        ? `http://${config.STAGING_PUBLIC_IP.includes(':') ? `[${config.STAGING_PUBLIC_IP}]` : config.STAGING_PUBLIC_IP}`
        : undefined;
      if (parsedWebUrl.protocol !== 'https:' && parsedWebUrl.origin !== stagingOrigin) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PUBLIC_WEB_URL'],
          message: 'PUBLIC_WEB_URL must use https in production.'
        });
      }
    }

    if (config.MAIL_TRANSPORT === 'smtp' && !config.SMTP_HOST) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SMTP_HOST'],
        message: 'SMTP_HOST is required when MAIL_TRANSPORT is smtp.'
      });
    }
  });

export const parseEnv = (values: NodeJS.ProcessEnv) => envSchema.parse(values);

export const env = parseEnv(process.env);
