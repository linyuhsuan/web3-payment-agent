import type { Request, Response, NextFunction, RequestHandler } from "express";
import { ZodError } from "zod";
import { PolicyViolationError } from "../payments/policy";
import { PreflightError } from "../payments/preflight";
import {
  IdempotencyConflictError,
  InvalidTransitionError,
  NotFoundError,
  PaymentNotActiveError,
  StaleStateError,
  StepOrderError,
} from "../payments/states";

function mapDomainError(err: unknown): { status: number; code: string } | null {
  if (err instanceof NotFoundError) return { status: 404, code: "NOT_FOUND" };
  if (err instanceof IdempotencyConflictError) return { status: 422, code: "IDEMPOTENCY_KEY_REUSED" };
  if (err instanceof StaleStateError) return { status: 409, code: "STALE_STATE" };
  if (err instanceof InvalidTransitionError) return { status: 409, code: "INVALID_TRANSITION" };
  if (err instanceof StepOrderError) return { status: 409, code: "STEP_ORDER" };
  if (err instanceof PaymentNotActiveError) return { status: 409, code: "PAYMENT_NOT_ACTIVE" };
  if (err instanceof PolicyViolationError) return { status: 422, code: err.code };
  if (err instanceof PreflightError) return { status: 422, code: err.code };
  return null;
}

export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string
  ) {
    super(message);
  }
}

export function asyncHandler(fn: RequestHandler): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function errorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
) {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: "Invalid request",
      issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
    return;
  }
  const mapped = mapDomainError(err);
  if (mapped) {
    res.status(mapped.status).json({ error: (err as Error).message, code: mapped.code });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
}
