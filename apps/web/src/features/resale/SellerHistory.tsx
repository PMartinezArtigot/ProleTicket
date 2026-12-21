import { useEffect, useRef, useState } from "react";
import { matchingSession } from "../tickets/ticketsApi";
import { fetchListings, type Listing, type ListingPage } from "./resaleApi";
import CancellationPanel from "../resaleCancellation/CancellationPanel";
import ListingStatus from "./ListingStatus";
import "./resale.css";

export default function SellerHistory({
  address,
  chainId,
  getProvider,
  selection,
  disabled,
  onManage,
  onClose,
}: {
  address: string;
  chainId: number | undefined;
  getProvider: () => Promise<unknown>;
  selection: Listing | null;
  disabled: boolean;
  onManage: (listing: Listing) => void;
  onClose: () => void;
}) {
  const [page, setPage] = useState<ListingPage | null>(null),
    [after, setAfter] = useState<string | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const alive = useRef(false),
    epoch = useRef(0),
    locked = useRef(false);
  useEffect(() => {
    alive.current = true;
    const invalidate = () => {
      epoch.current++;
    };
    const clear = () => {
      invalidate();
      setPage(null);
      setError("");
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") clear();
    };
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      alive.current = false;
      invalidate();
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  async function load(cursor: string | null) {
    if (locked.current) return;
    locked.current = true;
    const g = epoch.current;
    setBusy(true);
    setError("");
    setPage(null);
    try {
      const u = await matchingSession(address, chainId);
      const result = await fetchListings(u, cursor);
      const fresh = await matchingSession(address, chainId);
      if (fresh.userId !== u.userId)
        throw new Error("Session changed; reload listings");
      if (alive.current && epoch.current === g) {
        setPage(result);
        setAfter(cursor);
      }
    } catch (e) {
      if (alive.current && epoch.current === g)
        setError(e instanceof Error ? e.message : "Listing request failed");
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <section className="pts-panel" aria-label="My resale listings">
      <header className="pts-heading">
        <div>
          <h2>My resale listings</h2>
          <p>
            Load your listings to manage active sales or review past
            cancellations. This history includes previous deployments.
          </p>
        </div>
        <button
          type="button"
          className="ptt-secondary"
          disabled={busy}
          onClick={() => void load(null)}
        >
          Load / refresh listings
        </button>
      </header>
      {error && (
        <p className="pts-error" role="alert">
          {error}
        </p>
      )}
      {busy && <p role="status">Loading resale history…</p>}
      {selection && (
        <CancellationPanel
          key={selection.id}
          listing={selection}
          address={address}
          chainId={chainId}
          getProvider={getProvider}
          onClose={() => {
            onClose();
            if (page) void load(after);
          }}
        />
      )}
      {page && (
        <>
          {page.listings.length === 0 ? (
            <p>No recorded listings on this page.</p>
          ) : (
            <div className="pts-history">
              {page.listings.map((l) => (
                <div key={l.id} className="pts-listing-actions">
                  <ListingStatus listing={l} />
                  {(l.status === "ACTIVE" ||
                    l.status === "CANCELLED" ||
                    l.status === "EXPIRED") && (
                    <button
                      type="button"
                      className="ptt-secondary"
                      disabled={disabled || selection !== null || busy}
                      onClick={() => onManage(l)}
                    >
                      {l.status === "ACTIVE"
                        ? "Manage cancellation"
                        : "Cancellation details"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="pts-navigation">
            {after && (
              <button disabled={busy} onClick={() => void load(null)}>
                First page
              </button>
            )}
            {page.nextCursor && (
              <button
                disabled={busy}
                onClick={() => void load(page.nextCursor)}
              >
                Next page
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
