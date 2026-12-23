import type { Category } from "./types";
import { eur } from "./catalogueApi";
const labels: Record<string, string> = {
  PRIORITY_ENTRY: "Priority entrance",
  VIP_LOUNGE: "VIP lounge",
  MERCHANDISE: "Merchandise",
  MEET_AND_GREET: "Meet and greet",
  PARKING: "Parking",
  BACKSTAGE_ACCESS: "Backstage access",
};
export default function TicketCategorySelector({
  categories,
  selected,
  onSelect,
}: {
  categories: Category[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  return (
    <section>
      <h2>Ticket categories</h2>
      <div className="ptc-grid">
        {categories.map((c) => (
          <article key={c.id} className={`ptc-card ptc-category ${selected === c.id ? "ptc-selected" : ""}`}>
            <div className="ptc-card-body">
              <h3>{c.name}</h3>
              <p className="ptc-price">{eur(c.faceValueMinor)}</p>
              <p>{c.description}</p>
              <p>
                {c.capacity} configured tickets ·{" "}
                {c.assignedSeating ? "Assigned seating" : "General admission"}
              </p>
              <p className="ptc-muted">
                Resale ceiling {eur(c.maxResalePriceMinor)} · Fees shown at checkout
              </p>
              {c.benefits.length > 0 && (
                <ul>
                  {c.benefits.map((b) => (
                    <li key={b.key}>
                      {labels[b.key] ?? b.key}
                      {b.description ? ` — ${b.description}` : ""}
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                className="ptc-secondary"
                aria-pressed={selected === c.id}
                onClick={() => onSelect(c.id)}
              >
                Select category
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
