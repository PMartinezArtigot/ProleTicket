import { Link, useLocation, useParams } from "react-router-dom";
import {
  benefits,
  eur,
  formatTime,
  listingDetailPath,
} from "./resaleCatalogueApi";
import type { ListingDetail } from "./resaleCatalogueApi";
import { useResaleCatalogue } from "./useResaleCatalogue";
import "./resaleCatalogue.css";

function Detail({ id }: { id: string }) {
  const location = useLocation();
  const { data, error, loading, refresh } = useResaleCatalogue<ListingDetail>(
    listingDetailPath(id),
  );
  const l = data?.listing;
  return (
    <main className="ptrc">
      <Link to={"/resale" + location.search}>← Back to resale listings</Link>
      {loading && <p role="status">Verifying this listing…</p>}
      {error && (
        <div role="alert" className="ptrc-error">
          {error}{" "}
          <button type="button" className="ptrc-secondary" onClick={refresh}>
            Retry
          </button>
        </div>
      )}
      {l && l.id === id && (
        <>
          <header className="ptrc-header">
            <h1>{l.title}</h1>
            <p>
              {l.venue} · {formatTime(l.admissionStartsAt)}
            </p>
            <Link to={`/catalogue/${encodeURIComponent(l.eventId)}`}>
              View event details
            </Link>
          </header>
          <div className="ptrc-detail-grid">
            <section className="ptrc-panel">
              <div className="ptrc-card-top">
                <h2>Ticket details</h2>
                <span className="ptrc-available">Verified available</span>
              </div>
              <dl className="ptrc-facts">
                <dt>Category</dt>
                <dd>{l.category}</dd>
                <dt>Ticket standard</dt>
                <dd>{l.variant === "ERC721" ? "ERC-721" : "ERC-1155"}</dd>
                <dt>Seating</dt>
                <dd>
                  {l.seat
                    ? `Section ${l.seat.section} · Row ${l.seat.row} · Seat ${l.seat.label}`
                    : "General admission — unassigned"}
                </dd>
                <dt>Original face value</dt>
                <dd>{eur(l.faceValueMinor)}</dd>
                <dt>Listing expires</dt>
                <dd>{formatTime(l.expiresAt)}</dd>
              </dl>
              <h3>Remaining ticket benefits</h3>
              {l.benefitsMask ? (
                <ul>
                  {benefits
                    .filter((x) => (l.benefitsMask & x.bit) !== 0)
                    .map((x) => (
                      <li key={x.bit}>{x.label}</li>
                    ))}
                </ul>
              ) : (
                <p>No additional benefits.</p>
              )}
              <p className="ptrc-muted">
                Availability checked at block {data.verifiedBlock}.
              </p>
              <button
                type="button"
                onClick={refresh}
                className="ptrc-secondary"
              >
                Refresh availability
              </button>
            </section>
            <section className="ptrc-panel ptrc-review">
              <h2>Review purchase</h2>
              <div className="ptrc-price">
                <span>Seller asking price</span>
                <strong>{eur(l.priceMinor)}</strong>
              </div>
              <p>
                Management fees and the final total will be calculated at
                checkout.
              </p>
              <p>
                No ticket is reserved at this stage. Availability may change.
              </p>
              {l.checkoutEnabled ? (
                <Link className="ptrc-primary" to={`/resale/${l.id}/checkout`}>
                  Continue to checkout
                </Link>
              ) : (
                <>
                  <button className="ptrc-primary" disabled>
                    Continue to checkout
                  </button>
                  <p className="ptrc-muted">
                    Checkout is available only in the local mock environment.
                  </p>
                </>
              )}
            </section>
          </div>
        </>
      )}
    </main>
  );
}
export default function ResaleListingDetail() {
  const { listingId } = useParams();
  return listingId ? (
    <Detail key={listingId.toLowerCase()} id={listingId.toLowerCase()} />
  ) : (
    <main className="ptrc">
      <p>Listing not found.</p>
      <Link to="/resale">Back to resale listings</Link>
    </main>
  );
}
