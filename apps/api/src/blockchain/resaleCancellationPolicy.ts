import { CHAIN_ID, network } from "./network.js";
import { validEffectiveGasPrice } from "./gasPricing.js";
import {
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  parseAbi,
  parseEventLogs,
} from "viem";
import type { Address, Hex, Transaction, TransactionReceipt } from "viem";
import {
  cancellationCall,
  cancellationTypedData,
  equalHex,
  verifySellerSignature,
} from "./resaleIntents.js";
import type { CancelIntent, MarketBinding } from "./resaleIntents.js";
import { RELAYER } from "./resaleDeployments.js";
import { MAX_GAS_PRICE, requireListing } from "./resaleListingPolicy.js";
import type { SignedListingEvidence } from "./resaleListingPolicy.js";
import { CANCELLATION_GAS_BUDGET } from "../services/resaleCancellationPolicy.js";

export interface CancellationEvidence {
  binding: MarketBinding;
  variant: "ERC721" | "ERC1155";
  seller: Address;
  intent: CancelIntent;
  signature: Hex;
  digest: Hex;
  tokenId: bigint;
  priceMinor: bigint;
  quoteBlock: bigint;
  listingBlock: bigint;
}
export async function checkCancellationConsent(e: CancellationEvidence) {
  const consent = await verifySellerSignature(
    cancellationTypedData(e.binding, e.seller, e.intent),
    e.signature,
  );
  requireListing(
    equalHex(consent.digest, e.digest),
    "Stored cancellation digest mismatch",
  );
}
export const cancelCall = (e: CancellationEvidence) =>
  cancellationCall(e.binding, e.seller, e.intent, e.signature);
export async function checkCancellationBytes(
  e: CancellationEvidence,
  a: SignedListingEvidence,
) {
  await checkCancellationConsent(e);
  const call = cancelCall(e),
    tx = parseTransaction(a.signed_transaction);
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
      tx.gas > 0n &&
      tx.gas <= CANCELLATION_GAS_BUDGET &&
      tx.gasPrice === BigInt(a.gas_price_wei) &&
      tx.gasPrice > 0n &&
      tx.gasPrice <= MAX_GAS_PRICE &&
      equalHex(
        await recoverTransactionAddress({
          serializedTransaction: a.signed_transaction,
        }),
        RELAYER,
      ),
    "Persisted cancellation bytes do not match seller consent",
  );
}
export const cancellationEvents = parseAbi([
  "event ListingCancelled(bytes32 indexed listingId,uint256 indexed tokenId,bytes32 indexed quoteId)",
]);
export function checkCancellationReceipt(
  e: CancellationEvidence,
  a: SignedListingEvidence,
  tx: Transaction,
  r: TransactionReceipt,
  canonical: Hex | null,
) {
  const call = cancelCall(e);
  requireListing(
    equalHex(a.signer, RELAYER) &&
      equalHex(r.transactionHash, a.transaction_hash) &&
      equalHex(tx.hash, a.transaction_hash) &&
      equalHex(r.from, RELAYER) &&
      equalHex(tx.from, RELAYER) &&
      equalHex(r.to, call.to) &&
      equalHex(tx.to, call.to) &&
      equalHex(tx.input, call.data) &&
      tx.value === 0n &&
      BigInt(tx.nonce) === BigInt(a.nonce) &&
      tx.type === "legacy" &&
      (tx.chainId === undefined || tx.chainId === CHAIN_ID) &&
      tx.gas === BigInt(a.gas_limit) &&
      tx.gasPrice === BigInt(a.gas_price_wei) &&
      tx.blockNumber === r.blockNumber &&
      equalHex(tx.blockHash, r.blockHash) &&
      equalHex(canonical, r.blockHash) &&
      tx.transactionIndex === r.transactionIndex &&
      r.blockNumber > e.quoteBlock &&
      r.blockNumber > e.listingBlock &&
      r.gasUsed > 0n &&
      r.gasUsed <= tx.gas &&
      validEffectiveGasPrice(network.testnet, tx.gasPrice, r.effectiveGasPrice),
    "Cancellation receipt identity or gas mismatch",
  );
  if (r.status === "reverted") {
    requireListing(r.logs.length === 0, "Reverted cancellation has logs");
    return { outcome: "REVERTED", logIndex: null } as const;
  }
  requireListing(
    r.status === "success" &&
      r.logs.length === 1 &&
      equalHex(r.logs[0].address, e.binding.marketplace),
    "Cancellation must emit exactly one marketplace log and no ticket transfer",
  );
  const logs = parseEventLogs({
      abi: cancellationEvents,
      eventName: "ListingCancelled",
      strict: true,
      logs: r.logs,
    }),
    l = logs[0];
  requireListing(
    logs.length === 1 &&
      equalHex(l.args.listingId, e.intent.listingId) &&
      l.args.tokenId === e.tokenId &&
      equalHex(l.args.quoteId, e.intent.quoteId) &&
      equalHex(l.transactionHash, r.transactionHash) &&
      equalHex(l.blockHash, r.blockHash) &&
      l.blockNumber === r.blockNumber &&
      l.transactionIndex === r.transactionIndex &&
      typeof l.logIndex === "number" &&
      Number.isSafeInteger(l.logIndex) &&
      l.logIndex >= 0 &&
      !l.removed,
    "Cancellation log mismatch",
  );
  return { outcome: "CONFIRMED", logIndex: l.logIndex } as const;
}
