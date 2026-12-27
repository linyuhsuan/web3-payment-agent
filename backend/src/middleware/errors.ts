import type { Request, Response, NextFunction, RequestHandler } from "express";
import { ZodError } from "zod";
import { PolicyViolationError } from "../payments/policy";
import { PreflightError } from "../payments/preflight";
import {
  IdempotencyConflictError,
  InvalidTransitionError,
  NotFoundError,
  PaymentExpiredError,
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
  if (err instanceof PaymentExpiredError) return { status: 410, code: "PAYMENT_EXPIRED" };
  if (err instanceof PolicyViolationError) return { status: 422, code: err.code };
  if (err instanceof PreflightError) return { status: 422, code: err.code };
  // 資料庫唯一約束是最後防線：應用程式檢查漏掉的併發情況在這裡被擋下，轉成可理解的 409
  const pg = err as { code?: string; constraint?: string };
  if (pg.code === "23505" && pg.constraint === "uq_wallet_inflight") {
    return { status: 409, code: "WALLET_BUSY" };
  }
  if (pg.code === "23505" && pg.constraint === "uq_tx_hash") return { status: 409, code: "TX_HASH_IN_USE" };
  // 等鎖或查詢超過上限（db/pool.ts 的 SET LOCAL）：暫時性的，請客戶端稍後重試
  if (pg.code === "55P03") return { status: 503, code: "LOCK_TIMEOUT" };
  if (pg.code === "57014") return { status: 503, code: "QUERY_TIMEOUT" };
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
    const message =
      mapped.code === "WALLET_BUSY"
        ? "Another payment from this wallet on this chain is waiting for a signature; finish or resolve it first"
        : mapped.code === "TX_HASH_IN_USE"
          ? "This transaction hash is already recorded for another step"
          : mapped.code === "LOCK_TIMEOUT" || mapped.code === "QUERY_TIMEOUT"
            ? "The server is busy with this payment; please retry shortly"
            : (err as Error).message;
    res.status(mapped.status).json({ error: message, code: mapped.code });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
}
