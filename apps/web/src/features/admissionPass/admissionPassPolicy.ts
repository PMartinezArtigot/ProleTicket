import { CHAIN_ID } from "../../config/network";
import { getAddress, hashTypedData, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { Ticket } from "../tickets/ticketsApi";
import { benefitBit, eligibleBenefit } from "./admissionOperations";

export type AdmissionTicket = Pick<Ticket, "orderId" | "ownerGeneration" | "eventId" |
  "variant" | "contractAddress" | "tokenId" | "admissionStartsAt" | "admissionEndsAt"> &
  Partial<Pick<Ticket, "state" | "eventStatus" | "redeemed" | "benefitsMask" | "consumedBenefitsMask">>;

export const admissionTicket = (t: Ticket): AdmissionTicket => ({
  orderId: t.orderId, ownerGeneration: t.ownerGeneration, eventId: t.eventId,
  variant: t.variant, contractAddress: t.contractAddress, tokenId: t.tokenId,
  admissionStartsAt: t.admissionStartsAt, admissionEndsAt: t.admissionEndsAt,
  state: t.state, eventStatus: t.eventStatus, redeemed: t.redeemed,
  benefitsMask: t.benefitsMask, consumedBenefitsMask: t.consumedBenefitsMask,
});

export const canPrepareAdmission = (t: Pick<Ticket, "state" | "eventStatus" | "redeemed">) =>
  t.state === "ISSUED" && t.eventStatus === "PUBLISHED" && !t.redeemed;

export const canPrepareBenefit = (t: Pick<Ticket, "state" | "eventStatus" | "redeemed" | "benefitsMask" | "consumedBenefitsMask">) =>
  t.state === "REDEEMED" && t.redeemed && t.eventStatus === "PUBLISHED" &&
  [1,2,4,8,16,32].some(bit => eligibleBenefit(bit, t.benefitsMask, t.consumedBenefitsMask));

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

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export function requirePass(ok: unknown, message = "Invalid admission data; request a new staff challenge"): asserts ok {
  if (!ok) throw new Error(message);
}
function record(v: unknown, keys: readonly string[]): Record<string, unknown> {
  requirePass(typeof v === "object" && v !== null && !Array.isArray(v));
  const obj = v as Record<string, unknown>;
  requirePass(Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)));
  return obj;
}
function hash(v: unknown): Hex {
  requirePass(typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v) && !same(v, zeroHash));
  return v.toLowerCase() as Hex;
}
export function signature65(v: unknown): Hex {
  requirePass(typeof v === "string" && /^0x[0-9a-f]{130}$/i.test(v),
    "Unsupported wallet signature; use the connected EOA wallet");
  return v.toLowerCase() as Hex;
}
function address(v: unknown): Address {
  requirePass(typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v) && !same(v, zeroAddress));
  return getAddress(v.toLowerCase());
}
function uint(v: unknown): bigint {
  requirePass(typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v));
  const n = BigInt(v);
  requirePass(n < 1n << 256n);
  return n;
}
function expiry(v: unknown): string {
  requirePass(typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
    Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v);
  return v;
}
export interface StaffChallenge {
  challenge: Hex;
  envelope?: { eventUuid: string; scanner: Address; deadline: bigint; expiresAt: string; benefitBit?: number };
}
export function parseChallenge(input: string, eventId: string): StaffChallenge {
  requirePass(input.length <= 1024, "Staff challenge is too long");
  const raw = input.trim();
  if (raw.startsWith("0x")) return { challenge: hash(raw) };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Paste the staff challenge code or challenge JSON"); }
  const hasBenefit = typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "benefitBit");
  const v = record(parsed, ["version", "challenge", "eventUuid", "scanner", "deadline", "expiresAt", ...(hasBenefit ? ["benefitBit"] : [])]);
  const bit = hasBenefit ? benefitBit(v.benefitBit) : 0;
  requirePass(!hasBenefit || bit !== 0, "Invalid benefit challenge");
  requirePass(v.version === 1 && v.eventUuid === eventId, "Staff challenge is for another event or version");
  return { challenge: hash(v.challenge), envelope: {
    eventUuid: eventId, scanner: address(v.scanner), deadline: uint(v.deadline), expiresAt: expiry(v.expiresAt),
    ...(bit ? {benefitBit: bit} : {}),
  } };
}

export function validatePrepared(raw: unknown, t: AdmissionTicket, staff: StaffChallenge, wallet: string) {
  const p = record(raw, ["version", "eventUuid", "orderId", "ownerGeneration", "variant", "challenge", "expiresAt", "digest", "typedData"]);
  requirePass(p.version === 1 && p.eventUuid === t.eventId && p.orderId === t.orderId &&
    p.ownerGeneration === t.ownerGeneration && p.variant === t.variant && hash(p.challenge) === staff.challenge,
    "Prepared credential does not match your selected ticket or staff challenge");
  const typed = record(p.typedData, ["domain", "types", "primaryType", "message"]);
  const d = record(typed.domain, ["name", "version", "chainId", "verifyingContract"]);
  requirePass(d.name === "ProleTicket Admission" && d.version === "1" && d.chainId === CHAIN_ID &&
    typed.primaryType === "AdmissionCredential");
  const types = record(typed.types, ["AdmissionCredential"]);
  requirePass(Array.isArray(types.AdmissionCredential) && types.AdmissionCredential.length === admissionTypes.AdmissionCredential.length);
  admissionTypes.AdmissionCredential.forEach((f, i) => {
    const actual = record((types.AdmissionCredential as unknown[])[i], ["name", "type"]);
    requirePass(actual.name === f.name && actual.type === f.type);
  });
  const m = record(typed.message, admissionTypes.AdmissionCredential.map(f => f.name));
  const domain = { name: "ProleTicket Admission", version: "1", chainId: CHAIN_ID, verifyingContract: address(d.verifyingContract) } as const;
  const message = {
    deploymentKey: hash(m.deploymentKey), ticket: address(m.ticket),
    eventId: uint(m.eventId), tokenId: uint(m.tokenId), holder: address(m.holder), scanner: address(m.scanner),
    challenge: hash(m.challenge), benefitBit: uint(m.benefitBit), issuedAt: uint(m.issuedAt), deadline: uint(m.deadline),
  };
  requirePass(same(message.ticket, t.contractAddress) && !same(domain.verifyingContract, message.ticket) &&
    message.tokenId === uint(t.tokenId) && message.tokenId > 0n && message.eventId > 0n &&
    same(message.holder, wallet) && message.challenge === staff.challenge && message.benefitBit === BigInt(staff.envelope?.benefitBit ?? 0) &&
    message.issuedAt > 0n && message.issuedAt >= uint(t.admissionStartsAt) &&
    message.deadline <= uint(t.admissionEndsAt) && message.deadline > message.issuedAt &&
    message.deadline - message.issuedAt <= 120n, "Prepared admission scope or time window is invalid");
  if (message.benefitBit !== 0n) {
    requirePass(t.state === "REDEEMED" && t.redeemed && t.eventStatus === "PUBLISHED" &&
      eligibleBenefit(Number(message.benefitBit), t.benefitsMask ?? 0, t.consumedBenefitsMask ?? 0),
      "Ticket has no unused entitlement for this VIP benefit");
  } else if (t.state !== undefined) {
    requirePass(t.state === "ISSUED" && !t.redeemed && t.eventStatus === "PUBLISHED",
      "Ticket is no longer available for entry");
  }
  const expiresAt = expiry(p.expiresAt);
  if (staff.envelope) requirePass(same(staff.envelope.scanner, message.scanner) &&
    staff.envelope.deadline === message.deadline && staff.envelope.expiresAt === expiresAt,
    "Prepared credential differs from the staff challenge");
  const typedData = { domain, types: admissionTypes, primaryType: "AdmissionCredential" as const, message };
  const digest = hash(p.digest);
  requirePass(hashTypedData(typedData) === digest, "Credential digest mismatch");
  return { digest, expiresAt, typedData, challenge: staff.challenge };
}
export type PreparedAdmission = ReturnType<typeof validatePrepared>;
export interface AdmissionPacket { version: 1; challenge: Hex; signature: Hex }

export function validateAuthorized(raw: unknown, p: PreparedAdmission, signature: Hex): AdmissionPacket {
  const v = record(raw, ["status", "packet", "digest", "expiresAt"]);
  requirePass(v.status === "SIGNED" && hash(v.digest) === p.digest && expiry(v.expiresAt) === p.expiresAt);
  const packet = record(v.packet, ["version", "challenge", "signature"]);
  requirePass(packet.version === 1 && hash(packet.challenge) === p.challenge &&
    signature65(packet.signature) === signature65(signature), "Authorized packet does not match the signed credential");
  return { version: 1, challenge: p.challenge, signature: signature65(signature) };
}
export function packetJson(p: AdmissionPacket) {
  requirePass(p.version === 1);
  return JSON.stringify({ version: 1, challenge: hash(p.challenge), signature: signature65(p.signature) });
}

// Absolute wall expiry plus a monotonic upper bound; clock changes cannot extend a pass
// beyond its signed lifetime. Backend wall and chain time remain authoritative.
export interface PassLifetime { wallEnd: number; monotonicEnd: number }
export function makeLifetime(
  p: PreparedAdmission, wall = Date.now(), monotonic = performance.now(),
  serverTiming?: { serverAt: number | null; elapsedMs: number },
): PassLifetime {
  const wallEnd = Date.parse(p.expiresAt);
  // HTTP Date has one-second resolution. Conservatively subtract a full second and
  // request duration; an inaccurate phone clock cannot extend the displayed lifetime.
  const serverBound = serverTiming?.serverAt != null
    ? wallEnd - serverTiming.serverAt - Math.max(0, serverTiming.elapsedMs) - 1000
    : Infinity;
  const remaining = Math.min(wallEnd - wall, serverBound, Number(p.typedData.message.deadline - p.typedData.message.issuedAt) * 1000);
  requirePass(remaining > 0, "Staff challenge expired; request a new one");
  return { wallEnd, monotonicEnd: monotonic + remaining };
}
export function remainingMs(l: PassLifetime, wall = Date.now(), monotonic = performance.now()) {
  return Math.max(0, Math.min(l.wallEnd - wall, l.monotonicEnd - monotonic));
}
