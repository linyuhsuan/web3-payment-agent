import "dotenv/config";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { closePool, getPool } from "../db/pool";
import { claimSteps } from "../payments/repository";
import { runMaintenance } from "../payments/maintenance";
import { viemChainReader, type ChainReader } from "./chain";
import { processStep, type StepOutcome, type WatcherConfig } from "./process";

/**
 * Watcher：常駐程式，追蹤每個步驟在鏈上的結果。和 API 共用同一份程式碼與資料表，
 * 但是獨立的 process（npm run watcher），API 掛掉或重新部署時也不影響追蹤。
 * 可以同時跑多個：以 lease 認領工作，不需要選 leader。
 */
const env = z
  .object({
    WATCHER_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
    WATCHER_BATCH: z.coerce.number().int().positive().default(20),
    WATCHER_LEASE_MS: z.coerce.number().int().positive().default(15_000),
    WATCHER_SIGNING_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
    WATCHER_UNKNOWN_RELEASE_MS: z.coerce.number().int().positive().default(600_000),
    WATCHER_STUCK_AFTER_MS: z.coerce.number().int().positive().default(1_800_000),
    WATCHER_NONCE_LOOKBACK_BLOCKS: z.coerce.number().int().positive().default(5_000),
    // 過期、對帳單結案、完成後對帳、清理：不需要每 5 秒跑
    WATCHER_MAINTENANCE_MS: z.coerce.number().int().positive().default(60_000),
  })
  .parse(process.env);

export interface TickOptions {
  workerId: string;
  chain: ChainReader;
  config: WatcherConfig;
  batch: number;
  leaseMs: number;
  signingTimeoutMs: number;
}

/** 跑一輪：認領一批步驟，逐一處理；單一步驟出錯不影響其他步驟 */
export async function tick(opts: TickOptions): Promise<Record<string, number>> {
  const steps = await claimSteps(getPool(), {
    workerId: opts.workerId,
    limit: opts.batch,
    leaseMs: opts.leaseMs,
    signingTimeoutMs: opts.signingTimeoutMs,
  });
  const counts: Record<string, number> = {};
  for (const step of steps) {
    let outcome: StepOutcome | "error";
    try {
      outcome = await processStep(step, opts.chain, opts.config);
    } catch (e) {
      // RPC 暫時失敗等：lease 到期後下一輪會再試
      console.error(`[watcher] step ${step.id} (${step.status}) failed:`, (e as Error).message);
      outcome = "error";
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    if (outcome !== "noop" && outcome !== "error") {
      console.log(`[watcher] step ${step.id} payment ${step.paymentId} ${step.status} -> ${outcome}`);
    }
  }
  return counts;
}

async function main() {
  const workerId = `${hostname()}-${process.pid}-${randomBytes(3).toString("hex")}`;
  const opts: TickOptions = {
    workerId,
    chain: viemChainReader,
    config: {
      unknownReleaseMs: env.WATCHER_UNKNOWN_RELEASE_MS,
      stuckAfterMs: env.WATCHER_STUCK_AFTER_MS,
      nonceLookbackBlocks: env.WATCHER_NONCE_LOOKBACK_BLOCKS,
    },
    batch: env.WATCHER_BATCH,
    leaseMs: env.WATCHER_LEASE_MS,
    signingTimeoutMs: env.WATCHER_SIGNING_TIMEOUT_MS,
  };

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  console.log(`[watcher] started as ${workerId}, interval ${env.WATCHER_INTERVAL_MS}ms`);
  let lastMaintenance = 0;
  while (!stopping) {
    try {
      await tick(opts);
    } catch (e) {
      console.error("[watcher] tick failed:", (e as Error).message);
    }
    if (Date.now() - lastMaintenance >= env.WATCHER_MAINTENANCE_MS) {
      lastMaintenance = Date.now();
      try {
        const m = await runMaintenance(opts.chain);
        if (m.expired || m.resolved || m.reconciled.ok || m.reconciled.mismatched) {
          console.log(`[watcher] maintenance ${JSON.stringify(m)}`);
        }
      } catch (e) {
        console.error("[watcher] maintenance failed:", (e as Error).message);
      }
    }
    await new Promise((r) => setTimeout(r, env.WATCHER_INTERVAL_MS));
  }
  await closePool();
  console.log("[watcher] stopped");
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
