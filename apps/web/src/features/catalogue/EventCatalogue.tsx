import { useState } from "react";
import type { FormEvent } from "react";
import { cataloguePaths, useCatalogue } from "./catalogueApi";
import type { EventPage } from "./types";
import EventCard from "./EventCard";
import "./catalogue.css";
export default function EventCatalogue() {
  const [draft, setDraft] = useState(""),
    [q, setQ] = useState(""),
    [variant, setVariant] = useState(""),
    [offset, setOffset] = useState(0);
  const { data, error, loading, refresh } = useCatalogue<EventPage>(cataloguePaths.list(q, variant, offset));
  function search(e: FormEvent) {
    e.preventDefault();
    setOffset(0);
    setQ(draft.trim());
  }
  return (
    <main className="ptc">
      <header className="ptc-hero">
        <h1>Explore events</h1>
        <p>
          Browse verified events, compare ticket categories and reserve your place using the mock checkout.
        </p>
      </header>
      <form className="ptc-search" onSubmit={search}>
        <label>
          Search events or venues
          <input
            value={draft}
            maxLength={120}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Search events"
          />
        </label>
        <label>
          Token standard
          <select
            value={variant}
            onChange={(e) => {
              setVariant(e.target.value);
              setOffset(0);
            }}
          >
            <option value="">All configurations</option>
            <option value="ERC721">ERC-721</option>
            <option value="ERC1155">ERC-1155</option>
          </select>
        </label>
        <button className="ptc-button">Search</button>
      </form>
      <div className="ptc-toolbar">
        <h2>Published events</h2>
        <button className="ptc-secondary" onClick={refresh}>
          Refresh
        </button>
      </div>
      {loading && <p role="status">Verifying events…</p>}
      {error && (
        <p className="ptc-error" role="alert">
          {error}
        </p>
      )}
      {data && (
        <>
          {data.events.length === 0 && <p>No verified events on this page.</p>}
          <div className="ptc-grid">
            {data.events.map((e) => (
              <EventCard key={e.id} event={e} />
            ))}
          </div>
          <div className="ptc-toolbar">
            <button
              className="ptc-secondary"
              disabled={offset === 0}
              onClick={() => setOffset((n) => Math.max(0, n - 6))}
            >
              Previous
            </button>
            <button
              className="ptc-secondary"
              disabled={data.nextOffset === null}
              onClick={() => {
                if (data.nextOffset !== null) setOffset(data.nextOffset);
              }}
            >
              Next
            </button>
          </div>
        </>
      )}
    </main>
  );
}
