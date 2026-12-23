import QrCamera from "../qrCamera/QrCamera";
import { operationLabel } from "./admissionOperations";
import { useCallback, useEffect, useRef, useState } from "react";
import { matchingSession } from "../tickets/ticketsApi";
import { assertConnected } from "../venueStaff/staffWallet";
import {
  preparePass,
  authorizePass,
  AdmissionRequestError,
} from "./admissionApi";
import { signAdmission } from "./admissionWallet";
import AdmissionQr from "./AdmissionQr";
import {
  parseChallenge,
  validatePrepared,
  validateAuthorized,
  makeLifetime,
  remainingMs,
  type AdmissionTicket,
  type AdmissionPacket,
  type PreparedAdmission,
  type PassLifetime,
} from "./admissionPassPolicy";
import type { Session } from "../checkout/checkoutApi";

type Phase =
  | "idle"
  | "preparing"
  | "review"
  | "signing"
  | "returning"
  | "authorizing"
  | "ready";
type Review = {
  prepared: PreparedAdmission;
  session: Session;
  lifetime: PassLifetime;
};
const visible = () =>
  document.visibilityState === "visible" && document.hasFocus();

async function waitForReturn(signal: AbortSignal, lifetime: PassLifetime) {
  while (!visible()) {
    if (signal.aborted || remainingMs(lifetime) === 0)
      throw new Error("Challenge expired");
    await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
  }
  if (signal.aborted || remainingMs(lifetime) === 0)
    throw new Error("Challenge expired");
}

export default function AdmissionPassPanel({
  ticket,
  address,
  chainId,
  getProvider,
  onClose,
}: {
  ticket: AdmissionTicket;
  address: string;
  chainId: number | undefined;
  getProvider: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [input, setInput] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [packet, setPacket] = useState<AdmissionPacket | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [notice, setNotice] = useState("");
  const phaseRef = useRef<Phase>("idle");
  const operation = useRef<AbortController | null>(null);
  const lifetimeRef = useRef<PassLifetime | null>(null);
  const mounted = useRef(false);

  const transition = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);
  const clear = useCallback(
    (message = "") => {
      operation.current?.abort();
      operation.current = null;
      lifetimeRef.current = null;
      setInput("");
      setReview(null);
      setPacket(null);
      setSeconds(0);
      setNotice(message);
      transition("idle");
    },
    [transition],
  );

  useEffect(() => {
    mounted.current = true;
    const background = () => {
      // Only a deliberate, active typed-data wallet prompt can survive a temporary
      // switch. No QR exists during these phases. Everything else is discarded.
      if (phaseRef.current === "signing" || phaseRef.current === "returning")
        return;
      clear(
        "Admission pass cleared for privacy. Request a fresh staff challenge.",
      );
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") background();
    };
    const tick = () => {
      const lifetime = lifetimeRef.current;
      if (!lifetime) return;
      const ms = remainingMs(lifetime);
      if (ms === 0) clear("Staff challenge expired. Request a new one.");
      else setSeconds(Math.ceil(ms / 1000));
    };
    window.addEventListener("blur", background);
    document.addEventListener("visibilitychange", visibility);
    const pagehide = () => clear();
    window.addEventListener("pagehide", pagehide);
    // A bfcache page must never restore a QR or outstanding authorization.
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) clear("Page restored; request a fresh staff challenge.");
    };
    window.addEventListener("pageshow", restore);
    const timer = window.setInterval(tick, 200);
    return () => {
      mounted.current = false;
      operation.current?.abort();
      operation.current = null;
      lifetimeRef.current = null;
      phaseRef.current = "idle";
      window.clearInterval(timer);
      window.removeEventListener("blur", background);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("pageshow", restore);
    };
  }, [clear]);

  function current(c: AbortController) {
    return mounted.current && operation.current === c && !c.signal.aborted;
  }
  function check(c: AbortController, lifetime?: PassLifetime) {
    if (!current(c) || !visible() || (lifetime && remainingMs(lifetime) <= 0))
      throw new Error("Admission request expired or interrupted");
  }
  async function prepare() {
    if (phaseRef.current !== "idle" || !visible()) return;
    let staff;
    try {
      staff = parseChallenge(input, ticket.eventId);
    } catch {
      setNotice("Enter a valid staff challenge for this event (code or JSON).");
      return;
    }
    const c = new AbortController();
    operation.current = c;
    transition("preparing");
    setNotice("");
    try {
      const session = await matchingSession(address, chainId);
      check(c);
      await assertConnected(await getProvider(), address);
      check(c);
      const raw = await preparePass(session, ticket, staff, c.signal);
      check(c);
      const prepared = validatePrepared(raw.data, ticket, staff, address);
      const lifetime = makeLifetime(
        prepared,
        Date.now(),
        performance.now(),
        raw,
      );
      const fresh = await matchingSession(address, chainId);
      check(c, lifetime);
      if (fresh.userId !== session.userId) throw new Error("Session changed");
      lifetimeRef.current = lifetime;
      setSeconds(Math.ceil(remainingMs(lifetime) / 1000));
      setInput("");
      setReview({ prepared, session, lifetime });
      transition("review");
    } catch (e) {
      if (current(c))
        clear(
          e instanceof AdmissionRequestError
            ? e.message
            : "Could not prepare admission. Check your signed-in wallet, entry window and ticket ownership; request a fresh staff challenge.",
        );
    }
  }

  async function sign() {
    if (phaseRef.current !== "review" || !review || !visible()) return;
    const { prepared, session, lifetime } = review;
    const c = new AbortController();
    operation.current = c;
    transition("preparing");
    try {
      check(c, lifetime);
      const before = await matchingSession(address, chainId);
      check(c, lifetime);
      if (before.userId !== session.userId) throw new Error("Session changed");
      const provider = await getProvider();
      await assertConnected(provider, address);
      check(c, lifetime);
      transition("signing");
      const signature = await signAdmission(provider, address, prepared);
      if (!current(c)) return;
      transition("returning");
      await waitForReturn(c.signal, lifetime);
      check(c, lifetime);
      transition("authorizing");
      const fresh = await matchingSession(address, chainId);
      check(c, lifetime);
      if (fresh.userId !== session.userId) throw new Error("Session changed");
      await assertConnected(provider, address);
      check(c, lifetime);
      const raw = await authorizePass(
        fresh,
        prepared.challenge,
        signature,
        c.signal,
      );
      check(c, lifetime);
      const authorized = validateAuthorized(raw, prepared, signature);
      const after = await matchingSession(address, chainId);
      await assertConnected(provider, address);
      check(c, lifetime);
      if (after.userId !== session.userId) throw new Error("Session changed");
      setReview(null);
      setPacket(authorized);
      setSeconds(Math.ceil(remainingMs(lifetime) / 1000));
      transition("ready");
    } catch (e) {
      if (current(c))
        clear(
          e instanceof AdmissionRequestError
            ? e.message
            : "Admission pass not created. The signature may have been declined, expired or the session changed. Request a fresh staff challenge.",
        );
    }
  }

  const pending = phase !== "idle" && phase !== "review" && phase !== "ready";
  return (
    <section className="pta-panel" aria-label="Admission pass">
      <header className="pta-heading">
        <h2>{ticket.redeemed ? "VIP benefit pass" : "Admission pass"}</h2>
        <button
          type="button"
          className="ptt-secondary"
          onClick={() => {
            clear();
            onClose();
          }}
        >
          Close
        </button>
      </header>
      <p className="pta-note">
        {ticket.variant === "ERC721" ? "ERC-721" : "ERC-1155"} · Token #
        {ticket.tokenId}
      </p>
      {notice && (
        <p role="status" className="pta-notice">
          {notice}
        </p>
      )}
      {phase === "idle" && (
        <form
          className="pta-form"
          onSubmit={(e) => {
            e.preventDefault();
            void prepare();
          }}
        >
          <label htmlFor="pta-challenge">Staff challenge</label>
          <p className="pta-note">
            Ask the assigned venue staff for a fresh entry or VIP benefit challenge. For a benefit, scan the QR or paste the full challenge JSON.
          </p>
          <textarea
            id="pta-challenge"
            rows={3}
            value={input}
            maxLength={1024}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Paste staff challenge"
            required
          />
          <QrCamera
            label="Scan staff challenge"
            onScan={(raw) => {
              try {
                const scanned = parseChallenge(raw, ticket.eventId);
                if (!scanned.envelope)
                  throw new Error("Missing challenge envelope");
                setInput(raw);
                setNotice(
                  "Staff challenge scanned. Prepare the admission pass.",
                );
                return true;
              } catch {
                setNotice(
                  "This QR is not a staff challenge for your selected event.",
                );
                return false;
              }
            }}
          />
          <button type="submit" disabled={!input.trim()}>
            Prepare admission pass
          </button>
        </form>
      )}
      {phase === "review" && review && (
        <div className="pta-form">
          <p>Authorize {operationLabel(Number(review.prepared.typedData.message.benefitBit))} once for this ticket and the assigned scanner.</p>
          {review.prepared.typedData.message.benefitBit === 0n && <p className="pta-note">
            If you requested accessibility assistance, only the assigned scanner can see your current requests after verifying your signed entry pass. Your requests are not included in the QR or blockchain transaction.
          </p>}
          <dl className="pta-review">
            <dt>Scanner wallet</dt>
            <dd>{review.prepared.typedData.message.scanner}</dd>
            <dt>Ticket</dt>
            <dd>{review.prepared.typedData.message.ticket}</dd>
          </dl>
          <p className="pta-note">
            Confirm the ProleTicket Admission typed-data signature in your
            wallet. No payment or blockchain transaction is sent by you.
          </p>
          <button type="button" onClick={() => void sign()}>
            Sign pass
          </button>
          <button
            type="button"
            className="ptt-secondary"
            onClick={() => clear()}
          >
            Start over
          </button>
        </div>
      )}
      {pending && (
        <div className="pta-form" role="status">
          <p>
            {phase === "signing" || phase === "returning"
              ? "Complete the wallet signature, then return to this page."
              : phase === "authorizing"
                ? "Checking signature and ticket status…"
                : "Checking ticket and challenge…"}
          </p>
          <button
            type="button"
            className="ptt-secondary"
            onClick={() =>
              clear("Request cancelled. Obtain a fresh challenge.")
            }
          >
            Cancel
          </button>
        </div>
      )}
      {phase === "ready" && packet && seconds > 0 && (
        <div className="pta-present">
          <p className="pta-status" role="status">
            Ready for staff verification
          </p>
          <AdmissionQr packet={packet} />
          <p>
            Show this QR code to the staff member who issued your challenge.
          </p>
          <p className="pta-note">
            Keep this screen open. This is not proof of admission until staff
            confirm redemption.
          </p>
          <button
            type="button"
            className="ptt-secondary"
            onClick={() =>
              clear("Pass cleared. Request a new staff challenge.")
            }
          >
            Clear pass
          </button>
        </div>
      )}
      {seconds > 0 && (
        <p className="pta-countdown">
          Challenge expires in <strong>{seconds}s</strong>
        </p>
      )}
    </section>
  );
}
