import { encodeFunctionData, getAddress, parseAbi, parseAbiItem, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { z } from "zod";

export class StaffError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function demand(ok: unknown, message: string, status = 409): asserts ok {
  if (!ok) throw new StaffError(status, message);
}
export const equal = (a: string | null | undefined, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();
export const uuidSchema = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
export const walletSchema = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/i)
  .transform((v) => getAddress(v.toLowerCase()))
  .refine((v) => v !== zeroAddress);
export const txHashSchema = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/i)
  .transform((v) => v.toLowerCase() as Hex)
  .refine((v) => v !== zeroHash);
export const changeSchema = z.object({ scanner: walletSchema, approved: z.boolean() }).strict();
export const reconcileSchema = changeSchema.extend({ txHash: txHashSchema.optional() }).strict();
export const listSchema = z
  .object({ offset: z.coerce.number().int().min(0).max(100000).default(0) })
  .strict();
export function parse<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const r = schema.safeParse(raw);
  demand(r.success, "Invalid venue staff request", 400);
  return r.data;
}
export function eventNumber(raw: string) {
  demand(/^[1-9][0-9]{0,77}$/.test(raw) && BigInt(raw) < 1n << 256n, "Invalid event identifier", 503);
  return BigInt(raw);
}
export const scannerAbi = parseAbi([
  "function setScannerRole(uint256 eventId,address scanner,bool approved)",
  "function hasScannerPermission(uint256 eventId,address scanner) view returns (bool)",
  "function isScannerAuthorized(uint256 eventId,address scanner) view returns (bool)",
  "event ScannerAuthorized(uint256 indexed eventId,address indexed scanner,bool approved)",
]);
export const scannerEvent = parseAbiItem(
  "event ScannerAuthorized(uint256 indexed eventId,address indexed scanner,bool approved)",
);
export function scannerData(eventId: bigint, scanner: Address, approved: boolean): Hex {
  demand(
    eventId > 0n && eventId < 1n << 256n && !equal(scanner, zeroAddress),
    "Invalid scanner assignment",
    400,
  );
  return encodeFunctionData({
    abi: scannerAbi,
    functionName: "setScannerRole",
    args: [eventId, scanner, approved],
  });
}
export interface PermissionLog {
  scanner: Address;
  approved: boolean;
  txHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
}
export function latestByScanner(logs: readonly PermissionLog[]) {
  const result = new Map<string, PermissionLog>();
  for (const log of logs) {
    const key = log.scanner.toLowerCase(),
      old = result.get(key);
    if (
      !old ||
      log.blockNumber > old.blockNumber ||
      (log.blockNumber === old.blockNumber && log.logIndex > old.logIndex)
    )
      result.set(key, log);
  }
  return result;
}
export interface ScopeIdentity {
  eventUuid: string;
  managerDeploymentUuid: string;
  eventId: bigint;
  manager: Address;
  organizer: Address;
  administrator: Address;
}
export interface ReceiptIdentity {
  hash: Hex;
  from: Address;
  to: Address | null;
  input: Hex;
  value: bigint;
  blockNumber: bigint | null;
  blockHash: Hex | null;
}
export function checkScannerTransaction(scope: ScopeIdentity, log: PermissionLog, tx: ReceiptIdentity) {
  demand(
    equal(tx.hash, log.txHash) &&
      equal(tx.to, scope.manager) &&
      tx.value === 0n &&
      tx.blockNumber === log.blockNumber &&
      equal(tx.blockHash, log.blockHash) &&
      equal(tx.input, scannerData(scope.eventId, log.scanner, log.approved)),
    "Scanner transaction identity mismatch",
  );
  demand(
    equal(tx.from, scope.organizer) || (!log.approved && equal(tx.from, scope.administrator)),
    "Unexpected scanner transaction sender",
  );
}
export interface Evidence {
  id: string;
  event_uuid: string;
  manager_deployment_uuid: string;
  event_id: string;
  staff_wallet: Address;
  staff_user_id: string | null;
  approved: boolean;
  tx_hash: Hex;
  block_number: string;
  block_hash: Hex;
  log_index: number;
  tx_sender: Address;
}
export function matchesEvidence(
  e: Evidence | undefined,
  log: PermissionLog | undefined,
  scope: ScopeIdentity,
) {
  return !!(
    e &&
    log &&
    e.event_uuid === scope.eventUuid &&
    e.manager_deployment_uuid === scope.managerDeploymentUuid &&
    e.event_id === String(scope.eventId) &&
    equal(e.staff_wallet, log.scanner) &&
    e.approved === log.approved &&
    equal(e.tx_hash, log.txHash) &&
    e.block_number === String(log.blockNumber) &&
    equal(e.block_hash, log.blockHash) &&
    e.log_index === log.logIndex
  );
}
export type AssignmentStatus = "ACTIVE" | "UNRECORDED" | "INELIGIBLE" | "REVOKED" | "EVENT_CLOSED";
export function assignmentStatus(
  scope: ScopeIdentity,
  log: PermissionLog | undefined,
  evidence: Evidence | undefined,
  chainApproved: boolean,
  eligibleUserId: string | null,
  eventAllowsPermission: boolean,
): AssignmentStatus {
  // False chain membership wins regardless of historical database evidence.
  if (!chainApproved) return "REVOKED";
  if (!log?.approved || !matchesEvidence(evidence, log, scope)) return "UNRECORDED";
  if (!eligibleUserId || evidence?.staff_user_id !== eligibleUserId) return "INELIGIBLE";
  return eventAllowsPermission ? "ACTIVE" : "EVENT_CLOSED";
}
