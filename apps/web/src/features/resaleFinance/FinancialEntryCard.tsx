import { financialMoney as money, type FinancialEntry } from "./financialApi";

const kinds: Record<FinancialEntry["kind"], string> = {
  BUY: "Resale purchase",
  SALE: "Seller proceeds",
  CANCEL: "Listing cancellation",
  LIST: "Listing sponsorship",
};
const states: Record<string, string> = {
  ACTIVE: "Listed",
  FILLED: "Sold",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
  FAILED: "Registration failed",
  CAPTURED: "Captured · reconciliation pending",
  COMPLETED: "Completed",
  REVERSED: "Reversed",
  DECLINED: "Declined",
};
export default function FinancialEntryCard({
  entry: e,
}: {
  entry: FinancialEntry;
}) {
  const payer = e.kind === "BUY" || e.kind === "CANCEL";
  const final = e.status === "COMPLETED" || e.status === "REVERSED";
  return (
    <article className="ptf-entry">
      <header className="ptf-entry-header">
        <div>
          <h3>{kinds[e.kind]}</h3>
          <p>
            {e.title} · {e.variant === "ERC721" ? "ERC-721" : "ERC-1155"} #
            {e.tokenId}
          </p>
        </div>
        <span className="ptf-state" data-state={e.status}>
          {states[e.status] ?? e.status}
        </span>
      </header>
      <p className="ptf-date">{new Date(e.occurredAt).toLocaleString()}</p>
      <dl className="ptf-facts">
        {e.kind === "SALE" ? (
          <>
            <dt>Mock seller credit</dt>
            <dd className="ptf-credit">{money(e.sellerCreditMinor)}</dd>
          </>
        ) : null}
        {e.kind === "LIST" ? (
          <>
            <dt>Platform gas cost</dt>
            <dd>{money(e.gasCostMinor)}</dd>
            <dt>Recovered on sale</dt>
            <dd>{money(e.listingRecoveryMinor)}</dd>
            <dt>Charged to seller for registration</dt>
            <dd>{money(e.chargedMinor)}</dd>
          </>
        ) : null}
        {payer && (
          <>
            {e.kind === "BUY" && (
              <>
                <dt>Ticket price (quoted)</dt>
                <dd>{money(e.priceMinor)}</dd>
              </>
            )}
            <dt>Captured amount</dt>
            <dd>{money(e.chargedMinor)}</dd>
            <dt>Operation gas budget</dt>
            <dd>{money(e.gasBudgetMinor)}</dd>
            {final && (
              <>
                <dt>Actual operation gas cost</dt>
                <dd>{money(e.gasCostMinor)}</dd>
              </>
            )}
            {e.status === "COMPLETED" && (
              <>
                {e.kind === "BUY" && (
                  <>
                    <dt>Listing gas recovery</dt>
                    <dd>{money(e.listingRecoveryMinor)}</dd>
                    <dt>Platform admin fee</dt>
                    <dd>{money(e.adminMinor)}</dd>
                  </>
                )}
                <dt>Unused gas refund (mock)</dt>
                <dd>{money(e.gasRefundMinor)}</dd>
              </>
            )}
            {e.status === "REVERSED" && (
              <>
                <dt>Full reversal (mock)</dt>
                <dd>{money(e.reversalMinor)}</dd>
              </>
            )}
            <dt>
              {e.status === "CAPTURED"
                ? "Pending captured balance"
                : "Net amount paid"}
            </dt>
            <dd>{money(String(-BigInt(e.netMinor)))}</dd>
          </>
        )}
      </dl>
      {e.status === "CAPTURED" && (
        <p className="ptt-note">
          No seller credit or unused-gas refund is posted until the receipt is
          confirmed.
        </p>
      )}
      {e.kind === "SALE" && (
        <p className="ptt-note">
          Recorded simulated proceeds; no real banking transfer.
        </p>
      )}
      <details>
        <summary>References</summary>
        <dl className="ptf-facts">
          <dt>Listing</dt>
          <dd>
            <code>{e.listingId}</code>
          </dd>
          {e.reservationId && (
            <>
              <dt>Reservation</dt>
              <dd>
                <code>{e.reservationId}</code>
              </dd>
            </>
          )}
          {e.paymentReference && (
            <>
              <dt>Mock payment</dt>
              <dd>
                <code>{e.paymentReference}</code>
              </dd>
            </>
          )}
        </dl>
      </details>
    </article>
  );
}
