import { TransactionNotFoundError, TransactionReceiptNotFoundError, type Hash } from "viem";
import { CHAIN_IDS, getClient } from "../web3/providers";
import type { SupportedChain } from "../web3/constants";

/**
 * Watcher 需要的鏈上讀取，抽成介面：正式環境用 viem，驗證腳本用假的鏈。
 * 所有方法都以 chainId 區分鏈；找不到時回 null，不丟例外。
 */
export interface ChainTx {
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value: bigint;
  nonce: number;
  chainId?: number;
}

export interface ChainLog {
  address: string;
  topics: string[];
  data: string;
}

export interface ChainReceipt {
  status: "success" | "reverted";
  blockNumber: bigint;
  blockHash: string;
  /** 定時對帳用：看 ERC-20 Transfer 事件確認收款人實際收到多少 */
  logs?: ChainLog[];
}

export interface ChainReader {
  getReceipt(chainId: number, hash: string): Promise<ChainReceipt | null>;
  getTransaction(chainId: number, hash: string): Promise<ChainTx | null>;
  /** at：'latest'、'pending' 或某個區塊高度（查歷史 nonce 需要 archive 節點，Alchemy 有） */
  getTransactionCount(chainId: number, address: string, at: "latest" | "pending" | bigint): Promise<number>;
  getBlockNumber(chainId: number): Promise<bigint>;
  /** 鏈回報的 finalized 區塊高度；各鏈的 finality 規則不同，交給節點判斷，不自己數確認數 */
  getFinalizedBlockNumber(chainId: number): Promise<bigint>;
  getBlockTransactions(chainId: number, blockNumber: bigint): Promise<ChainTx[]>;
  /** 某個區塊時的原生幣餘額（定時對帳確認收款人收到 ETH；需要 archive 節點） */
  getBalance(chainId: number, address: string, blockNumber: bigint): Promise<bigint>;
}

function chainName(chainId: number): SupportedChain {
  const name = (Object.keys(CHAIN_IDS) as SupportedChain[]).find((k) => CHAIN_IDS[k] === chainId);
  if (!name) throw new Error(`Unsupported chainId ${chainId}`);
  return name;
}

function toChainTx(t: {
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value: bigint;
  nonce: number;
  chainId?: number;
}): ChainTx {
  return { hash: t.hash, from: t.from, to: t.to, input: t.input, value: t.value, nonce: t.nonce, chainId: t.chainId };
}

export const viemChainReader: ChainReader = {
  async getReceipt(chainId, hash) {
    try {
      const r = await getClient(chainName(chainId)).getTransactionReceipt({ hash: hash as Hash });
      return {
        status: r.status,
        blockNumber: r.blockNumber,
        blockHash: r.blockHash,
        logs: r.logs.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data })),
      };
    } catch (e) {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    }
  },

  async getTransaction(chainId, hash) {
    try {
      return toChainTx(await getClient(chainName(chainId)).getTransaction({ hash: hash as Hash }));
    } catch (e) {
      if (e instanceof TransactionNotFoundError) return null;
      throw e;
    }
  },

  async getTransactionCount(chainId, address, at) {
    const client = getClient(chainName(chainId));
    const addr = address as `0x${string}`;
    return typeof at === "bigint"
      ? client.getTransactionCount({ address: addr, blockNumber: at })
      : client.getTransactionCount({ address: addr, blockTag: at });
  },

  async getBlockNumber(chainId) {
    // viem 預設快取 4 秒：reorg 讓鏈變短，或交易剛上鏈時，舊的高度會讓確認數算成 0 或負數
    return getClient(chainName(chainId)).getBlockNumber({ cacheTime: 0 });
  },

  async getFinalizedBlockNumber(chainId) {
    const block = await getClient(chainName(chainId)).getBlock({ blockTag: "finalized" });
    return block.number;
  },

  async getBalance(chainId, address, blockNumber) {
    return getClient(chainName(chainId)).getBalance({ address: address as `0x${string}`, blockNumber });
  },

  async getBlockTransactions(chainId, blockNumber) {
    const block = await getClient(chainName(chainId)).getBlock({ blockNumber, includeTransactions: true });
    return block.transactions.map((t) => toChainTx(t));
  },
};
