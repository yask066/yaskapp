import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { env } from '../../config/env.js';
import { rateLimit } from '../../config/rate-limit.js';
import { clearSessionCookie } from './auth.routes.js';
import { newPasswordSchema } from './password.js';
import {
  InvalidPasswordResetTokenError,
  confirmPasswordReset,
  requestPasswordReset,
  validatePasswordResetToken,
  type PasswordResetServiceOptions
} from './password-reset.service.js';

export type PasswordResetRouteOptions = Omit<PasswordResetServiceOptions, 'logger'> & {
  enabled?: boolean;
};

const requestResetSchema = z.object({
  email: z.string().trim().email().max(320)
}).strict();

const tokenSchema = z.string().trim().min(20).max(256);

const validateResetSchema = z.object({
  token: tokenSchema
}).strict();

const confirmResetSchema = z.object({
  token: tokenSchema,
  newPassword: newPasswordSchema
}).strict();

function validationError(reply: FastifyReply, error: z.ZodError) {
  return reply.status(400).send({
    error: 'validation_error',
    message: 'Request body is invalid.',
    details: error.flatten().fieldErrors
  });
}

function disabledError(reply: FastifyReply) {
  return reply.status(503).send({
    error: 'password_reset_disabled',
    message: 'Password recovery is temporarily unavailable.'
  });
}

function invalidTokenError(reply: FastifyReply, message?: string) {
  return reply.status(400).send({
    error: 'invalid_or_expired_token',
    message: message ?? 'This password reset link is invalid or has expired.'
  });
}

export function registerPasswordResetRoutes(
  app: FastifyInstance,
  options: PasswordResetRouteOptions = {}
) {
  const isEnabled = () => options.enabled ?? env.PASSWORD_RESET_ENABLED;

  app.post(
    '/auth/password-reset/request',
    {
      preHandler: rateLimit({
        keyPrefix: 'auth-password-reset-request-ip',
        limit: 5,
        windowMs: 15 * 60_000,
        fallbackToMemory: true
      })
    },
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!isEnabled()) {
        return disabledError(reply);
      }

      const parsed = requestResetSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationError(reply, parsed.error);
      }

      const result = await requestPasswordReset(
        { email: parsed.data.email, requestId: request.id },
        { ...options, logger: request.log }
      );
      return reply.status(202).send(result);
    }
  );

  app.post(
    '/auth/password-reset/validate',
    {
      preHandler: rateLimit({
        keyPrefix: 'auth-password-reset-validate-ip',
        limit: 10,
        windowMs: 15 * 60_000,
        fallbackToMemory: true
      })
    },
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!isEnabled()) {
        return disabledError(reply);
      }

      const parsed = validateResetSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationError(reply, parsed.error);
      }

      try {
        const result = await validatePasswordResetToken(
          { token: parsed.data.token },
          { ...options, logger: request.log }
        );
        return reply.status(200).send(result);
      } catch (error) {
        if (error instanceof InvalidPasswordResetTokenError) {
          return invalidTokenError(reply, error.message);
        }
        throw error;
      }
    }
  );

  app.post(
    '/auth/password-reset/confirm',
    {
      preHandler: rateLimit({
        keyPrefix: 'auth-password-reset-confirm-ip',
        limit: 10,
        windowMs: 15 * 60_000,
        fallbackToMemory: true
      })
    },
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!isEnabled()) {
        return disabledError(reply);
      }

      const parsed = confirmResetSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationError(reply, parsed.error);
      }

      try {
        const result = await confirmPasswordReset(
          {
            token: parsed.data.token,
            newPassword: parsed.data.newPassword,
            requestIp: request.ip,
            requestId: request.id
          },
          { ...options, logger: request.log }
        );
        clearSessionCookie(request, reply);
        return reply.status(200).send(result);
      } catch (error) {
        if (error instanceof InvalidPasswordResetTokenError) {
          return invalidTokenError(reply, error.message);
        }
        throw error;
      }
    }
  );
}
