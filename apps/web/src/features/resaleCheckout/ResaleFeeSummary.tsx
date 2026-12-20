import { eur } from "../resaleCatalogue/resaleCatalogueApi";
import { secondsLeft } from "./resaleCheckoutApi";
import type { Quote } from "./resaleCheckoutApi";
export default function ResaleFeeSummary({
  quote,
  now,
}: {
  quote: Quote;
  now: number;
}) {
  return (
    <section className="ptrb-panel">
      <h2>Price breakdown</h2>
      <dl className="ptrb-facts">
        <dt>Seller asking price</dt>
        <dd>{eur(quote.priceMinor)}</dd>
        <dt>Listing gas recovery (actual)</dt>
        <dd>{eur(quote.listingAllocationMinor)}</dd>
        <dt>Settlement gas (estimated with buffer)</dt>
        <dd>{eur(quote.gasFeeMinor)}</dd>
        <dt>Platform administration</dt>
        <dd>{eur(quote.adminMinor)}</dd>
        <dt>Management fee subtotal</dt>
        <dd>{eur(quote.managementFeeMinor)}</dd>
      </dl>
      <div className="ptrb-total">
        <span>Total (mock EUR)</span>
        <strong>{eur(quote.totalMinor)}</strong>
      </div>
      <p className="ptrb-muted">
        Quote{" "}
        {secondsLeft(quote.expiresAt, now) > 0
          ? `expires in ${secondsLeft(quote.expiresAt, now)}s`
          : "expired"}
        . No real payment or ETH is taken.
      </p>
    </section>
  );
}
