import { CHAIN_ID } from "../../config/network";
import type { Session } from "../checkout/checkoutApi";
export type Quote = {
  id: string;
  priceMinor: string;
  gasUnits: string;
  gasPriceWei: string;
  gasFeeMinor: string;
  listingAllocationMinor: string;
  adminMinor: string;
  managementFeeMinor: string;
  totalMinor: string;
  currency: "EUR";
  expiresAt: string;
  live: boolean;
};
export type Reservation = {
  id: string;
  listingId: string;
  status:
    | "HELD"
    | "DECLINED"
    | "EXPIRED"
    | "CAPTURED"
    | "COMPLETED"
    | "REVERSED";
  expiresAt: string;
  priceMinor: string;
  ticket: {
    title: string;
    venue: string;
    category: string;
    variant: string;
    seat: { section: string; row: string; label: string } | null;
  };
  quote: Quote | null;
  payment: {
    decision: "CAPTURED" | "DECLINED";
    reference: string;
    amountMinor: string;
    assistanceRequested: boolean;
  } | null;
};
export type Scenario = "APPROVE" | "DECLINE";
export function matchingSession(
  u: Session,
  address: string,
  chainId: number | undefined,
) {
  return (
    chainId === CHAIN_ID &&
    u.chainId === CHAIN_ID &&
    u.roles.includes("CUSTOMER") &&
    u.address.toLowerCase() === address.toLowerCase()
  );
}
async function json<T>(path: string, init: RequestInit = {}) {
  const r = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(60000),
    ...init,
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data)
    throw new Error(
      typeof data?.error === "string"
        ? data.error
        : `Request failed (HTTP ${r.status})`,
    );
  return data as T;
}
export async function customer(address: string, chainId: number | undefined) {
  const { user } = await json<{ user: Session }>("/api/auth/me");
  if (!user || !matchingSession(user, address, chainId))
    throw new Error(
      "Sign in as the connected customer on the selected network in My workspace.",
    );
  return user;
}
async function request<T>(u: Session, path: string, body?: object) {
  return json<T>("/api/resale-checkout" + path, {
    headers: {
      "X-Expected-User-Id": u.userId,
      "X-Expected-Wallet": u.address,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
}
export const status = (u: Session, listingId: string) =>
  request<{ reservation: Reservation | null }>(
    u,
    "/listing/" + encodeURIComponent(listingId),
  );
export const reserve = (u: Session, listingId: string, requestKey: string) =>
  request<Reservation>(u, "/reserve", { listingId, requestKey });
export const quote = (u: Session, reservationId: string) =>
  request<Quote>(u, "/quote", { reservationId });
export const pay = (
  u: Session,
  r: Reservation,
  q: Quote,
  scenario: Scenario,
  assistance: number[],
) =>
  request<Reservation>(u, "/pay", {
    reservationId: r.id,
    quoteId: q.id,
    totalMinor: q.totalMinor,
    scenario,
    accepted: true,
    assistance,
  });
export const secondsLeft = (expiresAt: string, now: number) =>
  Math.max(0, Math.floor((new Date(expiresAt).getTime() - now) / 1000));
export function canPay(
  r: Reservation,
  q: Quote | null,
  now: number,
  accepted: boolean,
  scenario: Scenario,
) {
  return (
    accepted &&
    r.status === "HELD" &&
    !!q &&
    q.live &&
    secondsLeft(q.expiresAt, now) > 0 &&
    secondsLeft(r.expiresAt, now) > (scenario === "APPROVE" ? 15 : 0)
  );
}
