import { formatReportMoney } from "./organizerReportApi";
import type { EventReport } from "./organizerReportApi";

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="pt-report-metric">
      <dt>{label}</dt>
      <dd>{typeof value === "number" ? value.toLocaleString() : value}</dd>
    </div>
  );
}
export default function ReportContent({ report: r }: { report: EventReport }) {
  return (
    <>
      <p className="pt-report-note">
        Recorded {new Date(r.asOf).toLocaleString()} · Event identity verified
        at block {r.verifiedBlock} · {r.status}
      </p>
      <div className="pt-report-grid">
        <section>
          <h4>Primary sales and inventory</h4>
          <label className="pt-report-progress">
            Recorded issuance: {r.issued.toLocaleString()} /{" "}
            {r.configuredCapacity.toLocaleString()}
            <progress
              max={Math.max(r.configuredCapacity, 1)}
              value={r.issued}
            />
          </label>
          <dl>
            <Metric label="Event capacity" value={r.capacity} />
            <Metric
              label="Configured on-chain supply"
              value={r.configuredCapacity}
            />
            <Metric label="Active reservations" value={r.reserved} />
            <Metric
              label="Payment authorized · awaiting issuance"
              value={r.paymentPending}
            />
            <Metric
              label="Issued face value (mock)"
              value={formatReportMoney(r.primaryFaceValueMinor)}
            />
          </dl>
        </section>
        <section>
          <h4>Resale activity</h4>
          <dl>
            <Metric
              label="Listing registration pending"
              value={r.pendingListings}
            />
            <Metric
              label="Active, unexpired listings"
              value={r.activeListings}
            />
            <Metric
              label="Expired · awaiting reconciliation"
              value={r.expiredUnreconciled}
            />
            <Metric label="Completed resales" value={r.completedResales} />
            <Metric
              label="Resale price volume (mock)"
              value={formatReportMoney(r.resaleVolumeMinor)}
            />
          </dl>
        </section>
        <section>
          <h4>Admission and VIP benefits</h4>
          <label className="pt-report-progress">
            Entry reconciled: {r.entries.toLocaleString()} /{" "}
            {r.issued.toLocaleString()}
            <progress max={Math.max(r.issued, 1)} value={r.entries} />
          </label>
          <dl>
            <Metric label="Entry receipts" value={r.entries} />
            <Metric label="VIP benefit receipts" value={r.benefitsConsumed} />
          </dl>
        </section>
        <section>
          <h4>Accessibility planning</h4>
          {r.assistanceBand === "SUPPRESSED" ? (
            <p>Request estimate withheld to protect small groups.</p>
          ) : (
            <dl>
              <Metric
                label="Current holders requesting support (estimated band)"
                value={r.assistanceBand.replace("-", "–")}
              />
            </dl>
          )}
          <p className="pt-report-note">
            Event-wide estimate from recorded current ownership. No individual
            requests or support types are shown.
          </p>
        </section>
      </div>
      <p className="pt-report-note">
        Operational reconciliation snapshot, not live ticket availability or a
        financial statement. Unreconciled chain activity may be missing. Resale
        volume excludes fees and is not additional organizer revenue.
      </p>
    </>
  );
}
