import { Link } from "react-router-dom";
import type { PublicEvent } from "./types";
import { date } from "./catalogueApi";
export default function EventCard({ event: e }: { event: PublicEvent }) {
  return (
    <article className="ptc-card">
      <div className="ptc-card-banner">
        <span className="pt-pill">{e.variant === "ERC721" ? "ERC-721" : "ERC-1155"}</span>
        <h3>{e.title}</h3>
        <p>{e.venue}</p>
      </div>
      <div className="ptc-card-body">
        <span className={e.saleOpen ? "pt-pill pt-pill-positive" : "pt-pill pt-pill-warning"}>
          {e.saleOpen ? "Primary sale open" : "Primary sale not open"}
        </span>
        <dl className="pt-facts">
          <dt>Admission</dt>
          <dd>{date(e.admissionStartsAt)}</dd>
          <dt>Capacity</dt>
          <dd>{e.capacity}</dd>
        </dl>
        {e.description && <p className="ptc-description">{e.description}</p>}
        <Link className="ptc-button" to={`/catalogue/${e.id}`}>
          Explore event
        </Link>
      </div>
    </article>
  );
}
