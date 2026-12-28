import { CHAIN_ID } from "../../config/network";
import {
  getAddress,
  hashTypedData,
  recoverTypedDataAddress,
  keccak256,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import type { Hex } from "viem";
import { assertWallet, type Provider } from "../resale/resaleWallet";
import type { Listing } from "../resale/resaleApi";
import type {
  Cancellation,
  CancellationQuote,
  PreparedCancellation,
} from "./cancellationApi";
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function ensure(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const uint = (s: string) => {
  ensure(
    typeof s === "string" && /^(0|[1-9][0-9]{0,77})$/.test(s),
    "Invalid authorization integer",
  );
  const n = BigInt(s);
  ensure(n < 1n << 256n, "Invalid uint256");
  return n;
};
const address = (s: string) => {
  ensure(/^0x[0-9a-f]{40}$/i.test(s) && !eq(s, zeroAddress), "Invalid address");
  return getAddress(s.toLowerCase());
};
const hash = (s: string) => {
  ensure(/^0x[0-9a-f]{64}$/i.test(s) && !eq(s, zeroHash), "Invalid digest");
  return s.toLowerCase() as Hex;
};
const types = {
  CancelListing: [
    { name: "deploymentKey", type: "bytes32" },
    { name: "ticket", type: "address" },
    { name: "seller", type: "address" },
    { name: "listingId", type: "bytes32" },
    { name: "quoteId", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
const domainTypes = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
] as const;
export function cancellationWalletData(
  account: string,
  l: Listing,
  r: Cancellation,
  q: CancellationQuote,
  p: PreparedCancellation,
  now: bigint,
) {
  ensure(
    r.status === "HELD" &&
      r.listingId === l.id &&
      r.marketplaceId === l.marketplaceId &&
      eq(r.listingHash, l.listingHash) &&
      eq(r.ticketAddress, l.ticketAddress) &&
      r.variant === l.variant &&
      r.tokenId === l.tokenId,
    "Cancellation does not match the selected ticket",
  );
  ensure(
    p.reservationId === r.id &&
      p.listingId === l.id &&
      p.quoteId === q.id &&
      p.marketplaceId === r.marketplaceId &&
      p.variant === r.variant &&
      eq(p.deploymentKey, r.deploymentKey) &&
      p.nonce === r.nonce &&
      eq(
        q.quoteHash,
        keccak256(toHex("ProleTicket:resale-quote:v1:" + q.id)),
      ) &&
      eq(p.quoteHash, q.quoteHash) &&
      p.currency === "EUR" &&
      q.currency === "EUR" &&
      p.totalMinor === q.totalMinor &&
      q.totalMinor === q.gasFeeMinor &&
      uint(q.totalMinor) > 0n,
    "Cancellation quote or authorization changed",
  );
  const deadline = uint(p.deadline),
    quoteEnds = Date.parse(q.expiresAt),
    holdEnds = Date.parse(r.expiresAt);
  ensure(
    Number.isFinite(quoteEnds) &&
      Number.isFinite(holdEnds) &&
      deadline > now &&
      deadline <= now + 120n &&
      deadline <= uint(l.expiresAt) &&
      deadline <= BigInt(Math.floor(quoteEnds / 1000)) &&
      deadline <= BigInt(Math.floor(holdEnds / 1000)),
    "Cancellation authorization expired or invalid",
  );
  const market = address(r.marketplaceAddress),
    ticket = address(r.ticketAddress);
  ensure(!eq(market, ticket), "Invalid marketplace binding");
  const typedData = {
    domain: {
      name: "ProleTicket Resale",
      version: "1",
      chainId: CHAIN_ID,
      verifyingContract: market,
    },
    primaryType: "CancelListing" as const,
    types,
    message: {
      deploymentKey: hash(r.deploymentKey),
      ticket,
      seller: address(account),
      listingId: hash(l.listingHash),
      quoteId: hash(q.quoteHash),
      nonce: uint(p.nonce),
      deadline,
    },
  };
  ensure(
    eq(hashTypedData(typedData), hash(p.digest)),
    "Cancellation digest differs; do not sign",
  );
  const wire = {
    ...typedData,
    types: { EIP712Domain: domainTypes, ...types },
    message: Object.fromEntries(
      Object.entries(typedData.message).map(([k, v]) => [
        k,
        typeof v === "bigint" ? String(v) : v,
      ]),
    ),
  };
  return { typedData, wire };
}
export async function signCancellation(
  provider: Provider,
  account: string,
  l: Listing,
  r: Cancellation,
  q: CancellationQuote,
  p: PreparedCancellation,
) {
  await assertWallet(provider, account);
  const { typedData, wire } = cancellationWalletData(
    account,
    l,
    r,
    q,
    p,
    BigInt(Math.floor(Date.now() / 1000)),
  );
  const sig = await provider.request({
    method: "eth_signTypedData_v4",
    params: [address(account), JSON.stringify(wire)],
  });
  ensure(
    typeof sig === "string" && /^0x[0-9a-f]{130}$/i.test(sig),
    "Invalid cancellation wallet signature",
  );
  const signature = sig as Hex;
  ensure(
    eq(await recoverTypedDataAddress({ ...typedData, signature }), account),
    "Wrong seller signature",
  );
  await assertWallet(provider, account);
  return signature;
}
