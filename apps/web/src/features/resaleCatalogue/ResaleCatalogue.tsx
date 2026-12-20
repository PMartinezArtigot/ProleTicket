import { useSearchParams } from "react-router-dom";
import { resaleCataloguePath } from "./resaleCatalogueApi";
import type { ListingPage } from "./resaleCatalogueApi";
import { useResaleCatalogue } from "./useResaleCatalogue";
import ResaleCatalogueFilters from "./ResaleCatalogueFilters";
import ResaleListingCard from "./ResaleListingCard";
import "./resaleCatalogue.css";

export default function ResaleCatalogue() {
  const [params, setParams] = useSearchParams();
  const { data, error, loading, refresh } = useResaleCatalogue<ListingPage>(
    resaleCataloguePath(params),
  );
  const search = params.toString();
  function apply(next: URLSearchParams) {
    if (next.toString() === search) refresh();
    else setParams(next);
  }
  function first() {
    const next = new URLSearchParams(params);
    next.delete("after");
    apply(next);
  }
  return (
    <main className="ptrc">
      <header className="ptrc-header">
        <h1>Resale tickets</h1>
        <p>
          Browse tickets listed by verified holders. Asking prices respect the
          event's resale policy.
        </p>
      </header>
      <ResaleCatalogueFilters key={search} params={params} onApply={apply} />
      {(params.has("eventId") || params.has("categoryId")) && (
        <p className="ptrc-muted">
          Filtered to the selected event or category. Clear all to browse every
          event.
        </p>
      )}
      <div className="ptrc-toolbar">
        <div>
          <h2>Available listings</h2>
          {data && (
            <p className="ptrc-muted">
              Verified at block {data.verifiedBlock} · Lowest asking price first
            </p>
          )}
        </div>
        <button className="ptrc-secondary" onClick={refresh} disabled={loading}>
          Refresh availability
        </button>
      </div>
      {loading && <p role="status">Verifying listing availability…</p>}
      {error && (
        <p className="ptrc-error" role="alert">
          {error}
        </p>
      )}
      {data && (
        <>
          {data.listings.length === 0 && (
            <div className="ptrc-panel ptrc-empty">
              <h3>No verified listings on this page</h3>
              <p>
                Try changing your filters or reviewing the next page if
                available.
              </p>
            </div>
          )}
          <div className="ptrc-grid">
            {data.listings.map((l) => (
              <ResaleListingCard
                key={l.id}
                listing={l}
                search={search ? "?" + search : ""}
              />
            ))}
          </div>
          {(params.has("after") || data.nextAfter) && (
            <div className="ptrc-toolbar">
              <button
                type="button"
                className="ptrc-secondary"
                disabled={!params.has("after")}
                onClick={first}
              >
                First page
              </button>
              <button
                className="ptrc-secondary"
                disabled={!data.nextAfter}
                onClick={() => {
                  if (data.nextAfter) {
                    const next = new URLSearchParams(params);
                    next.set("after", data.nextAfter);
                    setParams(next);
                  }
                }}
              >
                Next page
              </button>
            </div>
          )}
        </>
      )}
    </main>
  );
}
