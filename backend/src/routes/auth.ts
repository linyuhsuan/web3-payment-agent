import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/errors";
import { authLimiter } from "../middleware/rateLimit";
import { issueNonce, verifySiwe } from "../auth/siwe";

const router = Router();
router.use(authLimiter);

router.post(
  "/nonce",
  asyncHandler(async (_req, res) => {
    const { nonce, expiresAt } = await issueNonce();
    res.json({ nonce, expiresAt });
  })
);

const verifyBody = z.object({
  message: z.string().min(1).max(4096),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, "signature must be hex"),
});

router.post(
  "/verify",
  asyncHandler(async (req, res) => {
    const body = verifyBody.parse(req.body);
    const { token, address, expiresAt } = await verifySiwe(body.message, body.signature as `0x${string}`);
    res.json({ token, address, expiresAt });
  })
);

export default router;
