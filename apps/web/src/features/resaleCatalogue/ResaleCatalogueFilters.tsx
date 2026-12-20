import { useState } from "react";
import type { FormEvent } from "react";
import { filterParams, minorInput } from "./resaleCatalogueApi";
import type { ResaleFilters } from "./resaleCatalogueApi";

export default function ResaleCatalogueFilters({
  params,
  onApply,
}: {
  params: URLSearchParams;
  onApply: (next: URLSearchParams) => void;
}) {
  const [draft, setDraft] = useState<ResaleFilters>({
    q: params.get("q") ?? "",
    category: params.get("category") ?? "",
    variant: params.get("variant") ?? "",
    minPrice: minorInput(params.get("minPriceMinor")),
    maxPrice: minorInput(params.get("maxPriceMinor")),
  });
  const [error, setError] = useState("");
  const change = (key: keyof ResaleFilters, value: string) =>
    setDraft((d) => ({ ...d, [key]: value }));
  function submit(e: FormEvent) {
    e.preventDefault();
    try {
      onApply(filterParams(params, draft));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Invalid filters");
    }
  }
  return (
    <form className="ptrc-filters" onSubmit={submit}>
      <label>
        Event or venue
        <input
          value={draft.q}
          onChange={(e) => change("q", e.target.value)}
          maxLength={120}
          placeholder="Search events"
        />
      </label>
      <label>
        Ticket category
        <input
          value={draft.category}
          onChange={(e) => change("category", e.target.value)}
          maxLength={80}
          placeholder="General admission, VIP…"
        />
      </label>
      <label>
        Ticket standard
        <select
          value={draft.variant}
          onChange={(e) => change("variant", e.target.value)}
        >
          <option value="">All standards</option>
          <option value="ERC721">ERC-721</option>
          <option value="ERC1155">ERC-1155</option>
        </select>
      </label>
      <label>
        Min. asking price (€)
        <input
          value={draft.minPrice}
          onChange={(e) => change("minPrice", e.target.value)}
          inputMode="decimal"
          maxLength={10}
          placeholder="0.00"
        />
      </label>
      <label>
        Max. asking price (€)
        <input
          value={draft.maxPrice}
          onChange={(e) => change("maxPrice", e.target.value)}
          inputMode="decimal"
          maxLength={10}
          placeholder="Any"
        />
      </label>
      <div className="ptrc-filter-actions">
        <button className="ptrc-primary" type="submit">
          Apply filters
        </button>
        <button
          type="button"
          className="ptrc-secondary"
          onClick={() => {
            setDraft({
              q: "",
              category: "",
              variant: "",
              minPrice: "",
              maxPrice: "",
            });
            setError("");
            onApply(new URLSearchParams());
          }}
        >
          Clear all
        </button>
      </div>
      {error && (
        <p role="alert" className="ptrc-error">
          {error}
        </p>
      )}
    </form>
  );
}
