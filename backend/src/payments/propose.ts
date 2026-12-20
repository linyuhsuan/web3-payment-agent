import { paymentIntentSchema, toBaseUnits, type Route } from "./intent";
import { collectResolvedRecipients, evaluatePolicy, getPolicyLimits, PolicyViolationError } from "./policy";
import { signDraft } from "./draft";

export interface ProposeIntentInput {
  chain: "ethereum" | "arbitrum" | "optimism" | "base" | "polygon";
  token: "USDT" | "ETH";
  amount: number;
  recipient: `0x${string}`;
  route: Route;
}

/**
 * 模型呼叫的 proposeIntent：把模型的「提議」轉成伺服器核准的付款草稿。
 * 模型只提供人類可讀的幾個欄位；滑點、收款人解析方式、估值等都由伺服器決定，模型無法指定。
 * 失敗（Policy 不允許）以 PolicyViolationError 回報，模型會看到原因並向使用者說明。
 */
export async function proposeIntent(
  input: ProposeIntentInput,
  ctx: { userAddress: string; messages: unknown[] }
) {
  const limits = getPolicyLimits();
  const parsed = paymentIntentSchema.safeParse({
    chain: input.chain,
    token: input.token,
    amount: toBaseUnits(input.token, input.amount),
    recipient: { address: input.recipient, source: "direct" },
    route: input.route,
    maxSlippageBps: input.route === "DIRECT" ? 0 : Math.min(300, limits.maxSlippageBps),
  });
  if (!parsed.success) {
    throw new PolicyViolationError(
      "INVALID_INTENT",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    );
  }

  const { intent, warnings } = await evaluatePolicy(
    parsed.data,
    { userAddress: ctx.userAddress, resolvedRecipients: collectResolvedRecipients(ctx.messages) },
    limits
  );
  const { draft, signature } = signDraft(ctx.userAddress, intent, warnings);

  return {
    draft,
    signature,
    summary: {
      chain: intent.chain,
      token: intent.token,
      amount: input.amount,
      recipient: intent.recipient.ensName ?? intent.recipient.address,
      route: intent.route,
      estimatedUsd: intent.estimatedUsd,
      warnings,
    },
  };
}
