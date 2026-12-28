import { CHAIN_ID } from "../../config/network";
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import type { StaffEvent } from "../venueStaff/staffApi";
import { loadEventReport } from "./organizerReportApi";
import type { EventReport } from "./organizerReportApi";
import ReportContent from "./ReportContent";
import "./organizerReport.css";

function ReportPanel(event: StaffEvent) {
  const [report, setReport] = useState<EventReport | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    function clear() {
      request.current?.abort();
      request.current = null;
      setReport(null);
      setBusy(false);
      setError("");
    }
    function visibility() {
      if (document.visibilityState === "hidden") clear();
    }
    document.addEventListener("visibilitychange", visibility);
    return () => {
      request.current?.abort();
      request.current = null;
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  function clear() {
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setReport(null);
    setError("");
  }
  async function refresh() {
    if (request.current) return;
    const c = new AbortController();
    request.current = c;
    setBusy(true);
    setError("");
    setReport(null);
    try {
      const result = await loadEventReport(event, c.signal);
      if (!c.signal.aborted && request.current === c) setReport(result);
    } catch (e) {
      if (!c.signal.aborted && request.current === c)
        setError(e instanceof Error ? e.message : "Event report unavailable");
    } finally {
      if (request.current === c) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <details
      className="pt-report"
      onToggle={(e) => {
        if (!e.currentTarget.open) clear();
      }}
    >
      <summary>Event performance report</summary>
      <div className="pt-report-body">
        <div className="pt-report-header">
          <p>Sales, resale and admission records for this event.</p>
          <button type="button" disabled={busy} onClick={() => void refresh()}>
            {busy ? "Loading…" : report ? "Refresh report" : "Load report"}
          </button>
        </div>
        {busy && (
          <p role="status">
            Verifying the selected event and reading recorded evidence…
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {report && <ReportContent report={report} />}
      </div>
    </details>
  );
}
export default function OrganizerReport(props: StaffEvent) {
  const account = useAccount();
  if (
    !account.isConnected ||
    props.chainId !== CHAIN_ID ||
    account.chainId !== CHAIN_ID ||
    account.address?.toLowerCase() !== props.address.toLowerCase()
  )
    return null;
  const key = [
    props.userId,
    props.address.toLowerCase(),
    props.chainId,
    props.eventUuid,
    props.managerDeploymentUuid,
    props.manager.toLowerCase(),
    props.eventId,
    account.connector?.uid,
  ].join(":");
  return <ReportPanel key={key} {...props} />;
}
