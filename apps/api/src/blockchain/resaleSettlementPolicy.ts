import { CHAIN_ID, network } from "./network.js";
import { validEffectiveGasPrice } from "./gasPricing.js";
import {
  encodeFunctionData,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  parseAbi,
  parseEventLogs,
} from "viem";
import type { Address, Hex, Transaction, TransactionReceipt, Log } from "viem";
import { equalHex } from "./resaleIntents.js";
import { SETTLER } from "./resaleDeployments.js";
import { MAX_GAS_PRICE, requireListing } from "./resaleListingPolicy.js";
import type { SignedListingEvidence } from "./resaleListingPolicy.js";
import {
  settlementAbi,
  settlementFee,
} from "../services/resaleCheckoutPolicy.js";

export const MAX_SETTLEMENT_GAS = 1_000_000n;
export interface SettlementEvidence {
  market: Address;
  ticket: Address;
  variant: "ERC721" | "ERC1155";
  orderHash: Hex;
  listingHash: Hex;
  tokenId: bigint;
  seller: Address;
  buyer: Address;
  priceMinor: bigint;
  quoteBlock: bigint;
  listingBlock: bigint;
}
export function settlementCall(e: SettlementEvidence) {
  return {
    to: e.market,
    data: encodeFunctionData({
      abi: settlementAbi,
      functionName: "settleResaleOrder",
      args: [e.orderHash, e.listingHash, e.buyer, e.priceMinor],
    }),
    value: 0n,
  } as const;
}
// Fixed captured quote: never raise the charge or sign beyond the funded gas budget.
export function settlementGas(
  estimate: bigint,
  gasPrice: bigint,
  rate: bigint,
  fee: bigint,
) {
  requireListing(
    estimate > 0n &&
      estimate <= MAX_SETTLEMENT_GAS &&
      gasPrice > 0n &&
      gasPrice <= MAX_GAS_PRICE &&
      rate > 0n &&
      rate <= 100_000_000n &&
      fee > 0n,
    "Settlement gas outside budget",
  );
  const funded = (fee * 10n ** 18n) / (gasPrice * rate);
  const desired = (estimate * 120n + 99n) / 100n;
  const gas = [funded, desired, MAX_SETTLEMENT_GAS].reduce((a, b) =>
    a < b ? a : b,
  );
  requireListing(
    gas >= estimate && settlementFee(gas, gasPrice, rate, 0n) <= fee,
    "Captured gas budget insufficient",
  );
  return gas;
}
export async function checkSettlementBytes(
  e: SettlementEvidence,
  a: SignedListingEvidence,
) {
  const call = settlementCall(e),
    tx = parseTransaction(a.signed_transaction);
  requireListing(
    equalHex(a.signer, SETTLER) &&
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
      tx.gas <= MAX_SETTLEMENT_GAS &&
      tx.gasPrice === BigInt(a.gas_price_wei) &&
      tx.gasPrice > 0n &&
      tx.gasPrice <= MAX_GAS_PRICE &&
      equalHex(
        await recoverTransactionAddress({
          serializedTransaction: a.signed_transaction,
        }),
        SETTLER,
      ),
    "Persisted settlement bytes do not match captured order",
  );
}
export const settlementEvents = parseAbi([
  "event ListingFilled(bytes32 indexed listingId,uint256 indexed tokenId,bytes32 indexed orderHash,address seller,address buyer,uint256 priceMinor)",
  "event TicketResold(bytes32 indexed orderHash,uint256 indexed tokenId,address indexed seller,address buyer,uint256 priceMinor)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
  "event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)",
]);
export function checkSettlementReceipt(
  e: SettlementEvidence,
  a: SignedListingEvidence,
  tx: Transaction,
  r: TransactionReceipt,
  canonical: Hex | null,
) {
  const call = settlementCall(e);
  requireListing(
    equalHex(a.signer, SETTLER) &&
      equalHex(r.transactionHash, a.transaction_hash) &&
      equalHex(tx.hash, a.transaction_hash) &&
      equalHex(r.from, SETTLER) &&
      equalHex(tx.from, SETTLER) &&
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
    "Settlement receipt identity or gas mismatch",
  );
  if (r.status === "reverted") {
    requireListing(r.logs.length === 0, "Reverted settlement has logs");
    return {
      outcome: "REVERTED",
      logIndex: null,
      ticketLogIndex: null,
    } as const;
  }
  requireListing(r.status === "success", "Unknown receipt outcome");
  const marketLogs = r.logs.filter((l) => equalHex(l.address, e.market)),
    ticketLogs = r.logs.filter((l) => equalHex(l.address, e.ticket));
  const filled = parseEventLogs({
    abi: settlementEvents,
    eventName: "ListingFilled",
    strict: true,
    logs: marketLogs,
  });
  const resold = parseEventLogs({
    abi: settlementEvents,
    eventName: "TicketResold",
    strict: true,
    logs: ticketLogs,
  });
  requireListing(
    filled.length === 1 && resold.length === 1,
    "Expected exactly one ListingFilled and TicketResold",
  );
  const m = filled[0],
    t = resold[0];
  const index = (l: Log) => {
    requireListing(
      equalHex(l.transactionHash, r.transactionHash) &&
        equalHex(l.blockHash, r.blockHash) &&
        l.blockNumber === r.blockNumber &&
        l.transactionIndex === r.transactionIndex &&
        typeof l.logIndex === "number" &&
        Number.isSafeInteger(l.logIndex) &&
        l.logIndex >= 0 &&
        !l.removed,
      "Invalid settlement log identity",
    );
    return l.logIndex;
  };
  const shared = (args: {
    orderHash: Hex;
    tokenId: bigint;
    seller: Address;
    buyer: Address;
    priceMinor: bigint;
  }) =>
    equalHex(args.orderHash, e.orderHash) &&
    args.tokenId === e.tokenId &&
    equalHex(args.seller, e.seller) &&
    equalHex(args.buyer, e.buyer) &&
    args.priceMinor === e.priceMinor;
  requireListing(
    shared(m.args) &&
      shared(t.args) &&
      equalHex(m.args.listingId, e.listingHash),
    "Wrong order, listing, token, parties or price",
  );
  const mi = index(m),
    ti = index(t);
  let ni: number;
  if (e.variant === "ERC721") {
    const logs = parseEventLogs({
      abi: settlementEvents,
      eventName: "Transfer",
      strict: true,
      logs: ticketLogs,
    });
    requireListing(logs.length === 1, "Expected one ERC721 transfer");
    const l = logs[0];
    requireListing(
      equalHex(l.args.from, e.seller) &&
        equalHex(l.args.to, e.buyer) &&
        l.args.tokenId === e.tokenId,
      "Wrong ERC721 transfer",
    );
    ni = index(l);
  } else {
    const logs = parseEventLogs({
      abi: settlementEvents,
      eventName: "TransferSingle",
      strict: true,
      logs: ticketLogs,
    });
    requireListing(logs.length === 1, "Expected one ERC1155 transfer");
    const l = logs[0];
    requireListing(
      equalHex(l.args.operator, e.market) &&
        equalHex(l.args.from, e.seller) &&
        equalHex(l.args.to, e.buyer) &&
        l.args.id === e.tokenId &&
        l.args.value === 1n,
      "Wrong ERC1155 transfer",
    );
    ni = index(l);
  }
  requireListing(ni < ti && ti < mi, "Invalid settlement event ordering");
  return { outcome: "CONFIRMED", logIndex: mi, ticketLogIndex: ti } as const;
}
