import { CHAIN_ID } from "../../config/network";
import { getAddress, hashTypedData, recoverTypedDataAddress, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { Eligibility, ListingTerms, PreparedListing, TicketReference } from "./resaleApi";

const chainId = CHAIN_ID;
const equal = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const num = (v: string) => {
  ensure(typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v), "Invalid integer in authorization");
  const n = BigInt(v);
  ensure(n < 1n << 256n, "Invalid uint256");
  return n;
};
const hash = (v: string) => {
  ensure(
    typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v) && !equal(v, zeroHash),
    "Invalid deployment or digest",
  );
  return v.toLowerCase() as Hex;
};
const address = (v: string) => {
  ensure(
    typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v) && !equal(v, zeroAddress),
    "Invalid wallet or contract address",
  );
  return getAddress(v.toLowerCase());
};
export function eurosToMinor(value: string, cap: string) {
  const text = value.trim();
  ensure(
    /^(?:0|[1-9][0-9]{0,5})(?:[.,][0-9]{1,2})?$/.test(text),
    "Enter a valid EUR amount with at most two decimals",
  );
  const [whole, decimal = ""] = text.replace(",", ".").split(".");
  const cents = BigInt(whole) * 100n + BigInt(decimal.padEnd(2, "0"));
  ensure(cents <= num(cap) && cents <= 10_000_000n, "Asking price exceeds the resale ceiling");
  return cents.toString();
}
export const minorToInput = (value: string) => {
  const cents = num(value);
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
};
export const formatSeconds = (value: string) => new Date(Number(value) * 1000).toLocaleString();
export function expiryOptions(e: Eligibility) {
  const start = num(e.serverTime),
    limit = num(e.resaleEndsAt);
  if (limit <= start) return [];
  const options = [start + 3600n, start + 86400n, limit].filter((t) => t <= limit);
  return [...new Set(options)].map((t) => ({ value: t.toString(), label: formatSeconds(t.toString()) }));
}
export function checkTicketReference(t: TicketReference, e: Eligibility) {
  ensure(
    t.orderId === e.primaryOrderId &&
      t.tokenId === e.tokenId &&
      t.variant === e.variant &&
      equal(t.contractAddress, e.ticketAddress),
    "Ticket identity changed; reload My Tickets",
  );
}
const listTypes = {
  ListTicket: [
    { name: "deploymentKey", type: "bytes32" },
    { name: "ticket", type: "address" },
    { name: "seller", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "priceMinor", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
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

// Reconstruct the one supported EIP-712 operation locally. Never sign arbitrary server-supplied JSON.
export function listingWalletData(
  account: string,
  e: Eligibility,
  terms: ListingTerms,
  p: PreparedListing,
  now: bigint,
) {
  ensure(
    e.eligible &&
      p.primaryOrderId === terms.primaryOrderId &&
      p.primaryOrderId === e.primaryOrderId &&
      p.priceMinor === terms.priceMinor &&
      p.expiresAt === terms.expiresAt &&
      p.marketplaceId === e.marketplaceId &&
      p.variant === e.variant &&
      equal(p.deploymentKey, e.deploymentKey) &&
      p.nonce === e.nonce,
    "Listing authorization differs from the selected terms; refresh eligibility",
  );
  const expiry = num(p.expiresAt),
    deadline = num(p.deadline),
    price = num(p.priceMinor),
    tokenId = num(e.tokenId);
  ensure(
    tokenId > 0n &&
      price <= num(e.maxResalePriceMinor) &&
      price <= 10_000_000n &&
      expiry <= num(e.resaleEndsAt) &&
      deadline <= expiry &&
      deadline > now &&
      deadline <= now + (chainId === 421614 ? 600n : 120n),
    "Listing authorization is expired or invalid",
  );
  const marketplace = address(e.marketplaceAddress),
    ticket = address(e.ticketAddress);
  ensure(!equal(marketplace, ticket), "Invalid marketplace binding");
  const typedData = {
    domain: { name: "ProleTicket Resale", version: "1", chainId, verifyingContract: marketplace },
    primaryType: "ListTicket" as const,
    types: listTypes,
    message: {
      deploymentKey: hash(p.deploymentKey),
      ticket,
      seller: address(account),
      tokenId,
      priceMinor: price,
      expiresAt: expiry,
      nonce: num(p.nonce),
      deadline,
    },
  };
  ensure(equal(hashTypedData(typedData), hash(p.digest)), "Wallet message digest differs; do not sign");
  const wire = {
    ...typedData,
    types: { EIP712Domain: domainTypes, ...listTypes },
    message: Object.fromEntries(
      Object.entries(typedData.message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]),
    ),
  };
  return { typedData, wire };
}
export type Provider = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> };
export async function assertWallet(provider: Provider, expected: string) {
  const [accounts, id] = await Promise.all([
    provider.request({ method: "eth_accounts" }),
    provider.request({ method: "eth_chainId" }),
  ]);
  ensure(
    Array.isArray(accounts) &&
      typeof accounts[0] === "string" &&
      equal(accounts[0], expected) &&
      typeof id === "string" &&
      /^0x[0-9a-f]+$/i.test(id) &&
      BigInt(id) === BigInt(chainId),
    "Connected wallet or network changed; sign in again",
  );
}
export function requireProvider(raw: unknown): Provider {
  ensure(
    typeof raw === "object" && raw !== null && "request" in raw && typeof raw.request === "function",
    "Connected wallet provider unavailable",
  );
  return raw as Provider;
}
export async function signListing(
  provider: Provider,
  account: string,
  e: Eligibility,
  terms: ListingTerms,
  p: PreparedListing,
) {
  await assertWallet(provider, account);
  const { typedData, wire } = listingWalletData(account, e, terms, p, BigInt(Math.floor(Date.now() / 1000)));
  const sig = await provider.request({
    method: "eth_signTypedData_v4",
    params: [address(account), JSON.stringify(wire)],
  });
  ensure(
    typeof sig === "string" && /^0x[0-9a-f]{130}$/i.test(sig),
    "Wallet did not return a valid listing signature",
  );
  const signature = sig as Hex;
  const recovered: Address = await recoverTypedDataAddress({ ...typedData, signature });
  ensure(equal(recovered, account), "Wallet signed as a different account");
  await assertWallet(provider, account);
  return signature;
}
