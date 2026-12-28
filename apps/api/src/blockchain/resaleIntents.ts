import { CHAIN_ID, network } from "./network.js";
import type { SupportedChainId } from "./network.js";
import {
  encodeFunctionData,
  getAddress,
  hashTypedData,
  parseAbi,
  recoverTypedDataAddress,
  zeroAddress,
  zeroHash,
} from "viem";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { INTENT_LIFETIME, resaleDeadlineFor, resaleDeadlineValid } from "./resaleIntentTiming.js";
import type { ResaleIntentPurpose } from "./resaleIntentTiming.js";

export const RESALE_CHAIN_ID = CHAIN_ID;
export { INTENT_LIFETIME };
export const MAX_PRICE_MINOR = 10_000_000n;
const UINT_LIMIT = 1n << 256n;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export class ResaleIntentError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function requireIntent(ok: unknown, message: string, status = 409): asserts ok {
  if (!ok) throw new ResaleIntentError(status, message);
}
export const equalHex = (a: string | null | undefined, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

export const uuidSchema = z
  .string()
  .uuid()
  .transform((x) => x.toLowerCase());
export const uintSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,77})$/)
  .refine((x) => /^(0|[1-9][0-9]{0,77})$/.test(x) && BigInt(x) < UINT_LIMIT);
export const hashSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((x) => x.toLowerCase() as Hex)
  .refine((x) => x !== zeroHash);
export const walletSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((x) => getAddress(x.toLowerCase()))
  .refine((x) => x !== zeroAddress);
export const signatureSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{130}$/)
  .transform((x) => x.toLowerCase() as Hex);
const priceSchema = uintSchema.refine(
  (x) => /^(0|[1-9][0-9]{0,77})$/.test(x) && BigInt(x) <= MAX_PRICE_MINOR,
);
const positive = uintSchema.refine((x) => /^[1-9][0-9]{0,77}$/.test(x));

export const listRequestSchema = z
  .object({
    primaryOrderId: uuidSchema,
    priceMinor: priceSchema,
    expiresAt: positive,
  })
  .strict();
export const cancelRequestSchema = z
  .object({
    reservationId: uuidSchema,
    quoteId: uuidSchema,
  })
  .strict();
const signedFields = {
  marketplaceId: uuidSchema,
  deploymentKey: hashSchema,
  nonce: uintSchema,
  deadline: positive,
  signature: signatureSchema,
};
export const signedListSchema = listRequestSchema.extend(signedFields).strict();
export const signedCancelSchema = cancelRequestSchema.extend(signedFields).strict();
export function parseIntent<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  requireIntent(result.success, "Invalid resale authorization request", 400);
  return result.data;
}

export type MarketBinding = {
  chainId:SupportedChainId;
  marketplace: Address;
  ticket: Address;
  deploymentKey: Hex;
};
export type ListIntent = {
  seller: Address;
  tokenId: bigint;
  priceMinor: bigint;
  expiresAt: bigint;
  nonce: bigint;
  deadline: bigint;
};
export type CancelIntent = { listingId: Hex; quoteId: Hex; nonce: bigint; deadline: bigint };
const common = [
  { name: "deploymentKey", type: "bytes32" },
  { name: "ticket", type: "address" },
  { name: "seller", type: "address" },
] as const;
const replay = [
  { name: "nonce", type: "uint256" },
  { name: "deadline", type: "uint256" },
] as const;
export const listTypes = {
  ListTicket: [
    ...common,
    { name: "tokenId", type: "uint256" },
    { name: "priceMinor", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
    ...replay,
  ],
} as const;
export const cancelTypes = {
  CancelListing: [
    ...common,
    { name: "listingId", type: "bytes32" },
    { name: "quoteId", type: "bytes32" },
    ...replay,
  ],
} as const;

export const resaleIntentAbi = parseAbi([
  "function nonces(uint256 tokenId) view returns (uint256)",
  "function latestListingId(uint256 tokenId) view returns (bytes32)",
  "function getListing(bytes32 id) view returns ((address seller,uint8 status,uint256 tokenId,uint256 priceMinor,uint256 expiresAt))",
  "function usedCancellationQuotes(bytes32 quoteId) view returns (bool)",
  "function listingDigest((address seller,uint256 tokenId,uint256 priceMinor,uint256 expiresAt,uint256 nonce,uint256 deadline) intent) view returns (bytes32)",
  "function cancellationDigest((bytes32 listingId,bytes32 quoteId,uint256 nonce,uint256 deadline) intent) view returns (bytes32)",
  "function registerListing((address seller,uint256 tokenId,uint256 priceMinor,uint256 expiresAt,uint256 nonce,uint256 deadline) intent,bytes signature) returns (bytes32)",
  "function cancelListing((bytes32 listingId,bytes32 quoteId,uint256 nonce,uint256 deadline) intent,bytes signature)",
]);

function uint(value: bigint, positive = false) {
  requireIntent(
    typeof value === "bigint" && value >= (positive ? 1n : 0n) && value < UINT_LIMIT,
    "Invalid uint256",
    400,
  );
  return value;
}
function domain(b: MarketBinding) {
  requireIntent(b.chainId === RESALE_CHAIN_ID, "Unexpected resale chain", 400);
  requireIntent(!equalHex(b.marketplace, b.ticket), "Marketplace and ticket overlap", 400);
  return {
    name: "ProleTicket Resale",
    version: "1",
    chainId: RESALE_CHAIN_ID,
    verifyingContract: parseIntent(walletSchema, b.marketplace),
  } as const;
}
function commonMessage(b: MarketBinding, seller: Address) {
  return {
    deploymentKey: parseIntent(hashSchema, b.deploymentKey),
    ticket: parseIntent(walletSchema, b.ticket),
    seller: parseIntent(walletSchema, seller),
  };
}
export function listingTypedData(b: MarketBinding, i: ListIntent) {
  requireIntent(
    uint(i.priceMinor) <= MAX_PRICE_MINOR && uint(i.deadline, true) <= uint(i.expiresAt, true),
    "Invalid listing terms",
    400,
  );
  return {
    domain: domain(b),
    primaryType: "ListTicket",
    types: listTypes,
    message: {
      ...commonMessage(b, i.seller),
      tokenId: uint(i.tokenId, true),
      priceMinor: i.priceMinor,
      expiresAt: i.expiresAt,
      nonce: uint(i.nonce),
      deadline: i.deadline,
    },
  } as const;
}
export function cancellationTypedData(b: MarketBinding, seller: Address, i: CancelIntent) {
  return {
    domain: domain(b),
    primaryType: "CancelListing",
    types: cancelTypes,
    message: {
      ...commonMessage(b, seller),
      listingId: parseIntent(hashSchema, i.listingId),
      quoteId: parseIntent(hashSchema, i.quoteId),
      nonce: uint(i.nonce),
      deadline: uint(i.deadline, true),
    },
  } as const;
}
export type IntentTypedData = ReturnType<typeof listingTypedData> | ReturnType<typeof cancellationTypedData>;

// Values sent to MetaMask are decimal strings, so JSON cannot lose integer precision.
export function walletTypedData(data: IntentTypedData) {
  return {
    ...data,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ...data.types,
    },
    message: Object.fromEntries(
      Object.entries(data.message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]),
    ),
  };
}
export function checkSignature(raw: unknown): Hex {
  const sig = parseIntent(signatureSchema, raw);
  const r = BigInt("0x" + sig.slice(2, 66)),
    s = BigInt("0x" + sig.slice(66, 130));
  requireIntent(
    r > 0n &&
      r < SECP256K1_N &&
      s > 0n &&
      s <= SECP256K1_N / 2n &&
      (sig.slice(130) === "1b" || sig.slice(130) === "1c"),
    "Invalid canonical wallet signature",
    400,
  );
  return sig;
}
export async function verifySellerSignature(data: IntentTypedData, raw: unknown) {
  const signature = checkSignature(raw);
  // Narrow the discriminated union for viem's generic typed-data inference.
  let recovered: Address;
  try {
    recovered = await (data.primaryType === "ListTicket"
      ? recoverTypedDataAddress({ ...data, signature })
      : recoverTypedDataAddress({ ...data, signature }));
  } catch {
    throw new ResaleIntentError(400, "Unrecoverable wallet signature");
  }
  requireIntent(equalHex(recovered, data.message.seller), "Signature does not match the current seller", 403);
  const digest = data.primaryType === "ListTicket" ? hashTypedData(data) : hashTypedData(data);
  return { signature, digest };
}
export function intentDigest(data: IntentTypedData): Hex {
  return data.primaryType === "ListTicket" ? hashTypedData(data) : hashTypedData(data);
}

export function deadlineFor(chainTime: bigint, dbTime: bigint, limit: bigint, purpose: ResaleIntentPurpose = "standard") {
  // Local Hardhat's last block can be older than wall time while idle.
  // Limit platform authorization by the database clock and require that both clocks precede expiry.
  const deadline = resaleDeadlineFor(dbTime, limit, network.testnet, purpose);
  checkDeadline(deadline, chainTime, dbTime, limit, purpose);
  return deadline;
}
export function checkDeadline(deadline: bigint, chainTime: bigint, dbTime: bigint, limit: bigint, purpose: ResaleIntentPurpose = "standard") {
  requireIntent(
    resaleDeadlineValid(deadline, chainTime, dbTime, limit, network.testnet, purpose),
    "Authorization expired or outside its allowed lifetime",
  );
}
export function listingCall(b: MarketBinding, i: ListIntent, signature: Hex) {
  listingTypedData(b, i);
  return {
    to: b.marketplace,
    chainId: b.chainId,
    value: 0n as const,
    data: encodeFunctionData({
      abi: resaleIntentAbi,
      functionName: "registerListing",
      args: [i, checkSignature(signature)],
    }),
  };
}
export function cancellationCall(b: MarketBinding, seller: Address, i: CancelIntent, signature: Hex) {
  cancellationTypedData(b, seller, i);
  return {
    to: b.marketplace,
    chainId: b.chainId,
    value: 0n as const,
    data: encodeFunctionData({
      abi: resaleIntentAbi,
      functionName: "cancelListing",
      args: [i, checkSignature(signature)],
    }),
  };
}
