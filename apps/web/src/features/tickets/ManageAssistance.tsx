import { useState } from "react";
import AssistanceSelector from "../accessibility/AssistanceSelector";
import type { Ticket } from "./ticketsApi";
export default function ManageAssistance({
  ticket,
  busy,
  onSave,
}: {
  ticket: Ticket;
  busy: boolean;
  onSave: (t: Ticket, values: number[]) => void;
}) {
  const [values, setValues] = useState(ticket.assistance?.selections ?? []);
  if (!ticket.canEditAssistance || !ticket.assistance)
    return <p>Personal assistance editing is closed for this event.</p>;
  const changed =
    values.length !== ticket.assistance.selections.length ||
    values.some((v) => !ticket.assistance?.selections.includes(v));
  return (
    <div className="ptt-assistance">
      <AssistanceSelector mode="ticket" value={values} onChange={setValues} disabled={busy} />
      <div className="ptt-actions">
        <button disabled={busy || !changed} onClick={() => onSave(ticket, values)}>
          Save assistance
        </button>
        <button
          className="ptt-secondary"
          disabled={busy || ticket.assistance.selections.length === 0}
          onClick={() => onSave(ticket, [])}
        >
          Remove assistance request
        </button>
      </div>
      <p className="ptt-note">
        Free of charge. Removing a request clears its selections. Assigned staff can view current requests
        only after verifying your signed entry credential.
      </p>
    </div>
  );
}
