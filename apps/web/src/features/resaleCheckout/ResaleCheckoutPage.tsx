import { CHAIN_ID } from "../../config/network";
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useAccount } from "wagmi";
import type { Connector } from "wagmi";
import { eur } from "../resaleCatalogue/resaleCatalogueApi";
import { assertWallet, requireProvider } from "../resale/resaleWallet";
import {
  customer,
  status,
  reserve,
  quote,
  pay,
  secondsLeft,
  canPay,
} from "./resaleCheckoutApi";
import type { Reservation, Scenario } from "./resaleCheckoutApi";
import ResaleFeeSummary from "./ResaleFeeSummary";
import ResaleAssistance from "./ResaleAssistance";
import "./resaleCheckout.css";

function Checkout({
  id,
  address,
  chainId,
  connector,
}: {
  id: string;
  address: string;
  chainId: number;
  connector: Connector;
}) {
  const [r, setR] = useState<Reservation | null>(null),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now()),
    [needs, setNeeds] = useState<number[]>([]),
    [scenario, setScenario] = useState<Scenario>("APPROVE"),
    [accepted, setAccepted] = useState(false);
  const alive = useRef(false),
    locked = useRef(false),
    requestKey = useRef<string | null>(null);
  useEffect(() => {
    let current = true;
    alive.current = true;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    async function init() {
      try {
        const u = await customer(address, chainId);
        await assertWallet(
          requireProvider(await connector.getProvider()),
          address,
        );
        const data = await status(u, id);
        if (current) setR(data.reservation);
      } catch (e) {
        if (current)
          setError(e instanceof Error ? e.message : "Checkout unavailable");
      } finally {
        if (current) setLoading(false);
      }
    }
    void init();
    return () => {
      current = false;
      alive.current = false;
      window.clearInterval(timer);
    };
  }, [address, chainId, connector, id]);
  async function run(
    fn: (u: Awaited<ReturnType<typeof customer>>) => Promise<void>,
  ) {
    if (locked.current || !alive.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const u = await customer(address, chainId);
      await assertWallet(
        requireProvider(await connector.getProvider()),
        address,
      );
      if (alive.current) await fn(u);
    } catch (e) {
      if (alive.current)
        setError(e instanceof Error ? e.message : "Checkout unavailable");
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  const q = r?.quote ?? null,
    remaining = r ? secondsLeft(r.expiresAt, now) : 0;
  const holding = r?.status === "HELD" && remaining > 0;
  const terminal = r && ["DECLINED", "EXPIRED", "REVERSED"].includes(r.status);
  const canReserve = !r || terminal || (r.status === "HELD" && !holding);
  const disabled = busy || loading;
  async function refresh() {
    await run(async (u) => {
      const data = await status(u, id);
      if (alive.current) {
        setR(data.reservation);
        setAccepted(false);
      }
    });
  }
  async function start() {
    await run(async (u) => {
      requestKey.current ??= crypto.randomUUID();
      const value = await reserve(u, id, requestKey.current);
      if (alive.current) {
        setR(value);
        setAccepted(false);
        setNeeds([]);
        requestKey.current = null;
      }
    });
  }
  return (
    <main className="ptrb">
      <Link to="/resale">← Back to resale listings</Link>
      <header>
        <h1>Resale checkout</h1>
        <p>Reserve one ticket and review your mock payment.</p>
      </header>
      {error && (
        <div role="alert" className="ptrb-error">
          {error} <Link to="/workspace">My workspace</Link>
        </div>
      )}
      {loading && <p role="status">Checking your session and reservations…</p>}
      <div className="ptrb-actions">
        <button
          type="button"
          className="ptrb-secondary"
          disabled={disabled}
          onClick={refresh}
        >
          Refresh checkout status
        </button>
        {canReserve && (
          <button
            type="button"
            className="ptrb-primary"
            disabled={disabled}
            onClick={start}
          >
            {r ? "Reserve again" : "Reserve ticket"}
          </button>
        )}
      </div>
      {!r && !loading && (
        <p>
          Availability will be verified again before creating your exclusive
          reservation.
        </p>
      )}
      {r && (
        <>
          <section className="ptrb-panel">
            <h2>{r.ticket.title}</h2>
            <p>
              {r.ticket.venue} · {r.ticket.category}
            </p>
            <p>
              {r.ticket.seat
                ? `Section ${r.ticket.seat.section} · Row ${r.ticket.seat.row} · Seat ${r.ticket.seat.label}`
                : "General admission — unassigned"}
            </p>
            <p>
              Asking price: <strong>{eur(r.priceMinor)}</strong>
            </p>
            <p role="status">
              <strong>
                {r.status === "HELD"
                  ? holding
                    ? `Reserved for ${remaining}s`
                    : "Reservation expired"
                  : r.status === "CAPTURED"
                    ? "Mock payment captured — awaiting blockchain settlement"
                    : r.status === "COMPLETED"
                      ? "Blockchain settlement confirmed"
                      : r.status === "REVERSED"
                        ? "Mock payment reversed"
                        : r.status === "DECLINED"
                          ? "Mock payment declined — reservation released"
                          : "Reservation expired"}
              </strong>
            </p>
            {r.status === "CAPTURED" && (
              <p>
                The transfer has not yet been confirmed by ProleTicket. An
                expired unsigned reservation is reversed; a submitted
                transaction must be reconciled first. Refresh to check status.
              </p>
            )}
            {r.status === "COMPLETED" && (
              <p>
                The transfer to your connected wallet has been verified. Your
                mock receipt and any unused gas refund are available in My
                Tickets under Resale financial history.
              </p>
            )}
            {r.payment && (
              <p>
                Mock decision: {r.payment.decision} ·{" "}
                {eur(r.payment.amountMinor)}
                {r.payment.assistanceRequested
                  ? " · Private assistance requested"
                  : ""}
              </p>
            )}
          </section>
          {holding && (
            <div className="ptrb-grid">
              <div className="ptrb-stack">
                <ResaleAssistance
                  value={needs}
                  onChange={setNeeds}
                  disabled={disabled}
                />
                <fieldset className="ptrb-field" disabled={disabled}>
                  <legend>Mock payment scenario</legend>
                  <label className="ptrb-choice">
                    <input
                      type="radio"
                      name="scenario"
                      checked={scenario === "APPROVE"}
                      onChange={() => {
                        setScenario("APPROVE");
                        setAccepted(false);
                      }}
                    />
                    Approve payment
                  </label>
                  <label className="ptrb-choice">
                    <input
                      type="radio"
                      name="scenario"
                      checked={scenario === "DECLINE"}
                      onChange={() => {
                        setScenario("DECLINE");
                        setAccepted(false);
                      }}
                    />
                    Decline payment
                  </label>
                  <p>
                    No card numbers or actual banking details are collected.
                  </p>
                </fieldset>
              </div>
              <div className="ptrb-stack">
                {q && <ResaleFeeSummary quote={q} now={now} />}
                <button
                  type="button"
                  className="ptrb-secondary"
                  disabled={disabled}
                  onClick={() =>
                    void run(async (u) => {
                      const next = await quote(u, r.id);
                      if (alive.current) {
                        setR({ ...r, quote: next });
                        setAccepted(false);
                      }
                    })
                  }
                >
                  {q ? "Refresh fee quote" : "Calculate fees"}
                </button>
                {q && (
                  <section className="ptrb-panel">
                    <label className="ptrb-choice">
                      <input
                        type="checkbox"
                        disabled={disabled}
                        checked={accepted}
                        onChange={(e) => setAccepted(e.target.checked)}
                      />
                      I accept the displayed total of {eur(q.totalMinor)} for
                      this simulated payment.
                    </label>
                    <button
                      type="button"
                      className="ptrb-primary"
                      disabled={
                        disabled || !canPay(r, q, now, accepted, scenario)
                      }
                      onClick={() =>
                        void run(async (u) => {
                          const next = await pay(u, r, q, scenario, needs);
                          if (alive.current) {
                            setR(next);
                            setAccepted(false);
                            setNeeds([]);
                          }
                        })
                      }
                    >
                      Simulate payment
                    </button>
                  </section>
                )}
              </div>
            </div>
          )}
          {!holding && q && <ResaleFeeSummary quote={q} now={now} />}
        </>
      )}
      {busy && <p role="status">Verifying checkout…</p>}
    </main>
  );
}
export default function ResaleCheckoutPage() {
  const { listingId } = useParams(),
    { address, chainId, connector } = useAccount();
  if (!listingId || !address || chainId !== CHAIN_ID || !connector)
    return (
      <main className="ptrb">
        <h1>Resale checkout</h1>
        <p>Connect your wallet on the selected network and sign in as a customer.</p>
        <Link to="/workspace">My workspace</Link> ·{" "}
        <Link to="/resale">Resale listings</Link>
      </main>
    );
  return (
    <Checkout
      key={listingId + ":" + address + ":" + chainId + ":" + connector.uid}
      id={listingId}
      address={address}
      chainId={chainId}
      connector={connector}
    />
  );
}
