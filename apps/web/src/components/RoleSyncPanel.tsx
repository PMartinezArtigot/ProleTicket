import { useEffect, useState } from "react";

interface Job {
  walletAddress: string;
  variant: "ERC721" | "ERC1155";
  desiredAuthorized: boolean;
  observedAuthorized: boolean | null;
  status: "PENDING" | "SYNCED" | "RETRY" | "STALE";
  contractAddress: string | null;
  deploymentBlockHash: string | null;
  checkedAt: string | null;
  lastError: string | null;
}
interface Result {
  userId: string;
  jobs: Job[];
}

export default function RoleSyncPanel({ userId }: { userId: string }) {
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    async function refresh() {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      try {
        const response = await fetch(`/api/admin/role-sync/users/${encodeURIComponent(userId)}`, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Unable to retrieve role synchronization: HTTP ${response.status}`);
        const data = await response.json() as Result;
        if (data.userId !== userId || !Array.isArray(data.jobs)) throw new Error("Invalid role synchronization response");
        if (!controller.signal.aborted) {
          setResult(data);
          setError("");
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setResult(null);
          setError(err instanceof Error ? err.message : "Unable to retrieve synchronization status");
        }
      } finally { inFlight = false; }
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [userId]);

  const jobs = result?.userId === userId ? result.jobs : null;
  return (
    <section aria-label="Organizer blockchain synchronization">
      <h4>Organizer blockchain authorization</h4>
      <p>Application changes take effect immediately in PostgreSQL. Blockchain changes require confirmation. A pending revocation may still allow direct contract calls.</p>
      <p>Observed permissions are historical readings, not a guarantee of current blockchain state. Refreshes every five seconds.</p>
      {error && <p role="alert">{error}</p>}
      {!error && jobs === null && <p role="status">Loading synchronization status...</p>}
      {jobs?.length === 0 && <p>No linked wallets or synchronization jobs.</p>}
      {jobs && jobs.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead><tr><th>Wallet</th><th>Variant</th><th>Desired</th><th>Last observed</th><th>Status</th><th>Last verified</th></tr></thead>
            <tbody>
              {jobs.map(job => (
                <tr key={`${job.walletAddress}:${job.variant}`}>
                  <td>{job.walletAddress}</td>
                  <td>{job.variant}</td>
                  <td>{job.desiredAuthorized ? "Granted" : "Revoked"}</td>
                  <td>{job.observedAuthorized === null ? "Unknown" : job.observedAuthorized ? "Granted" : "Revoked"}</td>
                  <td>{job.status === "SYNCED" ? "Matched at last check" : job.status}{job.lastError && <p role="alert">Synchronization needs retry; see worker log.</p>}</td>
                  <td>{job.checkedAt ? new Date(job.checkedAt).toLocaleString() : "Not verified"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
