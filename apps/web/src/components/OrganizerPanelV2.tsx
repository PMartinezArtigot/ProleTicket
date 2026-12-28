import { CHAIN_ID } from "../config/network";
import { useOrganizerWorkspace } from "../features/organizer/useOrganizerWorkspace";
import type { Props } from "../features/organizer/organizerModel";
import { EventForm } from "../features/organizer/EventForms";
import EventList from "../features/organizer/EventList";
import EventDetail from "../features/organizer/EventDetail";
import "../features/organizer/organizer.css";
export default function OrganizerPanelV2(props: Props) {
  const controller = useOrganizerWorkspace(props);
  const { matching, notice, error, selected, detail } = controller;
  if (!matching)
    return (
      <section>
        <h2>Organizer dashboard v2</h2>
        <p>Connect the authenticated wallet on chain {CHAIN_ID} and sign in again if required.</p>
      </section>
    );
  return (
    <section className="pto" aria-labelledby="organizer-v2-heading">
      <div className="pt-page-heading">
        <h2 id="organizer-v2-heading">Event management</h2>
        <p>
          Configure ticket inventory, seating and VIP packages. Draft configuration is append-only; review
          before saving.
        </p>
      </div>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      <EventForm controller={controller} />
      <EventList controller={controller} />
      {selected && !detail && <p role="status">Loading selected event…</p>}
      {detail?.error && <p role="alert">{detail.error}</p>}
      {detail?.data && (
        <EventDetail key={detail.data.event.id} data={detail.data} identity={props} controller={controller} />
      )}
    </section>
  );
}
