import { useEffect, useRef, useState } from "react";
import { matchingSession } from "../tickets/ticketsApi";
import { fetchFinancialHistory, type FinancialPage } from "./financialApi";
import FinancialEntryCard from "./FinancialEntryCard";
import "./financial.css";

export default function ResaleFinancialHistory({
  address,
  chainId,
}: {
  address: string;
  chainId: number | undefined;
}) {
  const [page, setPage] = useState<FinancialPage | null>(null),
    [cursor, setCursor] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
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
      setCursor(null);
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
  async function load(after: string | null) {
    if (locked.current) return;
    locked.current = true;
    const generation = epoch.current;
    setBusy(true);
    setError("");
    setPage(null);
    try {
      const session = await matchingSession(address, chainId);
      if (!alive.current || generation !== epoch.current) return;
      const result = await fetchFinancialHistory(session, after);
      const fresh = await matchingSession(address, chainId);
      if (session.userId !== fresh.userId)
        throw new Error("Session changed; reload history");
      if (alive.current && generation === epoch.current) {
        setPage(result);
        setCursor(after);
      }
    } catch (e) {
      if (alive.current && generation === epoch.current)
        setError(e instanceof Error ? e.message : "History request failed");
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <section
      className="ptf-panel"
      aria-label="Resale financial history"
      id="resale-finances"
    >
      <header className="ptf-header">
        <div>
          <h2>Resale financial history</h2>
          <p>
            Mock EUR payments, seller credits, gas refunds and listing costs.
            Includes earlier deployment generations.
          </p>
        </div>
        <button
          type="button"
          className="ptt-secondary"
          disabled={busy}
          onClick={() => void load(null)}
        >
          Load / refresh financial history
        </button>
      </header>
      {busy && <p role="status">Loading financial history…</p>}
      {error && (
        <p role="alert" className="ptt-error">
          {error}
        </p>
      )}
      {page && (
        <>
          {page.entries.length === 0 ? (
            <p>No recorded resale financial activity.</p>
          ) : (
            <div className="ptf-grid">
              {page.entries.map((entry) => (
                <FinancialEntryCard key={entry.id} entry={entry} />
              ))}
            </div>
          )}
          <div className="ptf-actions">
            {cursor && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void load(null)}
              >
                First financial page
              </button>
            )}
            {page.nextCursor && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void load(page.nextCursor)}
              >
                Next financial page
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
