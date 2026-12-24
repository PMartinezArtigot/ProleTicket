import { CHAIN_ID, network } from "./network.js";
import { validEffectiveGasPrice } from "./gasPricing.js";
import {
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  parseAbi,
  parseEventLogs,
} from "viem";
import type {
  Address,
  Hex,
  TransactionSerialized,
  TransactionReceipt,
  Transaction,
} from "viem";
import {
  equalHex,
  listingCall,
  listingTypedData,
  verifySellerSignature,
} from "./resaleIntents.js";
import type { ListIntent, MarketBinding } from "./resaleIntents.js";
import { RELAYER } from "./resaleDeployments.js";

export const MAX_LISTING_GAS = 1_000_000n;
export const MAX_GAS_PRICE = 100_000_000_000_000n;
export function requireListing(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}
export function bufferedListingGas(estimate: bigint) {
  const gas = (estimate * 120n + 99n) / 100n;
  requireListing(
    estimate > 0n && gas <= MAX_LISTING_GAS,
    "Listing gas estimate outside budget",
  );
  return gas;
}
export function listingRecoveryAction(
  latest: number,
  pending: number,
  nonce: number,
) {
  requireListing(
    [latest, pending, nonce].every((n) => Number.isSafeInteger(n) && n >= 0) &&
      pending >= latest,
    "Invalid RPC nonce",
  );
  return latest === nonce && pending === nonce
    ? "REBROADCAST"
    : "WAIT_OR_REVIEW";
}
export interface ListingEvidence {
  binding: MarketBinding;
  intent: ListIntent;
  signature: Hex;
  listingHash: Hex;
}
export interface SignedListingEvidence {
  signer: Address;
  nonce: string;
  transaction_hash: Hex;
  signed_transaction: TransactionSerialized;
  gas_limit: string;
  gas_price_wei: string;
}
export async function listingTransaction(
  e: ListingEvidence,
  a: SignedListingEvidence,
) {
  const { digest, signature } = await verifySellerSignature(
    listingTypedData(e.binding, e.intent),
    e.signature,
  );
  requireListing(
    equalHex(digest, e.listingHash),
    "Stored listing digest mismatch",
  );
  const call = listingCall(e.binding, e.intent, signature);
  const tx = parseTransaction(a.signed_transaction);
  requireListing(
    equalHex(a.signer, RELAYER) &&
      equalHex(keccak256(a.signed_transaction), a.transaction_hash) &&
      tx.type === "legacy" &&
      tx.chainId === CHAIN_ID &&
      Number.isSafeInteger(tx.nonce) &&
      BigInt(tx.nonce!) === BigInt(a.nonce) &&
      equalHex(tx.to, call.to) &&
      equalHex(tx.data, call.data) &&
      (tx.value ?? 0n) === 0n &&
      tx.gas === BigInt(a.gas_limit) &&
      tx.gasPrice === BigInt(a.gas_price_wei) &&
      tx.gas > 0n &&
      tx.gas <= MAX_LISTING_GAS &&
      tx.gasPrice > 0n &&
      tx.gasPrice <= MAX_GAS_PRICE &&
      equalHex(
        await recoverTransactionAddress({
          serializedTransaction: a.signed_transaction,
        }),
        RELAYER,
      ),
    "Persisted signed transaction identity mismatch",
  );
  return call;
}
const abi = parseAbi([
  "event ListingCreated(bytes32 indexed listingId,uint256 indexed tokenId,address indexed seller,uint256 priceMinor,uint256 expiresAt,uint256 nonce)",
]);
export function checkListingReceipt(
  e: ListingEvidence,
  a: SignedListingEvidence,
  tx: Transaction,
  r: TransactionReceipt,
  canonicalHash: Hex | null,
  verifiedBlock: bigint,
) {
  const call = listingCall(e.binding, e.intent, e.signature);
  requireListing(
    equalHex(r.transactionHash, a.transaction_hash) &&
      equalHex(tx.hash, a.transaction_hash) &&
      equalHex(r.from, a.signer) &&
      equalHex(tx.from, a.signer) &&
      equalHex(r.to, call.to) &&
      equalHex(tx.to, call.to) &&
      equalHex(tx.input, call.data) &&
      tx.value === 0n &&
      BigInt(tx.nonce) === BigInt(a.nonce) &&
      tx.type === "legacy" &&
      // Some local RPC versions omit chainId for legacy transactions. The exact
      // hash and EIP-155 chain ID are independently verified from durable signed bytes.
      (tx.chainId === undefined || tx.chainId === CHAIN_ID) &&
      tx.gas === BigInt(a.gas_limit) &&
      tx.gasPrice === BigInt(a.gas_price_wei) &&
      tx.blockNumber === r.blockNumber &&
      equalHex(tx.blockHash, r.blockHash) &&
      equalHex(canonicalHash, r.blockHash) &&
      r.blockNumber > verifiedBlock &&
      r.gasUsed > 0n &&
      r.gasUsed <= tx.gas &&
      validEffectiveGasPrice(network.testnet, tx.gasPrice, r.effectiveGasPrice),
    "Receipt transaction identity or gas mismatch",
  );
  if (r.status === "reverted") {
    requireListing(r.logs.length === 0, "Reverted transaction contains logs");
    return { outcome: "REVERTED", logIndex: null } as const;
  }
  requireListing(r.status === "success", "Unknown receipt outcome");
  const logs = parseEventLogs({
    abi,
    eventName: "ListingCreated",
    strict: true,
    logs: r.logs.filter((l) => equalHex(l.address, call.to)),
  });
  requireListing(
    logs.length === 1,
    "Expected exactly one ListingCreated event",
  );
  const l = logs[0],
    i = e.intent;
  requireListing(
    equalHex(l.args.listingId, e.listingHash) &&
      equalHex(l.args.seller, i.seller) &&
      l.args.tokenId === i.tokenId &&
      l.args.priceMinor === i.priceMinor &&
      l.args.expiresAt === i.expiresAt &&
      l.args.nonce === i.nonce &&
      equalHex(l.transactionHash, r.transactionHash) &&
      equalHex(l.blockHash, r.blockHash) &&
      l.blockNumber === r.blockNumber &&
      typeof l.logIndex === "number" &&
      l.logIndex >= 0 &&
      !l.removed,
    "ListingCreated evidence mismatch",
  );
  return { outcome: "CONFIRMED", logIndex: l.logIndex } as const;
}
