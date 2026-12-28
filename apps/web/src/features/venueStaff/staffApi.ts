import { CHAIN_ID } from "../../config/network";
import type { Address, Hex } from "viem";
export interface StaffEvent {
  userId: string;
  address: string;
  chainId: number;
  eventUuid: string;
  managerDeploymentUuid: string;
  manager: string;
  eventId: string;
}
export interface StaffIdentity {
  eventUuid: string;
  managerDeploymentUuid: string;
  manager: Address;
  eventId: string;
  chainId: number;
  title: string;
  status: string;
  admissionOpen: boolean;
  canGrant: boolean;
  canRevoke: boolean;
  verifiedBlock: string;
  verifiedBlockHash: Hex;
}
export interface Assignment {
  scanner: Address;
  chainApproved: boolean;
  eligible: boolean;
  status: "ACTIVE" | "UNRECORDED" | "INELIGIBLE" | "REVOKED" | "EVENT_CLOSED";
  recorded: boolean;
  assignmentId: string | null;
  latestTxHash: Hex | null;
  latestApproved: boolean | null;
}
export interface Change {
  scanner: Address;
  approved: boolean;
}
export interface StaffPage extends StaffIdentity {
  assignments: Assignment[];
  nextOffset: number | null;
}
export interface PreparedChange extends StaffIdentity, Change {
  account: Address;
  to: Address;
  data: Hex;
  value: string;
}
export interface ReconciledChange extends StaffIdentity {
  assignment: Assignment;
}
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export function checkScope(event: StaffEvent, result: StaffIdentity) {
  if (
    result.eventUuid !== event.eventUuid ||
    result.managerDeploymentUuid !== event.managerDeploymentUuid ||
    result.eventId !== event.eventId ||
    result.chainId !== CHAIN_ID ||
    event.chainId !== CHAIN_ID ||
    !same(result.manager, event.manager)
  )
    throw new Error("Event or deployment changed; refresh the organizer dashboard");
}
async function request<T extends StaffIdentity>(event: StaffEvent, path: string, body?: object): Promise<T> {
  const r = await fetch("/api/venue-staff/events/" + encodeURIComponent(event.eventUuid) + path, {
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(60000),
    headers: {
      "X-Expected-User-Id": event.userId,
      "X-Expected-Wallet": event.address,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const result = await r.json().catch(() => null);
  if (!r.ok || !result)
    throw new Error(
      typeof result?.error === "string" ? result.error : "Venue staff request failed (HTTP " + r.status + ")",
    );
  checkScope(event, result);
  return result as T;
}
export const loadStaff = (event: StaffEvent, offset = 0) => request<StaffPage>(event, "?offset=" + offset);
export const prepareStaff = (event: StaffEvent, change: Change) =>
  request<PreparedChange>(event, "/prepare", change);
export const reconcileStaff = (event: StaffEvent, change: Change, txHash?: Hex) =>
  request<ReconciledChange>(event, "/reconcile", { ...change, ...(txHash ? { txHash } : {}) });
