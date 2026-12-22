import type { Assignment, Change } from "./staffApi";
const labels: Record<Assignment["status"], string> = {
  ACTIVE: "Assigned",
  UNRECORDED: "On-chain · not reconciled",
  INELIGIBLE: "Staff role inactive · revoke",
  REVOKED: "Revoked",
  EVENT_CLOSED: "Event closed",
};
export default function StaffAssignmentCard({
  item,
  disabled,
  canGrant,
  canRevoke,
  onChange,
  onVerify,
}: {
  item: Assignment;
  disabled: boolean;
  canGrant: boolean;
  canRevoke: boolean;
  onChange: (change: Change) => void;
  onVerify: (change: Change) => void;
}) {
  return (
    <article className="pt-staff-card">
      <div className="pt-staff-card-top">
        <code>{item.scanner}</code>
        <span className={"pt-staff-status pt-staff-" + item.status.toLowerCase()}>{labels[item.status]}</span>
      </div>
      <dl>
        <div>
          <dt>On-chain permission</dt>
          <dd>{item.chainApproved ? "Granted" : "Not granted"}</dd>
        </div>
        <div>
          <dt>Active staff account</dt>
          <dd>{item.eligible ? "Yes" : "No"}</dd>
        </div>
      </dl>
      <div className="pt-staff-actions">
        {item.chainApproved ? (
          <button
            type="button"
            disabled={disabled || !canRevoke}
            onClick={() => onChange({ scanner: item.scanner, approved: false })}
          >
            Revoke permission
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled || !canGrant || !item.eligible}
            onClick={() => onChange({ scanner: item.scanner, approved: true })}
          >
            Grant permission
          </button>
        )}
        {!item.recorded && item.latestApproved !== null && (!item.latestApproved || item.eligible) && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onVerify({ scanner: item.scanner, approved: item.latestApproved! })}
          >
            Verify latest change
          </button>
        )}
      </div>
      {item.latestTxHash && (
        <details>
          <summary>Transaction reference</summary>
          <code>{item.latestTxHash}</code>
        </details>
      )}
    </article>
  );
}
