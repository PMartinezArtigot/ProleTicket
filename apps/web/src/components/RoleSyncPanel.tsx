import { useEffect, useState } from "react";

type Status = "PENDING" | "SYNCED" | "RETRY" | "STALE" | "UNAVAILABLE";
interface Job {
  walletAddress: string;
  deploymentUuid: string;
  contractVersion: 1 | 2;
  variant: "ERC721" | "ERC1155";
  contractAddress: string;
  desiredAuthorized: boolean;
  observedAuthorized: boolean | null;
  observedBlockNumber: string | null;
  checkedAt: string | null;
  status: Status;
  hasError: boolean;
  hasUnresolvedAttempt: boolean;
}
interface Result { userId: string; asOf: string; deploymentCount: number; staleAfterSeconds: number; jobs: Job[] }
interface State { userId: string; result: Result | null; error: string }
const statuses: Status[] = ["PENDING","SYNCED","RETRY","STALE","UNAVAILABLE"];
const isRecord = (x: unknown): x is Record<string,unknown> => typeof x === "object" && x !== null;
const address = (x: unknown) => typeof x === "string" && /^0x[0-9a-f]{40}$/i.test(x);
const date = (x: unknown) => typeof x === "string" && Number.isFinite(Date.parse(x));
function isJob(x: unknown): x is Job {
  return isRecord(x) && address(x.walletAddress) && address(x.contractAddress) &&
    typeof x.deploymentUuid === "string" && (x.contractVersion === 1 || x.contractVersion === 2) &&
    (x.variant === "ERC721" || x.variant === "ERC1155") &&
    typeof x.desiredAuthorized === "boolean" && (x.observedAuthorized === null || typeof x.observedAuthorized === "boolean") &&
    (x.checkedAt === null || date(x.checkedAt)) &&
    (x.observedBlockNumber === null || typeof x.observedBlockNumber === "string" && /^\d+$/.test(x.observedBlockNumber)) &&
    statuses.includes(x.status as Status) && typeof x.hasError === "boolean" && typeof x.hasUnresolvedAttempt === "boolean";
}
function isResult(x: unknown, userId: string): x is Result {
  if (!isRecord(x) || x.userId !== userId.toLowerCase() || !date(x.asOf) || x.deploymentCount !== 4 ||
      typeof x.staleAfterSeconds !== "number" || x.staleAfterSeconds <= 0 || !Array.isArray(x.jobs) || !x.jobs.every(isJob)) return false;
  const wallets = new Map<string,Set<string>>();
  for (const j of x.jobs) {
    const keys = wallets.get(j.walletAddress) ?? new Set<string>();
    const key = `${j.contractVersion}:${j.variant}`;
    if (keys.has(key)) return false;
    keys.add(key); wallets.set(j.walletAddress,keys);
  }
  return [...wallets.values()].every(keys => keys.size === 4);
}
const permission = (value: boolean | null) => value === null ? "Unknown" : value ? "Granted" : "Revoked";
const descriptions: Record<Status,string> = {
  SYNCED:"Matched at last verified observation", PENDING:"Awaiting reconciliation", RETRY:"Retry required",
  STALE:"Observation expired or no longer verified", UNAVAILABLE:"Synchronization job unavailable",
};

export default function RoleSyncPanel({ userId }: { userId: string }) {
  const [state,setState] = useState<State | null>(null);
  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let request: AbortController | null = null;
    async function refresh() {
      if (disposed || inFlight) return;
      inFlight = true;
      const controller = new AbortController(); request = controller;
      const timeout = window.setTimeout(() => controller.abort(),20_000);
      try {
        const response = await fetch(`/api/admin/role-sync/users/${encodeURIComponent(userId)}`, {
          credentials:"same-origin",cache:"no-store",signal:controller.signal,
        });
        if (!response.ok) {
          if (response.status === 503) throw new Error("Current deployments or synchronization information unavailable.");
          throw new Error(`Unable to retrieve role synchronization: HTTP ${response.status}`);
        }
        const data: unknown = await response.json();
        if (!isResult(data,userId)) throw new Error("Invalid versioned synchronization response");
        if (!disposed && !controller.signal.aborted) setState({userId,result:data,error:""});
      } catch (err) {
        if (!disposed) setState({userId,result:null,error:controller.signal.aborted ? "Synchronization status request timed out." : err instanceof Error ? err.message : "Unable to retrieve synchronization status"});
      } finally { window.clearTimeout(timeout); inFlight = false; request = null; }
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(),5_000);
    return () => { disposed = true; request?.abort(); window.clearInterval(timer); };
  },[userId]);
  const current = state?.userId === userId ? state : null;
  const result = current?.result;
  const jobs = result?.jobs;
  const wallets = [...new Set(jobs?.map(j => j.walletAddress) ?? [])];
  const synced = jobs?.filter(j => j.status === "SYNCED").length ?? 0;
  return (
    <section aria-label="Organizer blockchain synchronization">
      <h4>Organizer blockchain authorization — v1 and v2</h4>
      <p>Application permissions change immediately in PostgreSQL. Blockchain reconciliation is asynchronous; pending revocations may still allow direct contract calls.</p>
      <p>Displayed permissions are historical observations for the current verified deployment identities, not a guarantee of current authorization. Refreshes every five seconds.</p>
      {current?.error && <p role="alert">{current.error} No current synchronization result is available.</p>}
      {!current && <p role="status">Loading synchronization status...</p>}
      {jobs?.length === 0 && <p>No linked wallets for this user.</p>}
      {result && jobs && jobs.length > 0 && <>
        <p role="status"><strong>{synced}/{jobs.length} synchronized wallet/deployment pairs</strong> · {result.deploymentCount} deployments per wallet</p>
        <p>SQL snapshot: {new Date(result.asOf).toLocaleString()} · Observations older than {result.staleAfterSeconds} seconds are stale.</p>
        {jobs.some(j => j.hasUnresolvedAttempt) && <p role="alert">An unresolved transaction needs reconciliation. The shared signer may be blocked; consult the worker log.</p>}
        {wallets.map(wallet => <section key={wallet} aria-label={`Wallet ${wallet}`}>
          <h5 style={{overflowWrap:"anywhere"}}>Wallet: {wallet}</h5>
          {[1,2].map(version => <div key={version}>
            <h6>EventManager v{version}</h6>
            <div style={{overflowX:"auto"}}>
              <table>
                <thead><tr><th>Variant / contract</th><th>Desired</th><th>Last observed</th><th>Status</th><th>Last verified</th></tr></thead>
                <tbody>{jobs.filter(j => j.walletAddress===wallet && j.contractVersion===version).map(j => <tr key={`${j.walletAddress}:${j.deploymentUuid}`}>
                  <td>{j.variant}<br/><small style={{overflowWrap:"anywhere"}}>{j.contractAddress}</small><br/><small title={j.deploymentUuid}>Deployment: {j.deploymentUuid.slice(0,8)}…</small></td>
                  <td>{permission(j.desiredAuthorized)}</td>
                  <td>{permission(j.observedAuthorized)}</td>
                  <td><strong>{j.status}</strong><br/><small>{descriptions[j.status]}</small>
                    {j.hasError && <p>Worker reported an error; see worker log.</p>}
                    {j.hasUnresolvedAttempt && <p>Unresolved transaction.</p>}</td>
                  <td>{j.checkedAt ? new Date(j.checkedAt).toLocaleString() : "Not verified"}
                    {j.observedBlockNumber !== null && <><br/><small>Block {j.observedBlockNumber}</small></>}</td>
                </tr>)}</tbody>
              </table>
            </div>
          </div>)}
        </section>)}
      </>}
    </section>
  );
}
