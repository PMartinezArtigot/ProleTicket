import type { Session } from "../checkout/checkoutApi";
import type { AdmissionTicket, StaffChallenge } from "./admissionPassPolicy";
import type { Hex } from "viem";

export class AdmissionRequestError extends Error {}

async function request(path: string, u: Session, body: object, signal: AbortSignal) {
  const start = performance.now();
  const r = await fetch("/api/admission/holder/" + path, {
    method: "POST", credentials: "same-origin", cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    headers: {
      "Content-Type": "application/json",
      "X-Expected-User-Id": u.userId, "X-Expected-Wallet": u.address,
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    // Never echo raw response bodies: they may contain private request information.
    const msg: Record<number, string> = {
      400: "Invalid admission request; obtain a new staff challenge",
      401: "Session changed or expired; sign in again",
      403: "Your account cannot use this admission credential",
      404: "Ticket or staff challenge not found",
      409: "Admission unavailable: check the entry window, ownership and challenge expiry",
      429: "Too many requests; wait before retrying",
    };
    throw new AdmissionRequestError(msg[r.status] ?? `Admission service unavailable (HTTP ${r.status})`);
  }
  const data = await r.json() as unknown;
  const serverDate = r.headers.get("Date");
  const serverAt = serverDate ? Date.parse(serverDate) : NaN;
  return { data, serverAt: Number.isFinite(serverAt) ? serverAt : null, elapsedMs: performance.now() - start };
}
export function preparePass(u: Session, t: AdmissionTicket, c: StaffChallenge, signal: AbortSignal) {
  return request("prepare", u, { challenge: c.challenge, orderId: t.orderId, ownerGeneration: t.ownerGeneration }, signal);
}
export async function authorizePass(u: Session, challenge: Hex, signature: Hex, signal: AbortSignal) {
  return (await request("authorize", u, { challenge, signature }, signal)).data;
}
