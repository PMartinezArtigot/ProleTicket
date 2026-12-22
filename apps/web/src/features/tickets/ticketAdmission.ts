import type { Ticket } from "./ticketsApi";

export type AdmissionStatus =
  | { status: "AWAITING_RECONCILIATION" }
  | { status: "CONFIRMED"; transactionHash: string; blockNumber: string; admittedAt: string };

export function confirmedAdmission(ticket: Pick<Ticket, "state" | "redeemed" | "admission">) {
  const record = ticket.admission;
  if (
    ticket.state !== "REDEEMED" ||
    !ticket.redeemed ||
    record?.status !== "CONFIRMED" ||
    !/^0x[0-9a-f]{64}$/i.test(record.transactionHash) ||
    !/^[1-9][0-9]*$/.test(record.blockNumber) ||
    !/^[1-9][0-9]*$/.test(record.admittedAt) ||
    !Number.isSafeInteger(Number(record.admittedAt)) ||
    Number(record.admittedAt) > 8640000000000
  )
    return null;
  return record;
}
export function ticketStatusLabel(ticket: Pick<Ticket, "state" | "redeemed" | "admission" | "eventStatus">) {
  if (ticket.redeemed || ticket.state === "REDEEMED")
    return confirmedAdmission(ticket)
      ? "Redeemed — admission confirmed"
      : "Redeemed — receipt awaiting reconciliation";
  if (ticket.eventStatus === "CANCELLED" || ticket.state === "EVENT_CANCELLED") return "Event cancelled";
  if (ticket.eventStatus === "COMPLETED") return "Event completed";
  return "Issued";
}
