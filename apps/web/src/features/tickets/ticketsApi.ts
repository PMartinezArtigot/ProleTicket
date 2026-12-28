import { CHAIN_ID } from "../../config/network";
import { api, identity, type Session } from "../checkout/checkoutApi";
import type { Listing } from "../resale/resaleApi";
import type { AdmissionStatus } from "./ticketAdmission";
export interface Ticket {
  admission?: AdmissionStatus | null;
  sellerListing?: Listing | null;
  orderId: string;
  ownerGeneration: string;
  purchaseSource: "PRIMARY" | "RESALE";
  resaleListingId: string | null;
  settlementTransactionHash: string | null;
  purchasePriceMinor: string;
  eventId: string;
  title: string;
  venue: string;
  category: string;
  variant: "ERC721" | "ERC1155";
  contractAddress: string;
  tokenId: string;
  transactionHash: string;
  state: "ISSUED" | "REDEEMED" | "EVENT_CANCELLED";
  eventStatus: string;
  redeemed: boolean;
  admissionStartsAt: string;
  admissionEndsAt: string;
  seat: {
    section: string;
    row: string;
    label: string;
    accessible: boolean;
    companion: boolean;
  } | null;
  faceValueMinor: string;
  maxResalePriceMinor: string;
  managementFeeMinor: string;
  totalMinor: string;
  benefitsMask: number;
  consumedBenefitsMask: number;
  assistance: { selections: number[]; revision: number } | null;
  canEditAssistance: boolean;
}
export interface TicketPage {
  tickets: Ticket[];
  nextCursor: string | null;
  verifiedBlock: string;
  verifiedBlockHash: string;
}
export async function matchingSession(address: string, chainId: number | undefined) {
  const { user } = await api<{ user: Session }>("/api/auth/me");
  if (
    !user ||
    chainId !== CHAIN_ID ||
    user.chainId !== CHAIN_ID ||
    user.address.toLowerCase() !== address.toLowerCase() ||
    !user.roles.includes("CUSTOMER")
  )
    throw new Error("Sign in as the connected customer on the selected network in My workspace");
  return user;
}
async function request<T>(path: string, u: Session, body?: object) {
  const r = await fetch(`/api/my-tickets${path}`, {
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(60000),
    headers: {
      "X-Expected-User-Id": u.userId,
      "X-Expected-Wallet": u.address,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(typeof data?.error === "string" ? data.error : "Ticket request failed");
  return data as T;
}
export const fetchTickets = (u: Session, after: string | null) =>
  request<TicketPage>(`/mine${after ? `?after=${encodeURIComponent(after)}` : ""}`, u);
export const saveAssistance = (u: Session, t: Ticket, selections: number[]) =>
  request<{ revision: number }>(`/${encodeURIComponent(t.orderId)}/assistance`, u, {
    ...identity(u),
    expectedOwnerGeneration: t.ownerGeneration,
    expectedRevision: t.assistance?.revision ?? 0,
    selections,
  });
