import type { Hex } from "viem";
import { publicClient, logClient } from "./client.js";
import { CHAIN_ID, network } from "./network.js";

const page = 5_000n;
const maxPages = 400n;
interface Checkpoint {
  through: bigint;
  hash: Hex;
  logs: unknown[];
}
const cache = new Map<string, Checkpoint>();
export function logRanges(
  from: bigint,
  to: bigint,
  span = page,
): Array<[bigint, bigint]> {
  if (from < 0n || to < from || span < 1n || (to - from) / span >= maxPages)
    throw new Error(
      "Log range outside bounded testnet scan; use dedicated indexed RPC/review",
    );
  const ranges: Array<[bigint, bigint]> = [];
  for (let start = from; start <= to; start += span)
    ranges.push([start, start + span - 1n < to ? start + span - 1n : to]);
  return ranges;
}
// Cache only a canonical historical prefix; always scan the new tail. A reorg
// discards the prefix. Never omit pages or return a partial result on RPC error.
export async function scanLogs<T>(
  key: string,
  from: bigint,
  to: bigint,
  query: (
    fromBlock: bigint,
    toBlock: bigint,
    client: typeof publicClient,
  ) => Promise<T[]>,
): Promise<T[]> {
  if (!network.testnet) return query(from, to, publicClient);
  if (from > to) return [];
  const fullKey = `${key}:${from}`;
  const prior = cache.get(fullKey);
  let start = from,
    logs: T[] = [];
  if (
    prior &&
    prior.through <= to &&
    (await publicClient.getBlock({ blockNumber: prior.through })).hash ===
      prior.hash
  ) {
    logs = prior.logs.slice() as T[];
    start = prior.through + 1n;
  }
  const end = await publicClient.getBlock({ blockNumber: to });
  if (!end.hash) throw new Error("Cannot identify log scan block");
  // Check independent endpoint identity and the precise pinned scan boundary.
  // Never rely on a response from a different network or a lagging/reorged node.
  if (logClient !== publicClient) {
    const [chain, primaryChain, genesis, logGenesis, boundary] =
      await Promise.all([
        logClient.getChainId(),
        publicClient.getChainId(),
        publicClient.getBlock({ blockNumber: 0n }),
        logClient.getBlock({ blockNumber: 0n }),
        logClient.getBlock({ blockNumber: to }),
      ]);
    if (
      chain !== CHAIN_ID ||
      primaryChain !== CHAIN_ID ||
      !genesis.hash ||
      genesis.hash !== logGenesis.hash
    )
      throw new Error("Log RPC chain or genesis mismatch");
    if (boundary.hash !== end.hash || boundary.number !== to)
      throw new Error(
        "Log RPC pinned block mismatch; retry after endpoints synchronize",
      );
  }
  if (start <= to)
    for (const [a, b] of logRanges(start, to)) {
      logs.push(...(await query(a, b, logClient)));
      if (logs.length > 20_000)
        throw new Error("Log scan exceeds prototype evidence limit");
    }
  if (
    start > from &&
    prior &&
    (await publicClient.getBlock({ blockNumber: prior.through })).hash !==
      prior.hash
  )
    throw new Error("Cached log prefix changed");
  if ((await publicClient.getBlock({ blockNumber: to })).hash !== end.hash)
    throw new Error("Log scan block changed");
  if (
    logClient !== publicClient &&
    (await logClient.getBlock({ blockNumber: to })).hash !== end.hash
  )
    throw new Error("Log RPC scan block changed");
  // A bounded in-memory cache; no persistent evidence is replaced.
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  cache.set(fullKey, { through: to, hash: end.hash, logs: logs.slice() });
  return logs;
}
