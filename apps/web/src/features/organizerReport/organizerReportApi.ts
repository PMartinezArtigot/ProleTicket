import { CHAIN_ID } from "../../config/network";
import type { StaffEvent } from "../venueStaff/staffApi";

const counts = [
  "capacity",
  "configuredCapacity",
  "reserved",
  "paymentPending",
  "issued",
  "pendingListings",
  "activeListings",
  "expiredUnreconciled",
  "completedResales",
  "entries",
  "benefitsConsumed",
] as const;
type Counts = Record<(typeof counts)[number], number>;
const bands = ["SUPPRESSED", "5-9", "10-19", "20-49", "50-99", "100+"] as const;
export type AssistanceBand = (typeof bands)[number];
export type EventReport = Counts & {
  asOf: string;
  verifiedBlock: string;
  status: string;
  primaryFaceValueMinor: string;
  resaleVolumeMinor: string;
  assistanceBand: AssistanceBand;
};

export function validateReport(event: StaffEvent, value: unknown): EventReport {
  if (!value || typeof value !== "object")
    throw new Error("Invalid event report");
  const r = value as Record<string, unknown>;
  const same = (v: unknown, expected: string) =>
    typeof v === "string" && v.toLowerCase() === expected.toLowerCase();
  if (
    r.eventUuid !== event.eventUuid ||
    r.managerDeploymentUuid !== event.managerDeploymentUuid ||
    r.eventId !== event.eventId ||
    r.chainId !== CHAIN_ID ||
    event.chainId !== CHAIN_ID ||
    !same(r.manager, event.manager) ||
    r.userId !== event.userId ||
    !same(r.address, event.address)
  )
    throw new Error(
      "Event or session changed; refresh the organizer workspace",
    );
  if (
    r.source !== "RECORDED_EVIDENCE" ||
    typeof r.status !== "string" ||
    !["DRAFT", "PUBLISHED", "CANCELLED", "COMPLETED"].includes(r.status) ||
    typeof r.asOf !== "string" ||
    !Number.isFinite(Date.parse(r.asOf)) ||
    typeof r.verifiedBlock !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(r.verifiedBlock) ||
    !bands.includes(r.assistanceBand as AssistanceBand)
  )
    throw new Error("Invalid report evidence");
  const n = Object.fromEntries(
    counts.map((key) => {
      const v = r[key];
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
        throw new Error("Invalid report count");
      return [key, v];
    }),
  ) as Counts;
  if (
    n.capacity === 0 ||
    n.configuredCapacity > n.capacity ||
    n.issued > n.configuredCapacity ||
    n.entries > n.issued ||
    n.benefitsConsumed > n.entries * 6
  )
    throw new Error("Inconsistent report evidence");
  const money = (key: string) => {
    const v = r[key];
    if (typeof v !== "string" || !/^(0|[1-9][0-9]*)$/.test(v))
      throw new Error("Invalid report amount");
    return v;
  };
  return {
    ...n,
    asOf: r.asOf,
    status: r.status,
    verifiedBlock: r.verifiedBlock,
    primaryFaceValueMinor: money("primaryFaceValueMinor"),
    resaleVolumeMinor: money("resaleVolumeMinor"),
    assistanceBand: r.assistanceBand as AssistanceBand,
  };
}

export async function loadEventReport(
  event: StaffEvent,
  signal: AbortSignal,
): Promise<EventReport> {
  const response = await fetch(
    "/api/venue-staff/events/" +
      encodeURIComponent(event.eventUuid) +
      "/report",
    {
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: {
        "X-Expected-User-Id": event.userId,
        "X-Expected-Wallet": event.address,
      },
    },
  );
  const result = await response.json().catch(() => null);
  if (!response.ok || !result)
    throw new Error(
      typeof result?.error === "string"
        ? result.error
        : "Event report request failed (HTTP " + response.status + ")",
    );
  return validateReport(event, result);
}

export function formatReportMoney(raw: string) {
  const cents = BigInt(raw);
  return (
    "€" +
    (cents / 100n).toLocaleString("en-IE") +
    "." +
    String(cents % 100n).padStart(2, "0")
  );
}
