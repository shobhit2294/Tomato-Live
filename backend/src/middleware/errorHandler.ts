import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

/**
 * Application error serialized into Tomato's consistent API error format.
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorResponse(code: string, message: string, details?: unknown) {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {})
    }
  };
}

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json(formatErrorResponse('NOT_FOUND', 'Route not found'));
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) {
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json(formatErrorResponse(err.code, err.message, err.details));
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json(
      formatErrorResponse('VALIDATION_ERROR', 'Invalid request payload', {
        issues: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          code: issue.code
        }))
      })
    );
    return;
  }

  if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
    res.status(400).json(formatErrorResponse('INVALID_JSON', 'Malformed JSON request body'));
    return;
  }

  const message = err instanceof Error ? err.message : 'Unexpected server error';
  console.error('[errorHandler]', err);
  res.status(500).json(formatErrorResponse('INTERNAL_ERROR', message));
}
