import type { Hex } from "viem";
import TransactionControl from "./TransactionControl";
import { SeatBatchForm } from "./EventForms";
import { bits, eur } from "./organizerModel";
import type { Props, Detail, EventRow, Kind, Attempt, Category } from "./organizerModel";
import type { OrganizerController } from "./useOrganizerWorkspace";
export default function CategoryPanel({
  data,
  category: c,
  identity,
  controller,
}: {
  data: Detail;
  category: Category;
  identity: Props;
  controller: OrganizerController;
}) {
  function controls(
    e: EventRow,
    kind: Kind,
    target: string,
    confirmed: Hex | null,
    allowed: boolean,
    attempts: Attempt[],
  ) {
    return (
      <TransactionControl
        key={kind + target}
        identity={identity}
        controller={controller}
        e={e}
        kind={kind}
        target={target}
        confirmed={confirmed}
        allowed={allowed}
        attempts={attempts}
      />
    );
  }
  return (
    <section className="pto-category">
      <h4>{c.name}</h4>
      <p>{c.description}</p>
      <p>
        On-chain category ID: {c.category_id ?? "Not confirmed"} · {c.max_supply} tickets ·{" "}
        {eur(c.face_value_minor)} · resale ceiling {eur(c.max_resale_price_minor)}
      </p>
      <p>{c.assigned_seating ? "Assigned seats" : "General admission"}</p>
      <p>
        Benefits:{" "}
        {bits
          .filter(([b]) => (c.benefits_mask & b) === b)
          .map(
            ([b, n]) =>
              `${n}${data.benefits.find((x) => x.category_uuid === c.id && x.benefit_bit === b)?.description ? ` (${data.benefits.find((x) => x.category_uuid === c.id && x.benefit_bit === b)?.description})` : ""}`,
          )
          .join(", ") || "None"}
      </p>
      {controls(
        data.event,
        "CATEGORY",
        c.id,
        c.creation_tx_hash,
        data.chainStatus === "DRAFT",
        data.attempts,
      )}
      {c.assigned_seating && (
        <>
          <p>
            Seats configured: {c.configured_seats}/{c.max_supply} · SQL-confirmed: {c.confirmed_seats}/
            {c.max_supply}
          </p>
          {c.category_id &&
            data.chainStatus === "DRAFT" &&
            !data.event.publication_tx_hash &&
            Number(c.configured_seats) < Number(c.max_supply) && (
              <SeatBatchForm controller={controller} event={data.event} category={c} />
            )}
          {data.batches
            .filter((b) => b.category_uuid === c.id)
            .map((b) => (
              <div className="pto-batch" key={b.id}>
                <p>
                  Batch: {b.seat_count} seats ·{" "}
                  {b.registration_tx_hash ? "SQL confirmed" : "Awaiting confirmation"}
                </p>
                <details>
                  <summary>View physical seats</summary>
                  <ul>
                    {data.seats
                      .filter((s) => s.batch_uuid === b.id)
                      .map((s) => (
                        <li key={s.id}>
                          {s.section_code} · {s.row_label}/{s.seat_label}
                          {s.wheelchair_accessible ? " · wheelchair-accessible" : ""}
                          {s.companion_seat ? " · companion seat" : ""}
                        </li>
                      ))}
                  </ul>
                </details>
                {controls(
                  data.event,
                  "SEATS",
                  b.id,
                  b.registration_tx_hash,
                  data.chainStatus === "DRAFT" && !!b.sealed_at,
                  data.attempts,
                )}
              </div>
            ))}
        </>
      )}
    </section>
  );
}
