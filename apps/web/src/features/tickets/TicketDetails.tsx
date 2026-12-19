import { Link } from "react-router-dom";
import { money } from "../checkout/checkoutApi";
import ManageAssistance from "./ManageAssistance";
import type { Ticket } from "./ticketsApi";
const BENEFITS = [
  { bit: 1, label: "Priority entrance" },
  { bit: 2, label: "VIP lounge" },
  { bit: 4, label: "Merchandise" },
  { bit: 8, label: "Meet and greet" },
  { bit: 16, label: "Parking" },
  { bit: 32, label: "Backstage access" },
];
const formatTime = (seconds: string) => new Date(Number(seconds) * 1000).toLocaleString();
export default function TicketDetails({
  ticket: t,
  busy,
  onSave,
}: {
  ticket: Ticket;
  busy: boolean;
  onSave: (t: Ticket, values: number[]) => void;
}) {
  return (
    <div className="ptt-detail">
      <h3>Purchase and ticket policy</h3>
      <dl className="ptt-dl">
        <dt>Face value</dt>
        <dd>{money(t.faceValueMinor)}</dd>
        <dt>Management fee</dt>
        <dd>{money(t.managementFeeMinor)}</dd>
        <dt>Simulated total</dt>
        <dd>{money(t.totalMinor)}</dd>
        <dt>Resale price ceiling</dt>
        <dd>{money(t.maxResalePriceMinor)}</dd>
        <dt>Admission opens</dt>
        <dd>{formatTime(t.admissionStartsAt)}</dd>
        <dt>Admission closes</dt>
        <dd>{formatTime(t.admissionEndsAt)}</dd>
        <dt>Event status</dt>
        <dd>{t.eventStatus}</dd>
      </dl>
      <h3>VIP benefits</h3>
      {t.benefitsMask === 0 ? (
        <p>No additional benefits.</p>
      ) : (
        <ul>
          {BENEFITS.filter((b) => (b.bit & t.benefitsMask) !== 0).map((b) => (
            <li key={b.bit}>
              {b.label} — {(b.bit & t.consumedBenefitsMask) !== 0 ? "Used" : "Not consumed"}
            </li>
          ))}
        </ul>
      )}
      <h3>Blockchain evidence</h3>
      <dl className="ptt-dl">
        <dt>Contract</dt>
        <dd>
          <code>{t.contractAddress}</code>
        </dd>
        <dt>Issuance transaction</dt>
        <dd>
          <code>{t.transactionHash}</code>
        </dd>
      </dl>
      <div className="ptt-actions">
        <Link to={`/checkout?orderId=${encodeURIComponent(t.orderId)}`}>View original order</Link>
        <Link to={`/catalogue/${encodeURIComponent(t.eventId)}`}>Event catalogue</Link>
      </div>
      <h3>Personal assistance</h3>
      <ManageAssistance
        key={`${t.orderId}:${t.assistance?.revision ?? "closed"}`}
        ticket={t}
        busy={busy}
        onSave={onSave}
      />
      <p className="ptt-note">
        This is a verified ticket record, not an admission credential. QR entry is not enabled yet. Resale
        requests can be prepared from the ticket card.
      </p>
    </div>
  );
}
