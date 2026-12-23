import { canPrepareAdmission, canPrepareBenefit } from "../admissionPass/admissionPassPolicy";
import type { Listing } from "../resale/resaleApi";
import { money } from "../checkout/checkoutApi";
import { formatSeconds } from "../resale/resaleWallet";
import { currentSellerListing } from "./ticketListing";
import { ticketStatusLabel } from "./ticketAdmission";
import TicketDetails from "./TicketDetails";
import type { Ticket } from "./ticketsApi";
export default function TicketCard({
  ticket: t,
  busy,
  onSave,
  onSell,
  onManage,
  onAdmission,
}: {
  ticket: Ticket;
  busy: boolean;
  onSave: (t: Ticket, values: number[]) => void;
  onSell: () => void;
  onManage: (listing: Listing) => void;
  onAdmission?: () => void;
}) {
  const listing = currentSellerListing(t);
  const state = ticketStatusLabel(t);
  return (
    <article className="ptt-ticket">
      <header className="ptt-ticket-header">
        <div className="ptt-eyebrow">
          {t.variant === "ERC721" ? "ERC-721" : "ERC-1155"} · Token #{t.tokenId}
        </div>
        <h2>{t.title}</h2>
        <p>{t.venue}</p>
        <p className="ptt-status">
          {state} · {t.purchaseSource === "RESALE" ? "Resale purchase" : "Primary purchase"}
        </p>
      </header>
      <div className="ptt-ticket-body">
        <h3>{t.category}</h3>
        {t.seat ? (
          <>
            <p>
              Section {t.seat.section} · Row {t.seat.row} · Seat {t.seat.label}
            </p>
            {t.seat.accessible && <p>Wheelchair-accessible space</p>}
            {t.seat.companion && <p>Companion seat</p>}
          </>
        ) : (
          <p>General admission · No assigned seat</p>
        )}
        <p className="ptt-note">Ownership verified at the displayed blockchain snapshot.</p>
        {onAdmission && (canPrepareAdmission(t) || canPrepareBenefit(t)) && (
          <div className="pta-ticket-action">
            <button type="button" disabled={busy} onClick={onAdmission}>{t.redeemed ? "Claim VIP benefit" : "Show admission pass"}</button>
          </div>
        )}
        {!t.redeemed && t.state !== "REDEEMED" && (
          <div className="pts-sell-action">
            {listing?.status === "ACTIVE" ? (
              <>
                <span>
                  {listing.registration === "EXPIRY_AWAITING_RECONCILIATION"
                    ? "Expired — awaiting reconciliation"
                    : listing.registration === "RECONCILE"
                      ? "Listing awaiting reconciliation"
                      : "Listed for resale"}{" "}
                  · {money(listing.priceMinor)}
                </span>
                <span className="ptt-note">Listing expiry · {formatSeconds(listing.expiresAt)}</span>
                <button type="button" disabled={busy} onClick={() => onManage(listing)}>
                  Manage cancellation
                </button>
              </>
            ) : listing?.status === "PENDING" ? (
              <p className="ptt-note">
                Registration pending. Refresh your tickets after confirmation to manage cancellation.
              </p>
            ) : (
              <button
                type="button"
                className="ptt-secondary"
                disabled={busy || t.state !== "ISSUED" || t.redeemed || t.eventStatus !== "PUBLISHED"}
                onClick={onSell}
              >
                Sell ticket
              </button>
            )}
          </div>
        )}
        <details>
          <summary>Ticket details and personal assistance</summary>
          <TicketDetails ticket={t} busy={busy} onSave={onSave} />
        </details>
      </div>
    </article>
  );
}
