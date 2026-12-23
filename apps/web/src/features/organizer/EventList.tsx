import type { OrganizerController } from "./useOrganizerWorkspace";
export default function EventList({ controller }: { controller: OrganizerController }) {
  const { busy, offset, setOffset, selected, setSelected, list: l, refresh } = controller;
  return (
    <section className="pto-list">
      {" "}
      <div className="pt-section-header">
        <h3>My events</h3>
        <button type="button" disabled={busy} className="pt-button-secondary" onClick={refresh}>
          Refresh
        </button>
      </div>{" "}
      {!l && <p>Loading events…</p>}
      {l?.error && <p role="alert">{l.error}</p>}
      {l?.data?.events.length === 0 && <p>No v2 events yet.</p>}
      <div className="pto-event-list">
        {l?.data?.events.map((e) => (
          <button
            key={e.id}
            className="pto-event-option"
            type="button"
            disabled={busy}
            aria-pressed={selected === e.id}
            onClick={() => setSelected(e.id)}
          >
            <strong>{e.title}</strong>
            <span>{e.venue}</span>
            <span>
              {e.variant} · {e.event_id ?? "Unconfirmed"}
            </span>
            <span className={e.publication_tx_hash ? "pt-pill pt-pill-positive" : "pt-pill"}>
              {e.publication_tx_hash ? "Publication recorded" : "Setup"}
            </span>
          </button>
        ))}
      </div>
      <div className="pt-actions">
        <button
          type="button"
          disabled={busy || offset === 0}
          onClick={() => setOffset((x) => Math.max(0, x - 20))}
        >
          Previous
        </button>{" "}
        <button type="button" disabled={busy || !l?.data?.hasMore} onClick={() => setOffset((x) => x + 20)}>
          Next
        </button>
      </div>
    </section>
  );
}
