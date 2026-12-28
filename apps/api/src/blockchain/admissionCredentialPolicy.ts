import { CHAIN_ID } from "./network.js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  parseAbi,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import type { Address, Hex } from "viem";
import { StaffError, demand, uuidSchema, equal } from "./venueStaffPolicy.js";
export const CHALLENGE_SECONDS = 120n;
export const MAX_CREDENTIAL_SECONDS = 120n;
export const challengeSchema = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/i)
  .transform((v) => v.toLowerCase() as Hex)
  .refine((v) => v !== zeroHash);
export const signatureSchema = z
  .string()
  .regex(/^0x(?:[0-9a-f]{2}){1,4096}$/i)
  .transform((v) => v.toLowerCase() as Hex);
const generation = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((v) => /^(0|[1-9][0-9]{0,18})$/.test(v) && BigInt(v) <= 9223372036854775807n);
export const BENEFIT_BITS = [0, 1, 2, 4, 8, 16, 32] as const;
export type BenefitBit = (typeof BENEFIT_BITS)[number];
export function isBenefitBit(bit: number): bit is BenefitBit {
  return BENEFIT_BITS.some((b) => b === bit);
}
export const createChallengeSchema = z.object({
  eventUuid: uuidSchema,
  benefitBit: z.number().refine(isBenefitBit).optional(),
}).strict();
// Only one recognized entitlement at a time; entry and benefits are disjoint.
export function assertOperation(
  bit: bigint, state: string, benefitsMask: bigint, consumedMask: bigint,
) {
  demand(isBenefitBit(Number(bit)) && BigInt(Number(bit)) === bit,
    "Invalid admission operation", 400);
  if (bit === 0n) {
    demand(state === "ISSUED", "Ticket is no longer available for entry", 409);
  } else {
    demand(state === "REDEEMED" && (benefitsMask & bit) === bit &&
      (consumedMask & bit) === 0n,
      "Benefit requires entry and an unused entitlement for this ticket", 409);
  }
}
export const prepareCredentialSchema = z
  .object({ challenge: challengeSchema, orderId: uuidSchema, ownerGeneration: generation })
  .strict();
export const signedCredentialSchema = z
  .object({ challenge: challengeSchema, signature: signatureSchema })
  .strict();
export const admissionTypes = {
  AdmissionCredential: [
    { name: "deploymentKey", type: "bytes32" },
    { name: "ticket", type: "address" },
    { name: "eventId", type: "uint256" },
    { name: "tokenId", type: "uint256" },
    { name: "holder", type: "address" },
    { name: "scanner", type: "address" },
    { name: "challenge", type: "bytes32" },
    { name: "benefitBit", type: "uint256" },
    { name: "issuedAt", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
export type Credential = {
  eventId: bigint;
  tokenId: bigint;
  holder: Address;
  scanner: Address;
  challenge: Hex;
  benefitBit: bigint;
  issuedAt: bigint;
  deadline: bigint;
};
export interface CredentialBinding {
  controller: Address;
  ticket: Address;
  deploymentKey: Hex;
}
export const admissionAbi = parseAbi([
  "function credentialDigest((uint256 eventId,uint256 tokenId,address holder,address scanner,bytes32 challenge,uint256 benefitBit,uint256 issuedAt,uint256 deadline) c) view returns (bytes32)",
  "function admit((uint256 eventId,uint256 tokenId,address holder,address scanner,bytes32 challenge,uint256 benefitBit,uint256 issuedAt,uint256 deadline) c,bytes signature)",
  "function challengeKey(uint256 eventId,address scanner,bytes32 challenge) pure returns (bytes32)",
  "function usedChallenges(bytes32) view returns (bool)",
]);
export function newChallenge(): Hex {
  let value: Hex;
  do {
    value = toHex(randomBytes(32));
  } while (value === zeroHash);
  return value;
}
export function deadlineFor(time: bigint, end: bigint) {
  demand(time > 0n && end > time, "Admission is closed", 409);
  return time + CHALLENGE_SECONDS < end ? time + CHALLENGE_SECONDS : end;
}
export function assertAlive(
  issued: bigint,
  deadline: bigint,
  chainTime: bigint,
  admissionEnd: bigint,
  wallAlive: boolean,
) {
  demand(
    wallAlive &&
      issued <= chainTime &&
      deadline > chainTime &&
      deadline <= admissionEnd &&
      deadline > issued &&
      deadline - issued <= MAX_CREDENTIAL_SECONDS,
    "Admission challenge expired; request a new challenge",
    409,
  );
}
export function typedCredential(b: CredentialBinding, c: Credential) {
  demand(
    c.eventId > 0n &&
      c.tokenId > 0n &&
      isBenefitBit(Number(c.benefitBit)) && BigInt(Number(c.benefitBit)) === c.benefitBit &&
      c.issuedAt > 0n &&
      c.deadline > c.issuedAt &&
      c.deadline - c.issuedAt <= MAX_CREDENTIAL_SECONDS,
    "Invalid admission credential",
  );
  demand(
    ![b.controller, b.ticket, c.holder, c.scanner].some((v) => equal(v, zeroAddress)) &&
      !equal(b.controller, b.ticket) &&
      b.deploymentKey !== zeroHash &&
      c.challenge !== zeroHash,
    "Invalid admission identity",
  );
  return {
    domain: {
      name: "ProleTicket Admission",
      version: "1",
      chainId: CHAIN_ID,
      verifyingContract: getAddress(b.controller),
    },
    types: admissionTypes,
    primaryType: "AdmissionCredential" as const,
    message: { deploymentKey: b.deploymentKey, ticket: getAddress(b.ticket), ...c },
  };
}
export function digestOf(b: CredentialBinding, c: Credential) {
  return hashTypedData(typedCredential(b, c));
}
export function wireCredential(b: CredentialBinding, c: Credential) {
  const t = typedCredential(b, c);
  return {
    ...t,
    message: Object.fromEntries(
      Object.entries(t.message).map(([k, v]) => [k, typeof v === "bigint" ? String(v) : v]),
    ),
  };
}
export function challengeKey(c: Pick<Credential, "eventId" | "scanner" | "challenge">) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "bytes32" }],
      [c.eventId, c.scanner, c.challenge],
    ),
  );
}
export function entryCall(b: CredentialBinding, c: Credential, sig: Hex) {
  typedCredential(b, c);
  if (!signatureSchema.safeParse(sig).success) throw new StaffError(400, "Invalid credential signature");
  return {
    chainId: CHAIN_ID,
    account: getAddress(c.scanner),
    to: getAddress(b.controller),
    data: encodeFunctionData({ abi: admissionAbi, functionName: "admit", args: [c, sig] }),
    value: "0" as const,
  };
}
