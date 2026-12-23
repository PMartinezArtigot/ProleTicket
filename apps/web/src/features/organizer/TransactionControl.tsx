import type { Hex } from "viem";
import type { Props, EventRow, Kind, Attempt } from "./organizerModel";
import type { OrganizerController } from "./useOrganizerWorkspace";
import { guardKey, stored, setStored, hashPattern, field, msg } from "./organizerModel";
export default function TransactionControl({
  identity: props,
  controller,
  e,
  kind,
  target,
  confirmed,
  allowed,
  attempts,
}: {
  identity: Props;
  controller: OrganizerController;
  e: EventRow;
  kind: Kind;
  target: string;
  confirmed: Hex | null;
  allowed: boolean;
  attempts: Attempt[];
}) {
  const { busy, send, run, verify, refresh, setError } = controller;
  const key = guardKey(props, e, kind, target),
    guard = stored(key);
  const relevant = attempts.filter((a) => a.kind === kind && a.target_id === target);
  const pending = relevant.find((a) => a.status === "PENDING");
  const suggested = hashPattern.test(guard) ? guard : (pending?.tx_hash ?? "");
  return (
    <div className="pto-transaction">
      <div className="pt-section-header">
        <strong>
          {kind === "CREATE"
            ? "Register event"
            : kind === "CATEGORY"
              ? "Register category"
              : kind === "SEATS"
                ? "Register seats"
                : "Publish event"}
        </strong>
        <span className={confirmed ? "pt-pill pt-pill-positive" : "pt-pill pt-pill-warning"}>
          {confirmed ? "Confirmed" : "Awaiting confirmation"}
        </span>
      </div>
      {confirmed ? (
        <details className="pt-inline-details">
          <summary>Recorded transaction</summary>
          <code>{confirmed}</code>
        </details>
      ) : (
        <>
          <p>
            <button
              type="button"
              disabled={busy || !allowed || !!guard || !!pending}
              onClick={() => void send(e, kind, target)}
            >
              Send {kind} transaction
            </button>
          </p>
          {guard && <p role="status">Local submission guard: {guard}</p>}
          {pending && <p>Unresolved candidate: {pending.tx_hash}</p>}
          <form
            className="pto-verify"
            key={`${target}:${kind}:${suggested}`}
            onSubmit={(ev) => {
              ev.preventDefault();
              const hash = field(new FormData(ev.currentTarget), "hash").trim();
              void run(() => verify(e, kind, target, hash));
            }}
          >
            <label className="pt-form-field">
              Verify / recover transaction hash{" "}
              <input
                name="hash"
                defaultValue={suggested}
                placeholder="0x…"
                pattern="0x[0-9a-fA-F]{64}"
                required
                disabled={busy}
              />
            </label>{" "}
            <button className="pt-button-secondary" disabled={busy}>
              Verify
            </button>
          </form>
          {guard && guard !== "STORAGE_UNAVAILABLE" && !pending && (
            <button
              className="pt-button-danger"
              type="button"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    "Only clear this local guard if you have checked MetaMask and the blockchain and established that no successful or pending submission exists. Clearing does not remove SQL attempts. Continue?",
                  )
                ) {
                  try {
                    setStored(key, "");
                    refresh();
                  } catch (e) {
                    setError(msg(e));
                  }
                }
              }}
            >
              Clear local guard after investigation
            </button>
          )}
        </>
      )}
      {relevant.length > 0 && (
        <details className="pt-inline-details">
          <summary>Transaction attempts ({relevant.length})</summary>
          <ul>
            {relevant.map((a) => (
              <li key={a.tx_hash}>
                {a.status}: {a.tx_hash} {a.detail ?? ""}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
