import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';

import { generateApiRequestId, safeRequestSerializer } from './observability/pagination-logging.js';
import { env } from './config/env.js';
import { rateLimit } from './config/rate-limit.js';
import { registerAuthRoutes } from './modules/auth/auth.routes.js';
import { registerPasswordResetRoutes, type PasswordResetRouteOptions } from './modules/auth/password-reset.routes.js';
import { registerAccountDeletionRoutes, type AccountDeletionJournalRouteOverrides } from './modules/account-deletion/account-deletion.routes.js';
import { getCurrentUser } from './modules/auth/auth.utils.js';
import { registerAdminRoutes } from './modules/admin/admin.routes.js';
import { registerDeletedAccountArchiveRoutes } from './modules/admin/admin.archive.routes.js';
import {
  enforcePlatformIpBan,
  invalidatePlatformIpBanCache
} from './modules/account-deletion/account-deletion.ip.js';
import {
  buildAdminFailureLog,
  isAdminFailureRequest
} from './modules/admin/admin-request-logging.js';
import { registerHealthRoutes } from './modules/health/health.routes.js';
import { registerModerationRoutes } from './modules/moderation/moderation.routes.js';
import { registerNotificationRoutes } from './modules/notifications/notifications.routes.js';
import { registerPollRoutes } from './modules/polls/polls.routes.js';
import { registerPollImageRoutes } from './modules/polls/poll-image.routes.js';
import { registerProfileRoutes } from './modules/profiles/profiles.routes.js';
import { registerSearchRoutes } from './modules/search/search.routes.js';
import { registerRealtimeRoutes } from './realtime/realtime.routes.js';
import { parseCookieHeader } from './modules/auth/auth.cookies.js';
import { realtimeBus } from './realtime/realtime.bus.js';
import { broadcastPollVoteUpdated, sendToUser } from './realtime/realtime.hub.js';
import { disconnectUser } from './realtime/realtime.hub.js';
import { dispatchPendingDeletionEvents } from './modules/account-deletion/account-deletion.events.js';
import { refreshNotificationCreatedEvent } from './modules/notifications/notifications.events.js';
import { countUnreadNotifications, getNotificationForRecipient } from './modules/notifications/notifications.repository.js';

export function buildApp(options: {
  accountDeletionJournal?: AccountDeletionJournalRouteOverrides;
  passwordReset?: PasswordResetRouteOptions;
} = {}) {
  let realtimeRetryTimer: ReturnType<typeof setInterval> | undefined;
  let deletionEventsTimer: ReturnType<typeof setInterval> | undefined;
  const app = Fastify({
    trustProxy: ['loopback', 'linklocal', 'uniquelocal'],
    requestIdHeader: false,
    genReqId: generateApiRequestId,
    logger:
      env.NODE_ENV !== 'test'
        ? {
            serializers: { req: safeRequestSerializer },
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                'req.body.password',
                'req.body.newPassword',
                'req.body.deletionToken',
                'req.body.statusToken',
                'req.body.resetToken',
                'req.body.accessToken',
                'req.body.refreshToken',
                'req.body.token',
                'req.body.code',
                'password',
                'newPassword',
                'deletionToken',
                'statusToken',
                'resetToken',
                'accessToken',
                'refreshToken',
                'JWT_SECRET',
                'PASSWORD_RESET_TOKEN_SECRET',
                'SMTP_PASS',
                'S3_SECRET_ACCESS_KEY',
                'MINIO_ROOT_PASSWORD'
              ],
              censor: '[REDACTED]'
            }
          }
        : false
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.status(404).send({
      error: 'not_found',
      message: 'Route was not found.'
    });
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof app.multipartErrors.RequestFileTooLargeError) {
      return reply.status(400).send({
        error: 'file_too_large',
        message: 'Uploaded file must be 5 MB or smaller.'
      });
    }

    const errorStatusCode =
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number'
        ? error.statusCode
        : undefined;
    const statusCode = errorStatusCode && errorStatusCode >= 400 ? errorStatusCode : 500;

    if (statusCode >= 500) {
      request.log.error({ err: error }, 'Unhandled request error');

      return reply.status(500).send({
        error: 'internal_server_error',
        message: 'An unexpected error occurred.'
      });
    }

    if (statusCode === 404) {
      return reply.status(404).send({
        error: 'not_found',
        message: 'Route was not found.'
      });
    }

    if (statusCode === 400) {
      return reply.status(400).send({
        error: 'validation_error',
        message: 'Request input is invalid.'
      });
    }

    return reply.status(statusCode).send({
      error: 'request_error',
      message: 'The request could not be processed.'
    });
  });

  const stagingOrigin = env.STAGING_PUBLIC_IP
    ? `http://${env.STAGING_PUBLIC_IP.includes(':') ? `[${env.STAGING_PUBLIC_IP}]` : env.STAGING_PUBLIC_IP}`
    : undefined;
  const corsOrigins = env.CORS_ORIGINS === '*'
    ? [
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        ...(stagingOrigin ? [stagingOrigin] : [])
      ]
    : [
        ...env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean),
        ...(stagingOrigin ? [stagingOrigin] : [])
      ];

  app.register(cors, {
    origin: corsOrigins,
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Auth-Mode',
      'X-Request-ID',
      'X-Pagination-Page',
      'X-Pagination-Action',
      'Idempotency-Key',
    ],
    exposedHeaders: ['X-Request-ID'],
  });

  app.register(multipart, {
    limits: {
      files: 1,
      fileSize: 5 * 1024 * 1024
    }
  });

  app.register(jwt, {
    secret: env.JWT_SECRET,
    cookie: {
      cookieName: 'yaskapp_session',
      signed: false
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    request.cookies = parseCookieHeader(request.headers.cookie);
    reply.header('x-request-id', request.id);
  });

  app.decorateRequest('getCurrentUser', function () {
    return getCurrentUser(this);
  });

  app.register(websocket, {
    options: {
      maxPayload: 1024
    }
  });

  app.addHook(
    'onRequest',
    rateLimit({
      keyPrefix: 'api',
      limit: 120,
      windowMs: 60_000,
      skip: (request) => request.url.split('?', 1)[0] === '/health'
    })
  );

  app.addHook('onRequest', enforcePlatformIpBan);

  app.addHook('onResponse', (request, reply, done) => {
    if (isAdminFailureRequest(request.url, reply.statusCode)) {
      const logEntry = buildAdminFailureLog({
        requestId: request.id,
        method: request.method,
        route: request.routeOptions.url ?? request.url.split('?', 1)[0],
        statusCode: reply.statusCode,
        actorUserId: request.user?.sub
      });

      if (reply.statusCode >= 500) {
        request.log.error(logEntry, 'Admin request failed');
      } else {
        request.log.warn(logEntry, 'Admin request failed');
      }
    }

    done();
  });

  registerAuthRoutes(app);
  registerPasswordResetRoutes(app, options.passwordReset);
  registerAccountDeletionRoutes(app, options.accountDeletionJournal);
  registerAdminRoutes(app);
  registerDeletedAccountArchiveRoutes(app);
  registerHealthRoutes(app);
  registerModerationRoutes(app);
  registerNotificationRoutes(app);
  registerPollRoutes(app);
  registerPollImageRoutes(app);
  registerProfileRoutes(app);
  registerSearchRoutes(app);
  registerRealtimeRoutes(app);

  app.addHook('onReady', async () => {
    const receiveRealtimeMessage = ({ recipientUserId, event }: { recipientUserId: string; event: import('./realtime/realtime.bus.js').RealtimeBusEvent }) => {
      if (recipientUserId === '*') {
        if (event.type === 'poll.vote.updated') broadcastPollVoteUpdated(event.payload);
        if (event.type === 'ip_ban.changed') invalidatePlatformIpBanCache();
        return;
      }
      if (event.type === 'account.deleted') {
        disconnectUser(event.payload.userId, 'account_deleted', event);
        return;
      }
      if (event.type === 'session.revoked') {
        disconnectUser(event.payload.userId, 'session_revoked');
        return;
      }
      if (event.type === 'ip_ban.changed') {
        return;
      }
      if (event.type === 'notification.created') {
        void refreshNotificationCreatedEvent(recipientUserId, event, {
          getNotification: getNotificationForRecipient,
          countUnread: countUnreadNotifications
        }).then((currentEvent) => {
          if (currentEvent) return sendToUser(recipientUserId, currentEvent);
        }).catch((error) => {
          app.log.warn({ err: error }, 'Failed to refresh realtime notification event');
        });
        return;
      }
      void sendToUser(recipientUserId, event)?.catch((error) => {
        app.log.warn({ err: error }, 'Failed to deliver realtime event to user');
      });
    };

    const startRealtimeBus = () =>
      realtimeBus.start(receiveRealtimeMessage).then(
        () => {
          if (realtimeRetryTimer) {
            clearInterval(realtimeRetryTimer);
            realtimeRetryTimer = undefined;
          }
        },
        (error) => {
          app.log.warn({ err: error }, 'Realtime bus failed to start; will retry');
        }
      );

    void startRealtimeBus();
    realtimeRetryTimer = setInterval(() => {
      void startRealtimeBus();
    }, 1_000);
    realtimeRetryTimer.unref?.();
    deletionEventsTimer = setInterval(() => {
      void dispatchPendingDeletionEvents().catch((error) => {
        app.log.warn({ err: error }, 'Failed to dispatch pending account deletion events');
      });
    }, 1_000);
    deletionEventsTimer.unref?.();
  });
  app.addHook('onClose', async () => {
    if (realtimeRetryTimer) clearInterval(realtimeRetryTimer);
    if (deletionEventsTimer) clearInterval(deletionEventsTimer);
    await realtimeBus.close();
  });

  return app;
}
