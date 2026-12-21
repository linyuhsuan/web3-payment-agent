import { Router } from "express";
import { deleteSession } from "../agent/sessions";
import { asyncHandler } from "../middleware/errors";
import { resolveUser } from "../middleware/auth";

const router = Router();

// 新：身分取自 token，不接受路徑上的地址
router.delete(
  "/",
  asyncHandler(async (req, res) => {
    const address = await resolveUser(req);
    await deleteSession(address);
    res.json({ ok: true });
  })
);

// 舊路徑（前端尚未改版期間保留）：路徑上的地址必須與已驗證的身分一致。
// AUTH_ENFORCED 開啟後，沒有 token 的請求會被 401 擋下，不能再刪別人的 session。
router.delete(
  "/:walletAddress",
  asyncHandler(async (req, res) => {
    const address = await resolveUser(req, req.params.walletAddress);
    await deleteSession(address);
    res.json({ ok: true });
  })
);

export default router;
