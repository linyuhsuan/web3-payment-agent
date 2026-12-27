import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { runPlanner } from "../agent/planner";
import { getSession, setSession } from "../agent/sessions";
import { asyncHandler } from "../middleware/errors";
import { resolveUser } from "../middleware/auth";
import { agentLimiter } from "../middleware/rateLimit";

const router = Router();
const PLANNER_TIMEOUT_MS = 120_000;

const bodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  // 過渡期：AUTH_ENFORCED 未開且沒有 token 時，才會用到這個欄位
  walletAddress: z.string().optional(),
  // 前端每則訊息產生一次、網路重送時沿用：同一則訊息重送不會多出一筆付款提議
  messageId: z.string().uuid().optional(),
});

// SSE route — error middleware cannot set headers after stream opens,
// so validation and authentication errors are returned as JSON before the stream starts.
router.post(
  "/",
  // 1) 驗證請求內容與身分（身分以 token 為準；請求裡的 walletAddress 與 token 不符會被拒絕）
  asyncHandler(async (req, res, next) => {
    const { message, walletAddress, messageId } = bodySchema.parse(req.body);
    await resolveUser(req, walletAddress);
    res.locals.message = message;
    // 沒帶就在這次請求產生：擋得住模型在同一輪重試，擋不住前端重送
    res.locals.messageId = messageId ?? randomUUID();
    next();
  }),
  // 2) 依已驗證的地址限流（LLM 呼叫有成本）
  agentLimiter,
  // 3) 開始串流
  asyncHandler(async (req, res) => {
    await handle(req.userAddress as string, res.locals.message as string, res.locals.messageId as string, res);
  })
);

async function handle(address: string, message: string, messageId: string, res: import("express").Response) {
  const session = await getSession(address);
  session.lastAccess = Date.now();

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const keepalive = setInterval(() => res.write(": keepalive\n\n"), 15000);

  try {
    const initialMessages = [
      ...session.messages,
      { role: "user" as const, parts: [{ text: message }] },
    ];

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Request timed out after 2 minutes")), PLANNER_TIMEOUT_MS)
    );

    const updatedMessages = await Promise.race([
      runPlanner(initialMessages, address as `0x${string}`, (event) => send(event.type, event), { messageId }),
      timeout,
    ]);

    session.messages = updatedMessages;
    await setSession(address, session);
  } catch (err) {
    console.error("[/api/agent]", err);
    send("error", {
      type: "error",
      code: "PLANNER_FAILED",
      message: err instanceof Error ? err.message : "Unknown planner error",
    });
  } finally {
    clearInterval(keepalive);
    res.end();
  }
}

export default router;
