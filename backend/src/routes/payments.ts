import { Router } from "express";
import { z } from "zod";
import { asyncHandler, AppError } from "../middleware/errors";
import { resolveUser } from "../middleware/auth";
import { paymentLimiter } from "../middleware/rateLimit";
import { getPool } from "../db/pool";
import { listPayments } from "../payments/repository";
import {
  cancelPayment,
  confirmPayment,
  createPaymentFromDraft,
  getPaymentView,
  reportRejected,
  startSigning,
} from "../payments/orchestrator";

const router = Router();

// 支付一律需要登入，不受 AUTH_ENFORCED 影響（這裡沒有舊流程要相容）
router.use(
  asyncHandler(async (req, _res, next) => {
    await resolveUser(req);
    next();
  })
);
router.use(paymentLimiter);

const idParam = z.string().uuid();
const stepParam = z.coerce.number().int().min(0).max(20);

const createBody = z.object({ draft: z.unknown(), signature: z.string() });

router.post(
  "/",
  asyncHandler(async (req, res) => {
    const key = req.header("Idempotency-Key");
    if (!key || key.length < 8 || key.length > 128) {
      throw new AppError(400, "Idempotency-Key header (8-128 characters) is required");
    }
    const body = createBody.parse(req.body);
    const { payment, created } = await createPaymentFromDraft(req.userAddress as string, key, body.draft, body.signature);
    res.status(created ? 201 : 200).json({ payment });
  })
);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const limit = z.coerce.number().int().min(1).max(100).default(20).parse(req.query.limit);
    const payments = await listPayments(getPool(), req.userAddress as string, limit);
    res.json({ payments });
  })
);

router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    res.json(await getPaymentView(req.userAddress as string, idParam.parse(req.params.id)));
  })
);

router.post(
  "/:id/confirm",
  asyncHandler(async (req, res) => {
    res.json(await confirmPayment(req.userAddress as string, idParam.parse(req.params.id)));
  })
);

router.post(
  "/:id/cancel",
  asyncHandler(async (req, res) => {
    res.json(await cancelPayment(req.userAddress as string, idParam.parse(req.params.id)));
  })
);

router.post(
  "/:id/steps/:n/signing",
  asyncHandler(async (req, res) => {
    res.json(
      await startSigning(req.userAddress as string, idParam.parse(req.params.id), stepParam.parse(req.params.n))
    );
  })
);

router.post(
  "/:id/steps/:n/rejected",
  asyncHandler(async (req, res) => {
    const step = await reportRejected(req.userAddress as string, idParam.parse(req.params.id), stepParam.parse(req.params.n));
    res.json({ step });
  })
);

export default router;
