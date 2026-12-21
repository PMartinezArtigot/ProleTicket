import { useEffect, useRef, useState } from "react";
import { money } from "../checkout/checkoutApi";
import { matchingSession } from "../tickets/ticketsApi";
import type { Listing } from "../resale/resaleApi";
import { assertWallet, requireProvider } from "../resale/resaleWallet";
import {
  fetchCancellation,
  reserveCancellation,
  quoteCancellation,
  prepareCancellation,
  payCancellation,
} from "./cancellationApi";
import type { Cancellation, CancellationPayment } from "./cancellationApi";
import { signCancellation } from "./cancellationWallet";
import "./cancellation.css";

const labels: Record<Cancellation["status"], string> = {
  HELD: "Cancellation reserved",
  CAPTURED: "Fee captured — awaiting blockchain reconciliation",
  COMPLETED: "Listing cancelled — ticket remains yours",
  REVERSED: "Mock payment reversed — cancellation not confirmed",
  EXPIRED: "Reservation expired",
  DECLINED: "Mock payment declined — listing still active",
};
async function readStatus(
  address: string,
  chainId: number | undefined,
  id: string,
) {
  const u = await matchingSession(address, chainId);
  const result = await fetchCancellation(u, id);
  const fresh = await matchingSession(address, chainId);
  if (fresh.userId !== u.userId) throw new Error("Session changed");
  return result.reservation;
}
export default function CancellationPanel({
  listing,
  address,
  chainId,
  getProvider,
  onClose,
}: {
  listing: Listing;
  address: string;
  chainId: number | undefined;
  getProvider: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [reservation, setReservation] = useState<Cancellation | null>(null),
    [loaded, setLoaded] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [accepted, setAccepted] = useState(false),
    [scenario, setScenario] = useState<"APPROVE" | "DECLINE">("APPROVE"),
    [now, setNow] = useState(() => Date.now()),
    [retry, setRetry] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    let ignore = false;
    heading.current?.focus();
    void readStatus(address, chainId, listing.id).then(
      (result) => {
        if (ignore) return;
        setReservation(result);
        setLoaded(true);
        setChecking(false);
      },
      (e: unknown) => {
        if (ignore) return;
        setError(
          e instanceof Error ? e.message : "Could not load cancellation status",
        );
        setChecking(false);
      },
    );
    return () => {
      ignore = true;
    };
  }, [address, chainId, listing.id]);
  const alive = useRef(false),
    locked = useRef(false),
    requestKey = useRef<string | null>(null),
    signed = useRef<CancellationPayment | null>(null);
  useEffect(() => {
    alive.current = true;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
      signed.current = null;
    };
  }, []);
  async function run(fn: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      if (alive.current)
        setError(
          e instanceof Error ? e.message : "Cancellation request failed",
        );
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function refresh() {
    const result = await readStatus(address, chainId, listing.id);
    if (!alive.current) return;
    setLoaded(true);
    setReservation(result);
    if (result && result.status !== "HELD") {
      signed.current = null;
      setRetry(false);
      requestKey.current = null;
    }
  }
  async function reserve() {
    const u = await matchingSession(address, chainId);
    requestKey.current ??= crypto.randomUUID();
    const r = await reserveCancellation(u, listing.id, requestKey.current);
    const fresh = await matchingSession(address, chainId);
    if (fresh.userId !== u.userId) throw new Error("Session changed");
    if (alive.current) {
      setReservation(r);
      setLoaded(true);
      setAccepted(false);
      requestKey.current = null;
    }
  }
  async function quote() {
    if (!reservation) return;
    const u = await matchingSession(address, chainId),
      q = await quoteCancellation(u, reservation.id);
    const fresh = await matchingSession(address, chainId);
    if (fresh.userId !== u.userId) throw new Error("Session changed");
    if (alive.current) {
      setReservation({ ...reservation, quote: q });
      setAccepted(false);
      signed.current = null;
      setRetry(false);
    }
  }
  async function pay() {
    if (!reservation?.quote) return;
    const r = reservation,
      q = r.quote,
      u = await matchingSession(address, chainId),
      provider = requireProvider(await getProvider());
    await assertWallet(provider, address);
    if (!signed.current) {
      if (!accepted || !q || !q.live || Date.parse(q.expiresAt) <= Date.now())
        throw new Error("Review a live cancellation quote first");
      const p = await prepareCancellation(u, r.id, q.id);
      if (!alive.current) return;
      const signature = await signCancellation(
        provider,
        address,
        listing,
        r,
        q,
        p,
      );
      if (!alive.current) return;
      signed.current = {
        reservationId: r.id,
        quoteId: q.id,
        totalMinor: q.totalMinor,
        marketplaceId: p.marketplaceId,
        deploymentKey: p.deploymentKey,
        nonce: p.nonce,
        deadline: p.deadline,
        signature,
        scenario,
        accepted: true,
      };
      setRetry(true);
    }
    const fresh = await matchingSession(address, chainId);
    if (fresh.userId !== u.userId) throw new Error("Session changed");
    await assertWallet(provider, address);
    if (!alive.current) return;
    const result = await payCancellation(u, signed.current);
    const after = await matchingSession(address, chainId);
    if (after.userId !== u.userId) throw new Error("Session changed");
    if (alive.current) {
      setReservation(result);
      signed.current = null;
      setRetry(false);
      setAccepted(false);
    }
  }
  const r = reservation,
    q = r?.quote;
  const live = r?.status === "HELD" && Date.parse(r.expiresAt) > now;
  const quoteLive = !!q && q.live && Date.parse(q.expiresAt) > now;
  const canBegin =
    listing.status === "ACTIVE" &&
    listing.registration === "ACTIVE" &&
    Number(listing.expiresAt) * 1000 > now &&
    (!r ||
      r.status === "EXPIRED" ||
      r.status === "DECLINED" ||
      r.status === "REVERSED" ||
      (r.status === "HELD" && !live));
  return (
    <section className="ptc-panel" aria-label="Cancel resale listing">
      <header className="pts-heading">
        <div>
          <h2 ref={heading} tabIndex={-1}>
            Cancel resale listing
          </h2>
          <p>
            Token #{listing.tokenId} · {listing.variant} ·{" "}
            {money(listing.priceMinor)}
          </p>
        </div>
        <button type="button" disabled={busy} onClick={onClose}>
          Close
        </button>
      </header>
      <p className="pts-note">
        The ticket stays in your wallet. You pay only the estimated cancellation
        gas fee using simulated payment; no wallet transaction or real card
        details are required.
      </p>
      <div className="pts-navigation">
        <button
          type="button"
          disabled={busy || checking}
          onClick={() => void run(refresh)}
        >
          Check / refresh cancellation status
        </button>
        {loaded && canBegin && !retry && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(reserve)}
          >
            Reserve cancellation
          </button>
        )}
      </div>
      {loaded && !canBegin && !r && (
        <p role="status">
          {listing.status === "CANCELLED"
            ? "This listing is already cancelled."
            : listing.status === "EXPIRED" ||
                Number(listing.expiresAt) * 1000 <= now
              ? "This listing has expired. Refresh your listings for the latest status."
              : "Registration is awaiting reconciliation. Refresh your listings before trying again."}
        </p>
      )}
      {r && (
        <p role="status">
          <strong>{labels[r.status]}</strong>
          {r.status === "HELD" && !live ? " — expired; refresh" : ""}
        </p>
      )}
      {error && (
        <p role="alert" className="pts-error">
          {error}
        </p>
      )}
      {live && !retry && (
        <button type="button" disabled={busy} onClick={() => void run(quote)}>
          {q ? "Refresh gas quote" : "Calculate cancellation fee"}
        </button>
      )}
      {q && (
        <dl className="pts-facts">
          <dt>Gas-only fee (estimated)</dt>
          <dd>{money(q.totalMinor)}</dd>
          <dt>Quote valid until</dt>
          <dd>{new Date(q.expiresAt).toLocaleTimeString()}</dd>
        </dl>
      )}
      {live && quoteLive && !retry && (
        <div className="ptc-payment">
          <label>
            Mock card response
            <select
              disabled={busy}
              value={scenario}
              onChange={(e) =>
                setScenario(
                  e.target.value === "DECLINE" ? "DECLINE" : "APPROVE",
                )
              }
            >
              <option value="APPROVE">Approve</option>
              <option value="DECLINE">Decline</option>
            </select>
          </label>
          <label className="ptc-consent">
            <input
              type="checkbox"
              checked={accepted}
              disabled={busy}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            I authorize cancellation and accept the quoted simulated fee.
          </label>
          <button
            type="button"
            disabled={busy || !accepted}
            onClick={() => void run(pay)}
          >
            Sign cancellation and simulate payment
          </button>
          <p className="pts-note">
            The fee includes a gas budget and buffer. The actual blockchain cost
            is recorded separately.
          </p>
        </div>
      )}
      {retry && (
        <div className="pts-navigation">
          <button type="button" disabled={busy} onClick={() => void run(pay)}>
            Retry identical signed payment
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              signed.current = null;
              setRetry(false);
              setAccepted(false);
              void run(refresh);
            }}
          >
            Discard local retry and refresh
          </button>
        </div>
      )}
      {r?.payment && (
        <dl className="pts-facts">
          <dt>Mock payment decision</dt>
          <dd>{r.payment.decision}</dd>
          <dt>Reference</dt>
          <dd>
            <code>{r.payment.reference}</code>
          </dd>
          {r.payment.reversalReason && (
            <>
              <dt>Reversal</dt>
              <dd>{r.payment.reversalReason}</dd>
            </>
          )}
        </dl>
      )}
      {r?.status === "COMPLETED" && (
        <p className="pts-note">
          The unused cancellation gas budget is refunded in your mock financial
          history. Refresh My Tickets to list the same ticket again, provided
          the event’s resale window remains open.
        </p>
      )}
      {(busy || checking) && <p role="status">Checking cancellation…</p>}
    </section>
  );
}
