import { Link } from "react-router-dom";
import { eur, formatTime } from "./resaleCatalogueApi";
import type { PublicListing } from "./resaleCatalogueApi";
export default function ResaleListingCard({
  listing: l,
  search,
}: {
  listing: PublicListing;
  search: string;
}) {
  return (
    <article className="ptrc-panel ptrc-card">
      <div className="ptrc-card-top">
        <span className="ptrc-available">Verified available</span>
        <span className="ptrc-muted">
          {l.variant === "ERC721" ? "ERC-721" : "ERC-1155"}
        </span>
      </div>
      <div>
        <h2>{l.title}</h2>
        <p className="ptrc-muted">
          {l.venue} · {formatTime(l.admissionStartsAt)}
        </p>
      </div>
      <div className="ptrc-category">
        <strong>{l.category}</strong>
        <span>
          {l.seat
            ? `Section ${l.seat.section} · Row ${l.seat.row} · Seat ${l.seat.label}`
            : "General admission — unassigned"}
        </span>
      </div>
      <div className="ptrc-price">
        <span>Asking price</span>
        <strong>{eur(l.priceMinor)}</strong>
        <small>Before any management fee</small>
      </div>
      <p className="ptrc-expiry">Listing expires {formatTime(l.expiresAt)}</p>
      <Link
        className="ptrc-primary"
        to={{ pathname: `/resale/${encodeURIComponent(l.id)}`, search }}
      >
        Review listing
      </Link>
    </article>
  );
}
