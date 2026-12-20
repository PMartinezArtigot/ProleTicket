import { money } from "../checkout/checkoutApi";
import { formatSeconds } from "./resaleWallet";
import type { Listing } from "./resaleApi";
const labels: Record<string, string> = {
  AWAITING_RELAY: "Awaiting blockchain registration",
  AUTHORIZATION_EXPIRED: "Authorization expired — prepare a new request",
  RECONCILE: "Blockchain result awaiting reconciliation",
  EXPIRY_AWAITING_RECONCILIATION: "Expired — awaiting reconciliation",
  ACTIVE: "Registration confirmed",
  FAILED: "Registration failed",
  FILLED: "Sold",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
};
export default function ListingStatus({ listing: l }: { listing: Listing }) {
  return (
    <article className="pts-record">
      <div className="pts-record-heading">
        <strong>
          {l.variant === "ERC721" ? "ERC-721" : "ERC-1155"} · Token #{l.tokenId}
        </strong>
        <span className="pts-status" data-status={l.status}>
          {labels[l.registration] ?? l.status}
        </span>
      </div>
      <dl className="pts-facts">
        <dt>Asking price</dt>
        <dd>{money(l.priceMinor)}</dd>
        <dt>Listing expires</dt>
        <dd>{formatSeconds(l.expiresAt)}</dd>
        {l.status === "PENDING" && (
          <>
            <dt>Signature expires</dt>
            <dd>{formatSeconds(l.signatureDeadline)}</dd>
          </>
        )}
        <dt>Listing reference</dt>
        <dd>
          <code>{l.id}</code>
        </dd>
      </dl>
      {l.status === "PENDING" && l.registration === "AWAITING_RELAY" && (
        <p className="pts-note">
          Your request is saved. The ticket remains yours until a future resale
          settles. The sponsored relayer registers it on the blockchain. Refresh
          listings to check confirmation. An unsigned request can expire after
          its authorization deadline.
        </p>
      )}
    </article>
  );
}
