import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/errors";
import { resolveUser } from "../middleware/auth";
import { paymentLimiter } from "../middleware/rateLimit";
import { getPool } from "../db/pool";
import { listPayments } from "../payments/repository";
import {
  cancelPayment,
  confirmPayment,
  getPaymentView,
  reportRejected,
  reportSubmitted,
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
const submittedBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "txHash must be a 32-byte hex string") });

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

router.post(
  "/:id/steps/:n/submitted",
  asyncHandler(async (req, res) => {
    const { txHash } = submittedBody.parse(req.body);
    const step = await reportSubmitted(
      req.userAddress as string,
      idParam.parse(req.params.id),
      stepParam.parse(req.params.n),
      txHash
    );
    res.json({ step });
  })
);

export default router;
