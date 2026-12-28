import { frontendNetwork } from "../../config/network";
import type { Address, Hex } from "viem";
export interface Props {
  userId: string;
  address: string;
  chainId: number;
}
export type Kind = "CREATE" | "CATEGORY" | "SEATS" | "PUBLISH";
export interface EventRow {
  id: string;
  title: string;
  venue: string;
  description: string;
  variant: "ERC721" | "ERC1155";
  contract_address: Address;
  deployment_uuid: string;
  event_id: string | null;
  creation_tx_hash: Hex | null;
  publication_tx_hash: Hex | null;
  config: {
    maxSupply: string;
    saleStartsAt: string;
    saleEndsAt: string;
    resaleEndsAt: string;
    admissionStartsAt: string;
    admissionEndsAt: string;
  };
}
export interface Category {
  id: string;
  name: string;
  description: string;
  category_id: string | null;
  max_supply: string;
  face_value_minor: string;
  max_resale_price_minor: string;
  assigned_seating: boolean;
  benefits_mask: number;
  creation_tx_hash: Hex | null;
  configured_seats: string;
  confirmed_seats: string;
}
export interface Batch {
  id: string;
  category_uuid: string;
  registration_tx_hash: Hex | null;
  seat_count: string;
  sealed_at: string | null;
}
export interface Seat {
  id: string;
  category_uuid: string;
  batch_uuid: string;
  section_code: string;
  row_label: string;
  seat_label: string;
  wheelchair_accessible: boolean;
  companion_seat: boolean;
  registration_confirmed: boolean;
}
export interface Attempt {
  kind: Kind;
  target_id: string;
  tx_hash: Hex;
  status: string;
  detail: string | null;
}
export interface Identity {
  userId: string;
  address: string;
  chainId: number;
}
export interface Detail extends Identity {
  event: EventRow;
  categories: Category[];
  batches: Batch[];
  seats: Seat[];
  benefits: { category_uuid: string; benefit_bit: number; description: string }[];
  attempts: Attempt[];
  chainStatus: string;
}
export interface List extends Identity {
  events: EventRow[];
  hasMore: boolean;
}
export interface Prepared {
  eventId: string;
  targetId: string;
  kind: Kind;
  chainId: number;
  account: Address;
  to: Address;
  data: Hex;
  value: string;
}
export interface Result {
  status: string;
  detail?: string;
  onchainId?: string;
}
export const bits = [
  [1, "Priority entrance"],
  [2, "VIP lounge"],
  [4, "Merchandise"],
  [8, "Meet and greet"],
  [16, "Parking"],
  [32, "Backstage access"],
] as const;
export const root = "/api/events-v2";
export const hashPattern = /^0x[0-9a-fA-F]{64}$/;
export const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
export const msg = (e: unknown) => (e instanceof Error ? e.message : "Unexpected error");
export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d) throw new Error(d?.error ?? `HTTP ${r.status}`);
  return d as T;
}
export const post = <T>(url: string, b: object) =>
  api<T>(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
export const field = (f: FormData, n: string) => String(f.get(n) ?? "");
export function minor(s: string) {
  const m = /^(0|[1-9][0-9]{0,5})(?:\.([0-9]{1,2}))?$/.exec(s.trim());
  if (!m) throw new Error("Use EUR with up to two decimal places");
  return (BigInt(m[1]) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"))).toString();
}
export function eur(s: string) {
  const n = BigInt(s);
  return `€${n / 100n}.${String(n % 100n).padStart(2, "0")}`;
}
export function epoch(s: string) {
  const t = new Date(s).getTime();
  if (!Number.isFinite(t) || t <= 0) throw new Error("Invalid date");
  return Math.floor(t / 1000).toString();
}
export function local(ms: number) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
export function seatsFromText(s: string) {
  return s
    .split(/\r?\n/)
    .filter((x) => x.trim())
    .map((line) => {
      const [row, seat, flags = "", ...rest] = line.split(",").map((x) => x.trim());
      if (!row || !seat || rest.length || !["", "W", "C", "WC", "CW"].includes(flags.toUpperCase()))
        throw new Error("Each line must be ROW,SEAT[,W/C/WC]");
      return {
        row,
        seat,
        wheelchairAccessible: flags.toUpperCase().includes("W"),
        companionSeat: flags.toUpperCase().includes("C"),
      };
    });
}
export const guardKey = (p: Props, e: EventRow, kind: Kind, target: string) =>
  `pt:v2:${frontendNetwork.testnet ? frontendNetwork.chainId + ":" : ""}${p.userId}:${p.address.toLowerCase()}:${e.deployment_uuid}:${e.id}:${kind}:${target}`;
export function stored(key: string) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "STORAGE_UNAVAILABLE";
  }
}
export function setStored(key: string, val: string) {
  if (val) localStorage.setItem(key, val);
  else localStorage.removeItem(key);
}
export function verifyIdentity(d: Identity, p: Props) {
  if (p.chainId !== frontendNetwork.chainId || d.userId !== p.userId || !same(d.address, p.address) || d.chainId !== p.chainId)
    throw new Error("Session changed; sign in again");
}
