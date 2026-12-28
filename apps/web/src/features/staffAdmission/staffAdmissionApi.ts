import { CHAIN_ID } from "../../config/network";
import type { Session } from "../checkout/checkoutApi";
import { requirePass, same } from "../admissionPass/admissionPassPolicy";
import type { AdmissionPacket } from "../admissionPass/admissionPassPolicy";
import type { PendingEntry } from "./staffAdmissionPolicy";

export async function matchingStaffSession(
  address: string,
  chainId: number | undefined,
  signal: AbortSignal,
) {
  const response = await fetch("/api/auth/me", {
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  requirePass(response.ok, "Sign in as venue staff in My workspace");
  const { user } = (await response.json()) as { user: Session | null };
  requirePass(
    user &&
      chainId === CHAIN_ID &&
      user.chainId === CHAIN_ID &&
      same(user.address, address) &&
      user.roles.includes("VENUE_STAFF"),
    "Sign in as the connected venue staff wallet on the selected network",
  );
  return user;
}
export class StaffAdmissionError extends Error {}
async function request(
  path: string,
  u: Session,
  body: object,
  signal: AbortSignal,
) {
  const start = performance.now();
  const r = await fetch("/api/admission/staff/" + path, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    headers: {
      "Content-Type": "application/json",
      "X-Expected-User-Id": u.userId,
      "X-Expected-Wallet": u.address,
    },
    body: JSON.stringify(body),
  });
  const errors: Record<number, string> = {
    400: "Invalid admission request.",
    401: "Session expired. Sign in again.",
    403: "Staff authorization or event permission unavailable.",
    404: "Admission challenge or credential unavailable.",
    409: "Admission state changed, the challenge expired, or the ticket is no longer eligible.",
    429: "Too many admission requests; wait before retrying.",
  };
  if (!r.ok)
    throw new StaffAdmissionError(
      errors[r.status] ?? `Admission service unavailable (HTTP ${r.status}).`,
    );
  const data: unknown = await r.json();
  const serverAt = Date.parse(r.headers.get("Date") ?? "");
  return {
    data,
    serverAt: Number.isFinite(serverAt) ? serverAt : null,
    elapsedMs: performance.now() - start,
  };
}
export const listStaffEvents = (
  u: Session,
  after: string | null,
  signal: AbortSignal,
) => request("events", u, after ? { after } : {}, signal);
export const createStaffChallenge = (
  u: Session,
  eventUuid: string,
  signal: AbortSignal,
  benefitBit = 0,
) => request("challenges", u, { eventUuid, ...(benefitBit ? {benefitBit} : {}) }, signal);
export const verifyHolder = (
  u: Session,
  packet: AdmissionPacket,
  signal: AbortSignal,
) =>
  request(
    "verify",
    u,
    { challenge: packet.challenge, signature: packet.signature },
    signal,
  );
export const confirmEntry = (
  u: Session,
  p: PendingEntry,
  signal: AbortSignal,
) =>
  request(
    "confirm",
    u,
    { challenge: p.challenge, ...(p.txHash ? { txHash: p.txHash } : {}) },
    signal,
  );
