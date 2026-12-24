import { keccak256, parseTransaction, recoverTransactionAddress } from "viem";
import type { Address, Hash, TransactionSerialized } from "viem";
import { broadcastClient, publicClient } from "./client.js";
import { CHAIN_ID, network, requireBroadcast } from "./network.js";

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Verify independently selected endpoints before a testnet broadcast. Compare at
// the older head because Arbitrum advances between simultaneous RPC requests.
async function assertBroadcastNetwork() {
  const clients =
    broadcastClient === publicClient
      ? [publicClient]
      : [publicClient, broadcastClient];
  const reports = await Promise.all(
    clients.map(async (client) => {
      const [chain, genesis, head] = await Promise.all([
        client.getChainId(),
        client.getBlock({ blockNumber: 0n }),
        client.getBlock({ blockTag: "latest" }),
      ]);
      const now = BigInt(Math.floor(Date.now() / 1000));
      ensure(chain === CHAIN_ID, "Broadcast RPC chain mismatch");
      ensure(
        genesis.hash &&
          head.hash &&
          head.number !== null &&
          head.timestamp >= now - 120n &&
          head.timestamp <= now + 120n,
        "Broadcast RPC head unavailable or stale",
      );
      return { client, genesis, head };
    }),
  );
  const first = reports[0]!;
  // Arbitrum Sepolia genesis observed during deployment, pinned independently
  // of the provider configuration. Local Hardhat never uses this check.
  ensure(
    first.genesis.hash?.toLowerCase() ===
      "0x77194da4010e549a7028a9c3c51c3e277823be6ac7d138d0bb8a70197b5c004c",
    "Broadcast RPC genesis mismatch",
  );
  for (const report of reports.slice(1)) {
    ensure(
      report.genesis.hash === first.genesis.hash,
      "Broadcast RPC genesis mismatch",
    );
    const number =
      report.head.number! < first.head.number!
        ? report.head.number!
        : first.head.number!;
    const [a, b] = await Promise.all(
      [first, report].map((r) =>
        r.head.number === number
          ? r.head
          : r.client.getBlock({ blockNumber: number }),
      ),
    );
    ensure(
      a.number === number && b.number === number && a.hash && a.hash === b.hash,
      "Broadcast RPC canonical block mismatch",
    );
  }
}

export async function assertBroadcastNonce(
  address: Address,
  expectedNonce?: number,
) {
  const clients =
    broadcastClient === publicClient
      ? [publicClient]
      : [publicClient, broadcastClient];
  const counts = await Promise.all(
    clients.map(async (client) =>
      Promise.all([
        client.getTransactionCount({ address, blockTag: "latest" }),
        client.getTransactionCount({ address, blockTag: "pending" }),
      ]),
    ),
  );
  const nonce = counts[0]![0];
  ensure(
    counts.every(([latest, pending]) => latest === nonce && pending === nonce),
    "Broadcast RPC nonce disagreement or unresolved pending transaction; inspect explorer",
  );
  ensure(
    expectedNonce === undefined || nonce === expectedNonce,
    "Signed transaction nonce changed; inspect explorer",
  );
  return nonce;
}

// Callers already persist and verify signed intent for relayed operations.
// No automatic fallback/re-signing if the chosen endpoint times out.
export async function sendSignedTransaction(args: {
  serializedTransaction: TransactionSerialized;
}) {
  if (!network.testnet) return publicClient.sendRawTransaction(args);
  requireBroadcast();
  const raw = args.serializedTransaction;
  const parsed = parseTransaction(raw);
  ensure(
    parsed.chainId === CHAIN_ID && Number.isSafeInteger(parsed.nonce),
    "Signed transaction chain or nonce mismatch",
  );
  const sender = await recoverTransactionAddress({
    serializedTransaction: raw,
  });
  ensure(
    Object.values(network.accounts).some(
      (a) => a.toLowerCase() === sender.toLowerCase(),
    ),
    "Signed transaction sender is not a dedicated testnet account",
  );
  await assertBroadcastNetwork();
  await assertBroadcastNonce(sender, parsed.nonce);
  const expected = keccak256(raw);
  // Public hash, not the signed bytes, key or RPC URL.
  console.log(`[Testnet broadcast] Expected transaction hash: ${expected}`);
const hash = await broadcastClient.sendRawTransaction(args)
  .catch((error) => {
    const details = String(
      error?.details ?? error?.shortMessage ?? "Unknown"
    )
      .replace(/https?:\/\/\S+/gi, "[REDACTED URL]")
      .replace(/0x[0-9a-f]{41,}/gi, "[REDACTED HEX]")
      .replace(/[A-Za-z0-9_-]{32,}/g, "[REDACTED TOKEN]");

    console.error("[Broadcast] RPC code:", error?.code);
    console.error("[Broadcast] Rejection reason:", details);

    throw error;
  });
  ensure(
    hash.toLowerCase() === expected.toLowerCase(),
    "Broadcast returned unexpected transaction hash",
  );
  return hash;
}

export async function waitForOperationalReceipt(args: {
  hash: Hash;
  timeout: number;
}) {
  if (!network.testnet) return publicClient.waitForTransactionReceipt(args);
  const receipt = await broadcastClient.waitForTransactionReceipt({
    ...args,
    timeout: Math.max(args.timeout, 180000),
    confirmations: 1,
    checkReplacement: false,
  });
  ensure(
    receipt.transactionHash.toLowerCase() === args.hash.toLowerCase(),
    "Receipt transaction hash mismatch",
  );
  // Do not accept evidence solely from the submission provider.
  const primary =
    broadcastClient === publicClient
      ? receipt
      : await publicClient.waitForTransactionReceipt({
          hash: args.hash,
          timeout: 60000,
          confirmations: 1,
          checkReplacement: false,
        });
  ensure(
    primary.transactionHash === receipt.transactionHash &&
      primary.blockHash === receipt.blockHash &&
      primary.blockNumber === receipt.blockNumber &&
      primary.status === receipt.status,
    "Broadcast receipt does not match canonical provider",
  );
  const block = await publicClient.getBlock({
    blockNumber: primary.blockNumber,
  });
  ensure(
    block.hash === primary.blockHash,
    "Broadcast receipt block is no longer canonical",
  );
  return primary;
}
