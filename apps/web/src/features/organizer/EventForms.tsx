import type { OrganizerController } from "./useOrganizerWorkspace";
import type { EventRow, Category } from "./organizerModel";
import { bits } from "./organizerModel";
export function EventForm({ controller }: { controller: OrganizerController }) {
  const { busy, defaults, newEvent } = controller;
  return (
    <details className="pto-form">
      <summary>Create an event</summary>
      <form onSubmit={(ev) => void newEvent(ev)}>
        <fieldset className="pt-form-grid" disabled={busy}>
          <legend>Event configuration</legend>
          <label>
            Token standard{" "}
            <select name="variant">
              <option value="ERC721">ERC-721</option>
              <option value="ERC1155">ERC-1155</option>
            </select>
          </label>
          <label>
            Title <input name="title" maxLength={120} required />
          </label>
          <label>
            Venue <input name="venue" maxLength={160} required />
          </label>
          <label className="pt-form-wide">
            Description <textarea name="description" maxLength={2000} />
          </label>
          <label>
            Maximum capacity{" "}
            <input name="supply" type="number" min="1" max="100000" step="1" defaultValue="10" required />
          </label>
          <p className="pt-form-wide pt-muted">
            Times use browser local timezone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
          </p>
          {(
            [
              ["saleStartsAt", "Primary sale opens"],
              ["saleEndsAt", "Primary sale closes"],
              ["resaleEndsAt", "Resale closes"],
              ["admissionStartsAt", "Admission opens"],
              ["admissionEndsAt", "Admission closes"],
            ] as const
          ).map(([name, label], i) => (
            <label key={name}>
              {label} <input name={name} type="datetime-local" defaultValue={defaults[i]} required />
            </label>
          ))}
          <button className="pto-submit">Save event intent</button>
        </fieldset>
      </form>
    </details>
  );
}
export function CategoryForm({ controller, event }: { controller: OrganizerController; event: EventRow }) {
  const { busy, newCategory } = controller;
  return (
    <details className="pto-form">
      <summary>Add ticket category</summary>
      <form onSubmit={(ev) => void newCategory(ev, event)}>
        <fieldset className="pt-form-grid" disabled={busy}>
          <legend>Category policy</legend>
          <label>
            Name <input name="name" maxLength={100} required />
          </label>
          <label className="pt-form-wide">
            Description <textarea name="description" maxLength={1000} />
          </label>
          <label>
            Capacity <input type="number" name="supply" min="1" max="100000" step="1" required />
          </label>
          <label>
            Face value (€) <input name="price" inputMode="decimal" required />
          </label>
          <label>
            Resale ceiling (€) <input name="cap" inputMode="decimal" required />
          </label>
          <label>
            <input type="checkbox" name="assigned" /> Assigned seating
          </label>
          <fieldset className="pt-form-wide pto-benefits">
            <legend>VIP benefits</legend>
            {bits.map(([b, name]) => (
              <div className="pto-benefit" key={b}>
                <label>
                  <input type="checkbox" name={`benefit-${b}`} /> {name}
                </label>{" "}
                <label className="pt-form-field">
                  Optional description <input name={`description-${b}`} maxLength={500} />
                </label>
              </div>
            ))}
          </fieldset>
          <button className="pto-submit">Save category intent</button>
        </fieldset>
      </form>
    </details>
  );
}
export function SeatBatchForm({
  controller,
  event,
  category,
}: {
  controller: OrganizerController;
  event: EventRow;
  category: Category;
}) {
  const { busy, newBatch } = controller;
  return (
    <details className="pto-form">
      <summary>Add seat registration batch</summary>
      <form onSubmit={(ev) => void newBatch(ev, event, category)}>
        <fieldset className="pt-form-grid" disabled={busy}>
          <legend>Physical seats</legend>
          <label>
            Section code <input name="code" maxLength={40} placeholder="NORTH" required />
          </label>
          <label>
            Section display name <input name="section" maxLength={100} placeholder="North stand" required />
          </label>
          <p className="pt-form-wide pt-muted">
            One seat per line: ROW,SEAT[,W/C/WC]. W = wheelchair-accessible space; C = companion seat. No
            personal information.
          </p>
          <label className="pt-form-wide">
            Seats <textarea name="seats" rows={5} placeholder={"A,1\nA,2,W\nA,3,C"} required />
          </label>
          <button className="pto-submit">Save and seal batch</button>
        </fieldset>
      </form>
    </details>
  );
}
