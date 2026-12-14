import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, type ErrorCode } from '../lib/errors.js';

type ErrorBody = {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
    requestId: string;
  };
};

function hasStatusCode(err: unknown): err is Error & { statusCode: number } {
  return err instanceof Error && typeof (err as { statusCode?: unknown }).statusCode === 'number';
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, request, reply) => {
    let statusCode = 500;
    let code: ErrorCode = 'INTERNAL_ERROR';
    let message = 'Something went wrong';
    let details: Record<string, unknown> | undefined;

    if (err instanceof AppError) {
      statusCode = err.statusCode;
      code = err.code;
      message = err.message;
      details = err.details;
    } else if (err instanceof z.ZodError) {
      statusCode = 400;
      code = 'VALIDATION_ERROR';
      message = 'Request validation failed';
      details = { fields: z.flattenError(err).fieldErrors };
    } else if (hasStatusCode(err) && err.statusCode >= 400 && err.statusCode < 500) {
      statusCode = err.statusCode;
      code = 'BAD_REQUEST';
      message = err.message;
    }

    if (statusCode >= 500) {
      request.log.error({ err }, 'unhandled error');
    } else {
      request.log.info({ code, statusCode }, 'request rejected');
    }

    const body: ErrorBody = {
      error: { code, message, ...(details && { details }), requestId: request.id },
    };
    return reply.code(statusCode).send(body);
  });

  app.setNotFoundHandler((request, reply) => {
    const body: ErrorBody = {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
        requestId: request.id,
      },
    };
    return reply.code(404).send(body);
  });
}
