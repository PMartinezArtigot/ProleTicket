import { CHAIN_ID } from "../../config/network";
import { useState, useRef, useEffect, useCallback } from "react";
import { Link } from "react-router-dom";
import type { Session } from "../checkout/checkoutApi";
import {
  requirePass,
  remainingMs,
  type AdmissionPacket,
  type PassLifetime,
} from "../admissionPass/admissionPassPolicy";
import { assertConnected } from "../venueStaff/staffWallet";
import {
  createStaffChallenge,
  listStaffEvents,
  matchingStaffSession,
  verifyHolder,
  confirmEntry,
  StaffAdmissionError,
} from "./staffAdmissionApi";
import {
  validateEventPage,
  validateChallenge,
  challengeLifetime,
  parseHolderQr,
  validateVerified,
  pendingKey,
  parsePending,
  validateConfirmation,
  type StaffAdmissionEvent,
  type Challenge,
  type VerifiedEntry,
  type PendingEntry,
} from "./staffAdmissionPolicy";
import { prepareWalletTransaction, sendEntry } from "./staffAdmissionWallet";
import QrImage from "../qrCamera/QrImage";
import QrCamera from "../qrCamera/QrCamera";
import { BENEFITS, operationLabel } from "../admissionPass/admissionOperations";
import VerifiedSupport from "./VerifiedSupport";

type Page = ReturnType<typeof validateEventPage>;
type Result = ReturnType<typeof validateConfirmation>;
type Props = {
  address: string;
  chainId: number | undefined;
  getProvider: () => Promise<unknown>;
};
const foreground = () =>
  document.visibilityState === "visible" && document.hasFocus();
const safeError = (e: unknown, fallback: string) =>
  e instanceof StaffAdmissionError ? e.message : fallback;

export default function StaffAdmissionScreen({
  address,
  chainId,
  getProvider,
}: Props) {
  const [session, setSession] = useState<Session | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [event, setEvent] = useState<StaffAdmissionEvent | null>(null);
  const [operationBit, setOperationBit] = useState(0);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [packet, setPacket] = useState<AdmissionPacket | null>(null);
  const [manual, setManual] = useState("");
  const [verified, setVerified] = useState<VerifiedEntry | null>(null);
  const [pending, setPending] = useState<PendingEntry | null>(null);
  const [receipt, setReceipt] = useState<Result | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  const [checked, setChecked] = useState(false);
  const alive = useRef(false),
    operation = useRef<AbortController | null>(null),
    sending = useRef(false);
  const life = useRef<PassLifetime | null>(null);

  const clearActive = useCallback(() => {
    life.current = null;
    setChallenge(null);
    setPacket(null);
    setManual("");
    setVerified(null);
    setSeconds(0);
  }, []);
  const invalidate = useCallback(() => {
    if (!sending.current) {
      operation.current?.abort();
      operation.current = null;
      setBusy("");
    }
    clearActive();
  }, [clearActive]);
  useEffect(() => {
    alive.current = true;
    const background = () => {
      invalidate();
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") background();
    };
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) background();
    };
    const timer = window.setInterval(() => {
      if (!life.current) return;
      const left = remainingMs(life.current);
      if (left <= 0) {
        invalidate();
        setMessage("Challenge expired. Generate a fresh challenge.");
      } else setSeconds(Math.ceil(left / 1000));
    }, 200);
    window.addEventListener("blur", background);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", background);
    window.addEventListener("pageshow", restore);
    return () => {
      alive.current = false;
      operation.current?.abort();
      operation.current = null;
      life.current = null;
      window.clearInterval(timer);
      window.removeEventListener("blur", background);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", background);
      window.removeEventListener("pageshow", restore);
    };
  }, [invalidate]);
  useEffect(() => {
    if (!session) return;
    const key = pendingKey(session.userId, session.address);
    const changed = (e: StorageEvent) => {
      if (e.key !== key && e.key !== null) return;
      invalidate();
      setReceipt(null);
      setChecked(false);
      try {
        setPending(parsePending(localStorage.getItem(key)));
        setMessage(
          "Another tab changed the pending admission record. Reconcile before continuing.",
        );
      } catch {
        setMessage(
          "Pending admission storage is unreadable. Inspect the wallet before retrying.",
        );
      }
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [session, invalidate]);

  function current(c: AbortController) {
    return alive.current && operation.current === c && !c.signal.aborted;
  }
  function check(c: AbortController, requireLifetime = false) {
    requirePass(
      current(c) &&
        foreground() &&
        (!requireLifetime || (life.current && remainingMs(life.current) > 0)),
      "Admission request expired or interrupted",
    );
  }
  async function run(
    label: string,
    fn: (c: AbortController) => Promise<void>,
    fallback: string,
  ) {
    if (operation.current || !foreground()) return;
    const c = new AbortController();
    operation.current = c;
    setBusy(label);
    setMessage("");
    try {
      await fn(c);
    } catch (e) {
      if (current(c)) setMessage(safeError(e, fallback));
    } finally {
      if (current(c)) {
        operation.current = null;
        setBusy("");
      }
    }
  }
  async function fresh(c: AbortController, expected: Session | null) {
    const u = await matchingStaffSession(address, chainId, c.signal);
    check(c);
    requirePass(!expected || expected.userId === u.userId, "Session changed");
    const provider = await getProvider();
    await assertConnected(provider, address);
    check(c);
    return { u, provider };
  }
  function stored(u: Session) {
    return parsePending(localStorage.getItem(pendingKey(u.userId, u.address)));
  }
  function syncGuard(
    u: Session,
    p: PendingEntry | null,
    expected: PendingEntry | null,
  ) {
    const key = pendingKey(u.userId, u.address);
    const existing = parsePending(localStorage.getItem(key));
    requirePass(
      JSON.stringify(existing) === JSON.stringify(expected),
      "Pending admission changed in another tab",
    );
    if (p) localStorage.setItem(key, JSON.stringify(p));
    else localStorage.removeItem(key);
    requirePass(
      JSON.stringify(parsePending(localStorage.getItem(key))) ===
        JSON.stringify(p),
      "Could not preserve admission recovery reference",
    );
  }

  function load(after: string | null = null) {
    void run(
      "Checking staff assignments…",
      async (c) => {
        clearActive();
        setReceipt(null);
        setEvent(null);
        setPage(null);
        const { u } = await fresh(c, null);
        setSession(u);
        setPending(stored(u));
        setChecked(false);
        const result = validateEventPage(
          (await listStaffEvents(u, after, c.signal)).data,
        );
        await fresh(c, u);
        check(c);
        setPage(result);
      },
      "Could not load assigned events. Check your signed-in staff wallet and selected deployment. Pending storage must be available.",
    );
  }
  function choose(e: StaffAdmissionEvent) {
    invalidate();
    setEvent(e);
    setOperationBit(0);
    setReceipt(null);
    setMessage("");
    setChecked(false);
  }
  function generate() {
    if (!event || !event.admissionOpen || !session || pending) return;
    void run(
      "Generating staff challenge…",
      async (c) => {
        clearActive();
        setReceipt(null);
        const { u } = await fresh(c, session);
        requirePass(!stored(u), "Unresolved admission exists");
        const res = await createStaffChallenge(u, event.eventUuid, c.signal, operationBit);
        check(c);
        const created = validateChallenge(res.data, event, address, operationBit),
          lifetime = challengeLifetime(created, res);
        await fresh(c, u);
        check(c);
        requirePass(remainingMs(lifetime) > 0, "Challenge expired");
        life.current = lifetime;
        setSeconds(Math.ceil(remainingMs(lifetime) / 1000));
        setChallenge(created);
      },
      "Challenge unavailable. Refresh assignments, check the admission window and try again.",
    );
  }
  function capture(raw: string) {
    if (!challenge || !life.current || remainingMs(life.current) <= 0)
      return false;
    try {
      const p = parseHolderQr(raw, challenge.challenge);
      setPacket(p);
      setManual("");
      setMessage("Customer QR captured. Verify before admitting or delivering benefits.");
      return true;
    } catch {
      setMessage("QR does not match the current staff challenge.");
      return false;
    }
  }
  function verify() {
    if (!session || !event || !challenge || pending) return;
    let scanned: AdmissionPacket;
    try {
      scanned = packet ?? parseHolderQr(manual, challenge.challenge);
    } catch {
      setMessage("Paste or scan the customer's QR for this challenge.");
      return;
    }
    setManual("");
    void run(
      "Verifying ticket and signature…",
      async (c) => {
        check(c, true);
        const { u } = await fresh(c, session);
        check(c, true);
        requirePass(!stored(u), "Unresolved admission exists");
        const res = await verifyHolder(u, scanned, c.signal);
        const entry = await validateVerified(
          res.data,
          event,
          challenge,
          scanned,
          address,
        );
        await fresh(c, u);
        check(c, true);
        setPacket(scanned);
        setVerified(entry);
        setMessage("Credential verified. " + (entry.benefitBit ? "The benefit has not been consumed." : "The ticket has not been redeemed."));
      },
      "Verification failed. Request a fresh staff challenge and check the customer's ticket.",
    );
  }
  function submit() {
    if (!session || !event || !challenge || !packet || !verified || pending)
      return;
    const selected = event,
      challengeAtClick = challenge,
      scanned = packet,
      expected = verified;
    void run(
      "Rechecking credential and preparing wallet…",
      async (c) => {
        check(c, true);
        const { u, provider } = await fresh(c, session);
        requirePass(!stored(u), "Unresolved admission exists");
        check(c, true);
        // Revalidate immediately before opening the wallet; never blindly reuse stale calldata.
        const res = await verifyHolder(u, scanned, c.signal);
        const currentEntry = await validateVerified(
          res.data,
          selected,
          challengeAtClick,
          scanned,
          address,
        );
        requirePass(
          currentEntry.digest === expected.digest &&
            currentEntry.data === expected.data,
          "Admission transaction changed",
        );
        const prepared = await prepareWalletTransaction(
          provider,
          address,
          currentEntry,
        );
        await fresh(c, u);
        check(c, true);
        const guard: PendingEntry = {
          version: 1,
          eventUuid: selected.eventUuid,
          variant: selected.variant,
          challenge: challengeAtClick.challenge,
          txHash: null,
          ...(challengeAtClick.benefitBit ? {benefitBit: challengeAtClick.benefitBit} : {}),
        };
        syncGuard(u, guard, null);
        setPending(guard);
        setReceipt(null);
        setChecked(false);
        // The recovery reference is persisted BEFORE any wallet submission, but never calldata or signature.
        sending.current = true;
        clearActive();
        setBusy("Approve redemption in the staff wallet…");
        try {
          const txHash = await sendEntry(prepared);
          const updated = { ...guard, txHash };
          // Preserve the returned hash even if the wallet popup hid or unmounted the page.
          try {
            syncGuard(u, updated, guard);
          } catch {
            if (current(c)) {
              setPending(updated);
              setMessage(
                "Transaction hash received but storage changed. Save the hash and reconcile; do not resend.",
              );
            }
            return;
          }
          if (current(c)) {
            setPending(updated);
            setMessage(
              "Transaction submitted. Check and confirm the blockchain receipt.",
            );
          }
        } catch {
          if (current(c))
            setMessage(
              "Wallet submission was declined or its outcome is unknown. Check the wallet and reconcile before another scan.",
            );
        } finally {
          sending.current = false;
        }
      },
      "Redemption was not submitted. Refresh the challenge and check the staff wallet.",
    );
  }
  function reconcile() {
    if (!session || !pending) return;
    const original = pending;
    void run(
      "Checking canonical redemption receipt…",
      async (c) => {
        const { u } = await fresh(c, session);
        const saved = stored(u);
        requirePass(
          saved &&
            saved.challenge === original.challenge &&
            saved.eventUuid === original.eventUuid &&
            saved.variant === original.variant &&
            (saved.benefitBit ?? 0) === (original.benefitBit ?? 0) &&
            (saved.txHash === original.txHash || saved.txHash === null),
          "Pending entry changed",
        );
        const res = await confirmEntry(u, original, c.signal);
        const result = validateConfirmation(res.data, original);
        await fresh(c, u);
        check(c);
        setReceipt(result);
        setChecked(false);
        if (result.status === "UNCONFIRMED") {
          setMessage(
            "No confirmed receipt yet. Do not admit, deliver a benefit, or resend. Check again after inspecting the wallet.",
          );
          return;
        }
        syncGuard(u, null, saved);
        setPending(null);
        clearActive();
        setMessage(
          result.status === "CONFIRMED"
            ? ""
            : "Redemption reverted. Do not admit or deliver a benefit. Generate a new challenge.",
        );
      },
      "Receipt could not be reconciled. Keep the pending record and inspect the wallet; do not resend.",
    );
  }
  function releaseUnsent() {
    if (
      !session ||
      !pending ||
      pending.txHash ||
      receipt?.status !== "UNCONFIRMED" ||
      !checked
    )
      return;
    const original = pending;
    void run(
      "Checking unresolved wallet request…",
      async (c) => {
        const { u } = await fresh(c, session);
        const saved = stored(u);
        requirePass(
          saved && JSON.stringify(saved) === JSON.stringify(original),
          "Pending entry changed",
        );
        const result = validateConfirmation(
          (await confirmEntry(u, original, c.signal)).data,
          original,
        );
        await fresh(c, u);
        check(c);
        setReceipt(result);
        setChecked(false);
        if (result.status !== "UNCONFIRMED") {
          syncGuard(u, null, saved);
          setPending(null);
          return;
        }
        // Explicit operator acknowledgement only, after another server recovery attempt.
        syncGuard(u, null, saved);
        setPending(null);
        setReceipt(null);
        clearActive();
        setMessage(
          "Unsent reference released. Generate a new challenge; never reuse an old signature.",
        );
      },
      "Could not release the pending reference. Keep it until the wallet has been checked.",
    );
  }
  const enabled = address && chainId === CHAIN_ID;
  return (
    <main className="ptsa">
      <header className="ptsa-heading">
        <h1>Venue admission</h1>
        <p>Verify entry passes and consume one-time VIP benefits.</p>
      </header>
      {!enabled ? (
        <p role="alert">
          Connect the staff wallet on the selected network and sign in from{" "}
          <Link to="/workspace">My workspace</Link>.
        </p>
      ) : (
        <>
          <div className="ptsa-toolbar">
            <button type="button" disabled={!!busy} onClick={() => load()}>
              Load / refresh assigned events
            </button>
            <Link to="/workspace">My workspace</Link>
          </div>
          {message && (
            <p className="ptsa-notice" role="status">
              {message}
            </p>
          )}
          {busy && <p role="status">{busy}</p>}
          {pending && (
            <section className="ptsa-panel" aria-label="Pending redemption">
              <h2>Pending redemption</h2>
              <p>
                Do not admit or deliver a benefit until the receipt is confirmed. This record
                survives a wallet switch or reload.
              </p>
              <dl>
                <dt>Operation</dt>
                <dd>{operationLabel(pending.benefitBit ?? 0)}</dd>
                <dt>Event reference</dt>
                <dd>{pending.eventUuid}</dd>
                <dt>Challenge reference</dt>
                <dd>{pending.challenge}</dd>
                <dt>Transaction hash</dt>
                <dd>
                  {pending.txHash ?? "Not received — check wallet history"}
                </dd>
              </dl>
              <button type="button" disabled={!!busy} onClick={reconcile}>
                Check redemption receipt
              </button>
              {!pending.txHash && receipt?.status === "UNCONFIRMED" && (
                <>
                  <label className="ptsa-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!!busy}
                      onChange={(e) => setChecked(e.target.checked)}
                    />
                    I checked the wallet and no redemption transaction was sent.
                  </label>
                  <button
                    type="button"
                    disabled={!checked || !!busy}
                    onClick={releaseUnsent}
                  >
                    Release unsent reference
                  </button>
                </>
              )}
            </section>
          )}
          {receipt?.status === "CONFIRMED" && (
            <section className="ptsa-confirmed" role="status">
              <h2>{receipt.benefitBit ? "VIP benefit confirmed" : "Admission confirmed"}</h2>
              <p>
                {receipt.benefitBit ? `Deliver ${operationLabel(receipt.benefitBit)} once; consumption is confirmed on-chain.` : "Blockchain entry redemption and receipt reconciliation succeeded. Do not admit again if the holder has already entered."}
              </p>
              <dl>
                <dt>Transaction</dt>
                <dd>{receipt.txHash}</dd>
                <dt>Block</dt>
                <dd>{receipt.blockNumber}</dd>
              </dl>
              <button
                type="button"
                disabled={!!busy || !!pending}
                onClick={() => {
                  setReceipt(null);
                  setMessage("");
                }}
              >
                Next customer
              </button>
            </section>
          )}
          {!pending && receipt?.status !== "CONFIRMED" && page && (
            <section className="ptsa-panel">
              <h2>Assigned events</h2>
              {page.unavailable > 0 && (
                <p>
                  {page.unavailable} assignment(s) unavailable or not currently
                  verified.
                </p>
              )}
              {!page.events.length && (
                <p>No verified assignments on this page.</p>
              )}
              <div className="ptsa-events">
                {page.events.map((e) => (
                  <button
                    type="button"
                    key={e.eventUuid}
                    disabled={!!busy}
                    aria-pressed={e.eventUuid === event?.eventUuid}
                    onClick={() => choose(e)}
                    className="ptsa-event"
                  >
                    <strong>{e.title}</strong>
                    <span>
                      {e.venue} ·{" "}
                      {e.variant === "ERC721" ? "ERC-721" : "ERC-1155"}
                    </span>
                    <span>
                      {e.admissionOpen
                        ? "Admission open"
                        : `${e.status} · Admission closed`}
                    </span>
                  </button>
                ))}
              </div>
              {page.nextCursor && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => load(page.nextCursor)}
                >
                  Next assignments
                </button>
              )}
            </section>
          )}
          {!pending && receipt?.status !== "CONFIRMED" && event && (
            <section className="ptsa-panel" aria-label="Selected event">
              <h2>{event.title}</h2>
              {!event.admissionOpen ? (
                <p>
                  Admission is closed. Refresh assignments when the event opens.
                </p>
              ) : !challenge ? (
                <>
                  <label>Admission operation
                    <select value={operationBit} disabled={!!busy} onChange={e => setOperationBit(Number(e.target.value))}>
                      <option value={0}>Venue entry</option>
                      {BENEFITS.map(b => <option key={b.bit} value={b.bit}>{b.label}</option>)}
                    </select>
                  </label>
                  <button type="button" disabled={!!busy} onClick={generate}>
                    Generate staff challenge
                  </button>
                  {!busy && (
                    <QrCamera
                      label="Check camera access"
                      onScan={() => false}
                    />
                  )}
                </>
              ) : (
                <>
                  <p className="ptsa-timer">
                    {operationLabel(challenge.benefitBit ?? 0)} · Challenge expires in <strong>{seconds}s</strong>
                  </p>
                  {!verified && !packet && (
                    <>
                      <p>Show this challenge QR to the customer.</p>
                      <QrImage
                        text={JSON.stringify(challenge)}
                        label="Staff challenge QR"
                      />
                      <details>
                        <summary>{challenge.benefitBit ? "Manual benefit challenge JSON" : "Manual challenge code"}</summary>
                        <code className="ptsa-code">{challenge.benefitBit ? JSON.stringify(challenge) : challenge.challenge}</code>
                      </details>
                      <QrCamera
                        key={challenge.challenge}
                        label="Scan customer admission QR"
                        onScan={capture}
                      />
                      <label htmlFor="ptsa-manual">
                        Or paste customer QR content
                      </label>
                      <textarea
                        id="ptsa-manual"
                        rows={3}
                        value={manual}
                        maxLength={512}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(e) => setManual(e.target.value)}
                      />
                    </>
                  )}
                  {packet && !verified && <p>Customer QR captured.</p>}
                  {!verified && (
                    <button
                      type="button"
                      disabled={!!busy || (!packet && !manual.trim())}
                      onClick={verify}
                    >
                      Verify customer ticket
                    </button>
                  )}
                  {verified && (
                    <div className="ptsa-review">
                      <h3>{verified.benefitBit ? "Verified — benefit not yet consumed" : "Verified — not yet admitted"}</h3>
                      <p>{operationLabel(verified.benefitBit)}</p>
                      {verified.benefitBit === 0 && <VerifiedSupport selections={verified.assistanceSelections} />}
                      <p>
                        {event.variant === "ERC721" ? "ERC-721" : "ERC-1155"} ·
                        Token #{verified.tokenId}
                      </p>
                      <p>
                        Submit a zero-value redemption transaction from the
                        connected staff wallet. The wallet pays test-network gas.
                      </p>
                      <button type="button" disabled={!!busy} onClick={submit}>
                        {verified.benefitBit ? "Submit benefit consumption" : "Submit admission redemption"}
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className="ptsa-secondary"
                    disabled={!!busy}
                    onClick={() => {
                      invalidate();
                      setMessage("Challenge cleared.");
                    }}
                  >
                    Clear challenge
                  </button>
                </>
              )}
            </section>
          )}
        </>
      )}
    </main>
  );
}
