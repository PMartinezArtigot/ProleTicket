import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { EventDetail } from "./types";
import { cataloguePaths, date, useCatalogue } from "./catalogueApi";
import TicketCategorySelector from "./TicketCategorySelector";
import SeatMap from "./SeatMap";
import "./catalogue.css";
function Detail({ id }: { id: string }) {
  const { data, error, loading, refresh } = useCatalogue<EventDetail>(cataloguePaths.detail(id));
  const [selected, setSelected] = useState("");
  const c = data?.categories.find((x) => x.id === selected);
  return (
    <main className="ptc">
      <Link to="/catalogue">← Back to events</Link>
      {loading && <p role="status">Verifying event…</p>}
      {error && (
        <p className="ptc-error" role="alert">
          {error}{" "}
          <button className="ptc-secondary" onClick={refresh}>
            Retry
          </button>
        </p>
      )}
      {data && data.event.id === id && (
        <>
          <header className="ptc-hero">
            <p className="ptc-eyebrow">{data.event.variant} · Test event</p>
            <h1>{data.event.title}</h1>
            <p>
              {data.event.venue} · {date(data.event.admissionStartsAt)}
            </p>
            <p>{data.event.description}</p>
          </header>
          <p>
            Primary sale: {date(data.event.saleStartsAt)} – {date(data.event.saleEndsAt)}.{" "}
            {data.event.saleOpen ? "Sale window open" : "Sale window not open"}.
          </p>
          <p className="ptc-muted">
            Verified at block {data.event.verifiedBlock}. Checkout uses simulated payment; ownership is
            confirmed on the blockchain.
          </p>
          <TicketCategorySelector categories={data.categories} selected={selected} onSelect={setSelected} />
          {c &&
            (c.assignedSeating ? (
              <SeatMap key={c.id} eventId={id} categoryId={c.id} saleOpen={data.event.saleOpen} />
            ) : (
              <section className="ptc-reservation-action">
                <p>General admission: no assigned seats.</p>
                {data.event.saleOpen && (
                  <Link
                    className="ptc-secondary"
                    to={`/checkout?${new URLSearchParams({ eventId: id, categoryId: c.id })}`}
                  >
                    Continue to reservation
                  </Link>
                )}
              </section>
            ))}
        </>
      )}
    </main>
  );
}
export default function EventDetails() {
  const { eventId } = useParams();
  return eventId ? (
    <Detail key={eventId} id={eventId} />
  ) : (
    <main className="ptc">
      <p>Event not found.</p>
      <Link to="/catalogue">Return to catalogue</Link>
    </main>
  );
}
