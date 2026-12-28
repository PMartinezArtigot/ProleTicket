import { CHAIN_ID } from "../../config/network";
import { benefitBit } from "../admissionPass/admissionOperations";
import { parseSupportSelections } from "../accessibility/assistanceOptions";
import {
  decodeFunctionData,
  encodeFunctionData,
  hashTypedData,
  recoverTypedDataAddress,
  parseAbi,
  getAddress,
  zeroAddress,
  zeroHash,
} from "viem";
import type { Address, Hex } from "viem";
import {
  admissionTypes,
  parseChallenge,
  signature65,
  same,
  requirePass,
} from "../admissionPass/admissionPassPolicy";
import type {
  AdmissionPacket,
  PassLifetime,
} from "../admissionPass/admissionPassPolicy";

export const entryAbi = parseAbi([
  "function admit((uint256 eventId,uint256 tokenId,address holder,address scanner,bytes32 challenge,uint256 benefitBit,uint256 issuedAt,uint256 deadline) c,bytes signature)",
]);
const record = (v: unknown, keys: readonly string[]) => {
  requirePass(typeof v === "object" && v !== null && !Array.isArray(v));
  const o = v as Record<string, unknown>;
  requirePass(
    Object.keys(o).length === keys.length &&
      keys.every((k) => Object.hasOwn(o, k)),
  );
  return o;
};
export function uuid(v: unknown) {
  requirePass(
    typeof v === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  );
  return v.toLowerCase();
}
export function hash(v: unknown): Hex {
  requirePass(
    typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v) && !same(v, zeroHash),
  );
  return v.toLowerCase() as Hex;
}
function address(v: unknown): Address {
  requirePass(
    typeof v === "string" &&
      /^0x[0-9a-f]{40}$/i.test(v) &&
      !same(v, zeroAddress),
  );
  return getAddress(v.toLowerCase());
}
function uint(v: unknown): bigint {
  requirePass(typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v));
  const n = BigInt(v);
  requirePass(n < 1n << 256n);
  return n;
}
function text(v: unknown) {
  requirePass(typeof v === "string" && v.length > 0 && v.length <= 512);
  return v;
}
function variant(v: unknown): "ERC721" | "ERC1155" {
  requirePass(v === "ERC721" || v === "ERC1155");
  return v;
}
function iso(v: unknown) {
  requirePass(
    typeof v === "string" &&
      Number.isFinite(Date.parse(v)) &&
      new Date(v).toISOString() === v,
  );
  return v;
}
export function validateEvent(raw: unknown) {
  const e = record(raw, [
    "eventUuid",
    "eventId",
    "variant",
    "title",
    "venue",
    "manager",
    "managerDeploymentUuid",
    "controller",
    "ticket",
    "deploymentKey",
    "status",
    "admissionOpen",
    "admissionStartsAt",
    "admissionEndsAt",
    "verifiedBlock",
    "verifiedBlockHash",
  ]);
  requirePass(
    e.status === "DRAFT" ||
      e.status === "PUBLISHED" ||
      e.status === "CANCELLED" ||
      e.status === "COMPLETED",
  );
  requirePass(
    typeof e.admissionOpen === "boolean" &&
      (!e.admissionOpen || e.status === "PUBLISHED"),
  );
  const event = {
    eventUuid: uuid(e.eventUuid),
    eventId: uint(e.eventId),
    variant: variant(e.variant),
    title: text(e.title),
    venue: text(e.venue),
    manager: address(e.manager),
    managerDeploymentUuid: uuid(e.managerDeploymentUuid),
    controller: address(e.controller),
    ticket: address(e.ticket),
    deploymentKey: hash(e.deploymentKey),
    status: e.status,
    admissionOpen: e.admissionOpen,
    admissionStartsAt: uint(e.admissionStartsAt),
    admissionEndsAt: uint(e.admissionEndsAt),
    verifiedBlock: uint(e.verifiedBlock),
    verifiedBlockHash: hash(e.verifiedBlockHash),
  };
  requirePass(
    event.eventId > 0n &&
      event.admissionStartsAt > 0n &&
      event.admissionEndsAt > event.admissionStartsAt &&
      !same(event.controller, event.ticket) &&
      !same(event.controller, event.manager) &&
      !same(event.ticket, event.manager),
  );
  return event;
}
export type StaffAdmissionEvent = ReturnType<typeof validateEvent>;
export function validateEventPage(raw: unknown) {
  const p = record(raw, ["events", "unavailable", "nextCursor"]);
  requirePass(
    Array.isArray(p.events) &&
      p.events.length <= 10 &&
      typeof p.unavailable === "number" &&
      Number.isInteger(p.unavailable) &&
      p.unavailable >= 0 &&
      p.events.length + p.unavailable <= 10,
  );
  const events = p.events.map(validateEvent);
  requirePass(new Set(events.map((e) => e.eventUuid)).size === events.length);
  return {
    events,
    unavailable: p.unavailable,
    nextCursor: p.nextCursor === null ? null : uuid(p.nextCursor),
  };
}
export function validateChallenge(
  raw: unknown,
  event: StaffAdmissionEvent,
  scanner: string,
  expectedBenefit = 0,
) {
  const parsed = parseChallenge(JSON.stringify(raw), event.eventUuid);
  requirePass(
    parsed.envelope &&
      same(parsed.envelope.scanner, scanner) &&
      (parsed.envelope.benefitBit ?? 0) === benefitBit(expectedBenefit) &&
      parsed.envelope.deadline > event.admissionStartsAt &&
      parsed.envelope.deadline <= event.admissionEndsAt,
  );
  return {
    version: 1 as const,
    challenge: parsed.challenge,
    eventUuid: event.eventUuid,
    scanner: parsed.envelope.scanner,
    deadline: String(parsed.envelope.deadline),
    expiresAt: parsed.envelope.expiresAt,
    ...(expectedBenefit ? {benefitBit: expectedBenefit} : {}),
  };
}
export type Challenge = ReturnType<typeof validateChallenge>;

export function challengeLifetime(
  c: Challenge,
  timing: { serverAt: number | null; elapsedMs: number },
  wall = Date.now(),
  mono = performance.now(),
): PassLifetime {
  const wallEnd = Date.parse(c.expiresAt);
  const bound =
    timing.serverAt === null
      ? Infinity
      : wallEnd - timing.serverAt - Math.max(0, timing.elapsedMs) - 1000;
  const left = Math.min(wallEnd - wall, 120000, bound);
  requirePass(left > 0, "Challenge expired");
  return { wallEnd, monotonicEnd: mono + left };
}
export function parseHolderQr(raw: string, expected: Hex): AdmissionPacket {
  requirePass(raw.length <= 512, "Invalid admission QR code");
  const value: unknown = JSON.parse(raw);
  const hasBenefit = typeof value === "object" && value !== null && Object.hasOwn(value, "benefitBit");
  const p = record(value, [
    ...(hasBenefit ? ["benefitBit"] : []),"version", "challenge", "signature"]);
  requirePass(
    p.version === 1 && hash(p.challenge) === expected,
    "QR belongs to a different staff challenge",
  );
  return {
    version: 1,
    challenge: expected,
    signature: signature65(p.signature),
  };
}

export async function validateVerified(
  raw: unknown,
  event: StaffAdmissionEvent,
  c: Challenge,
  packet: AdmissionPacket,
  scanner: string,
) {
  const hasSupport = typeof raw === "object" && raw !== null && Object.hasOwn(raw, "assistanceSelections");
  requirePass(!hasSupport || !c.benefitBit, "Assistance is not part of a benefit operation");
  const r = record(raw, [
    ...(hasSupport ? ["assistanceSelections"] : []),
    "preparedBlock",
    "preparedBlockHash",
    "status",
    "eventUuid",
    "variant",
    "challenge",
    "credentialDigest",
    "expiresAt",
    "transaction",
    "verifiedBlock",
    "verifiedBlockHash",
  ]);
  requirePass(
    r.status === "VERIFIED_NOT_SUBMITTED" &&
      uuid(r.eventUuid) === event.eventUuid &&
      r.variant === event.variant &&
      hash(r.challenge) === c.challenge &&
      c.challenge === packet.challenge &&
      iso(r.expiresAt) === c.expiresAt &&
      uint(r.preparedBlock) <= uint(r.verifiedBlock) &&
      uint(r.verifiedBlock) >= event.verifiedBlock &&
      hash(r.preparedBlockHash) &&
      hash(r.verifiedBlockHash),
  );
  const tx = record(r.transaction, [
    "chainId",
    "account",
    "to",
    "data",
    "value",
  ]);
  requirePass(
    tx.chainId === CHAIN_ID &&
      tx.value === "0" &&
      same(address(tx.account), scanner) &&
      same(address(tx.to), event.controller) &&
      typeof tx.data === "string" &&
      /^0x(?:[0-9a-f]{2}){1,1024}$/i.test(tx.data),
  );
  const data = tx.data.toLowerCase() as Hex;
  const decoded = decodeFunctionData({ abi: entryAbi, data });
  const [cred, sig] = decoded.args;
  requirePass(
    decoded.functionName === "admit" &&
      same(sig, packet.signature) &&
      cred.challenge.toLowerCase() === c.challenge &&
      cred.eventId === event.eventId &&
      cred.tokenId > 0n &&
      same(cred.scanner, scanner) &&
      same(cred.scanner, c.scanner) &&
      !same(cred.holder, zeroAddress) &&
      cred.benefitBit === BigInt(c.benefitBit ?? 0) &&
      cred.issuedAt >= event.admissionStartsAt &&
      cred.deadline === BigInt(c.deadline) &&
      cred.deadline <= event.admissionEndsAt &&
      cred.deadline > cred.issuedAt &&
      cred.deadline - cred.issuedAt <= 120n &&
      encodeFunctionData({
        abi: entryAbi,
        functionName: "admit",
        args: [cred, sig],
      }).toLowerCase() === data,
    "Prepared transaction does not match the scanned credential",
  );
  const typed = {
    domain: {
      name: "ProleTicket Admission",
      version: "1",
      chainId: CHAIN_ID,
      verifyingContract: event.controller,
    },
    types: admissionTypes,
    primaryType: "AdmissionCredential" as const,
    message: {
      deploymentKey: event.deploymentKey,
      ticket: event.ticket,
      ...cred,
    },
  };
  const digest = hash(r.credentialDigest);
  requirePass(
    hashTypedData(typed) === digest &&
      same(
        await recoverTypedDataAddress({ ...typed, signature: sig }),
        cred.holder,
      ),
    "Prepared credential signature or digest mismatch",
  );
  return {
    from: address(tx.account),
    to: event.controller,
    data,
    value: "0x0" as const,
    tokenId: String(cred.tokenId),
    digest,
    benefitBit: Number(cred.benefitBit),
    assistanceSelections: hasSupport ? parseSupportSelections(r.assistanceSelections) : null,
  };
}
export type VerifiedEntry = Awaited<ReturnType<typeof validateVerified>>;

export interface PendingEntry {
  version: 1;
  eventUuid: string;
  variant: "ERC721" | "ERC1155";
  challenge: Hex;
  txHash: Hex | null;
  benefitBit?: number;
}
export function parsePending(raw: string | null): PendingEntry | null {
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  const hasBenefit = typeof value === "object" && value !== null && Object.hasOwn(value, "benefitBit");
  const p = record(value, [
    ...(hasBenefit ? ["benefitBit"] : []),
    "version",
    "eventUuid",
    "variant",
    "challenge",
    "txHash",
  ]);
  requirePass(p.version === 1);
  return {
    version: 1,
    eventUuid: uuid(p.eventUuid),
    variant: variant(p.variant),
    challenge: hash(p.challenge),
    txHash: p.txHash === null ? null : hash(p.txHash),
    ...(hasBenefit ? {benefitBit: benefitBit(p.benefitBit)} : {}),
  };
}
export const pendingKey = (userId: string, wallet: string) =>
  "pt:admission:" + CHAIN_ID + ":" + uuid(userId) + ":" + address(wallet).toLowerCase();

export function validateConfirmation(raw: unknown, pending: PendingEntry) {
  requirePass(typeof raw === "object" && raw !== null);
  const s = (raw as { status?: unknown }).status;
  const common = ["status", "challenge", "eventUuid"];
  const r = record(
    raw,
    s === "CONFIRMED"
      ? [
          ...common,
          "variant",
          ...(pending.benefitBit ? ["benefitBit"] : []),
          "transactionHash",
          "admittedAt",
          "blockNumber",
          "blockHash",
        ]
      : s === "REVERTED"
        ? [...common, "transactionHash", "blockNumber"]
        : common,
  );
  requirePass(
    uuid(r.eventUuid) === pending.eventUuid &&
      hash(r.challenge) === pending.challenge,
  );
  if (s === "UNCONFIRMED") return { status: s } as const;
  requirePass(s === "CONFIRMED" || s === "REVERTED");
  const txHash = hash(r.transactionHash),
    blockNumber = String(uint(r.blockNumber));
  requirePass(!pending.txHash || txHash === pending.txHash);
  if (s === "REVERTED") return { status: s, txHash, blockNumber } as const;
  requirePass(r.variant === pending.variant && uint(r.admittedAt) > 0n &&
    (pending.benefitBit ? benefitBit(r.benefitBit) === pending.benefitBit : true));
  return {
    status: s,
    txHash,
    blockNumber,
    blockHash: hash(r.blockHash),
    admittedAt: String(r.admittedAt),
    benefitBit: pending.benefitBit ?? 0,
  } as const;
}
