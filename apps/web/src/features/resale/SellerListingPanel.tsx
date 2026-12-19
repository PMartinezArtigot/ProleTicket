import { useEffect, useRef, useState } from "react";
import { money, type Session } from "../checkout/checkoutApi";
import { matchingSession } from "../tickets/ticketsApi";
import {
  checkEligibility,
  prepareListing,
  submitListing,
  type Eligibility,
  type Listing,
  type ListingTerms,
  type SignedListing,
  type TicketReference,
} from "./resaleApi";
import {
  assertWallet,
  checkTicketReference,
  eurosToMinor,
  expiryOptions,
  formatSeconds,
  minorToInput,
  requireProvider,
  signListing,
} from "./resaleWallet";
import ListingStatus from "./ListingStatus";
import "./resale.css";

type Phase = "loading" | "editing" | "signing" | "signed" | "submitting" | "saved";
interface Props {
  ticket: TicketReference;
  address: string;
  chainId: number | undefined;
  getProvider: () => Promise<unknown>;
  onClose: () => void;
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : "Listing request failed");

export default function SellerListingPanel({ ticket, address, chainId, getProvider, onClose }: Props) {
  const [eligibility, setEligibility] = useState<Eligibility | null>(null);
  const [price, setPrice] = useState(""),
    [expiry, setExpiry] = useState("");
  const [phase, setPhase] = useState<Phase>("loading");
  const [signed, setSigned] = useState<SignedListing | null>(null),
    [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState(""),
    [visible, setVisible] = useState(true);
  const alive = useRef(false),
    phaseRef = useRef<Phase>("loading"),
    generation = useRef(0),
    session = useRef<Session | null>(null);
  const lock = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  function stage(next: Phase) {
    phaseRef.current = next;
    setPhase(next);
  }
  useEffect(() => {
    alive.current = true;
    const invalidate = () => ++generation.current;
    const run = invalidate();
    heading.current?.focus();
    const away = () => {
      // My Tickets clears private data on blur. Retain only the minimal in-flight resale intent
      // while MetaMask is open or a signed request is waiting for explicit submission.
      setVisible(false);
      if (!["signing", "signed", "submitting"].includes(phaseRef.current)) onClose();
    };
    const back = () => {
      if (document.visibilityState !== "hidden") setVisible(true);
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") away();
      else back();
    };
    window.addEventListener("blur", away);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", visibility);
    void (async () => {
      try {
        const u = await matchingSession(address, chainId);
        const info = await checkEligibility(u, ticket.orderId);
        checkTicketReference(ticket, info);
        const fresh = await matchingSession(address, chainId);
        if (fresh.userId !== u.userId) throw new Error("Session changed; reload tickets");
        if (alive.current && run === generation.current) {
          session.current = u;
          setEligibility(info);
          setPrice(minorToInput(info.maxResalePriceMinor));
          setExpiry(expiryOptions(info)[0]?.value ?? "");
          phaseRef.current = "editing";
          setPhase("editing");
        }
      } catch (e) {
        if (alive.current && run === generation.current) {
          setError(errorText(e));
          phaseRef.current = "editing";
          setPhase("editing");
        }
      }
    })();
    return () => {
      alive.current = false;
      invalidate();
      window.removeEventListener("blur", away);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [address, chainId, ticket, onClose]);

  async function currentSession() {
    const u = await matchingSession(address, chainId);
    if (!session.current || u.userId !== session.current.userId)
      throw new Error("Session changed; reopen the listing");
    return u;
  }
  async function sign() {
    if (lock.current || !eligibility?.eligible || phaseRef.current !== "editing") return;
    lock.current = true;
    const run = generation.current;
    setError("");
    try {
      const terms: ListingTerms = {
        primaryOrderId: ticket.orderId,
        priceMinor: eurosToMinor(price, eligibility.maxResalePriceMinor),
        expiresAt: expiry,
      };
      if (!expiryOptions(eligibility).some((o) => o.value === expiry))
        throw new Error("Choose a listing expiration");
      stage("signing");
      const u = await currentSession();
      const provider = requireProvider(await getProvider());
      await assertWallet(provider, address);
      const prepared = await prepareListing(u, terms);
      if (!alive.current || run !== generation.current) return;
      // Do not open a wallet prompt if the user left before preparation finished.
      if (document.visibilityState === "hidden" || !document.hasFocus())
        throw new Error("Return to this page and try again");
      const signature = await signListing(provider, address, eligibility, terms, prepared);
      await currentSession();
      await assertWallet(requireProvider(await getProvider()), address);
      if (alive.current && run === generation.current) {
        setSigned({
          ...terms,
          marketplaceId: prepared.marketplaceId,
          deploymentKey: prepared.deploymentKey,
          nonce: prepared.nonce,
          deadline: prepared.deadline,
          signature,
          requestKey: crypto.randomUUID(),
        });
        stage("signed");
      }
    } catch (e) {
      if (alive.current && run === generation.current) {
        setError(errorText(e));
        stage("editing");
      }
    } finally {
      lock.current = false;
    }
  }
  async function submit() {
    if (lock.current || !signed || phaseRef.current !== "signed") return;
    lock.current = true;
    const run = generation.current;
    setError("");
    stage("submitting");
    try {
      const u = await currentSession();
      await assertWallet(requireProvider(await getProvider()), address);
      if (!alive.current || run !== generation.current) return;
      const result = await submitListing(u, signed);
      await currentSession();
      await assertWallet(requireProvider(await getProvider()), address);
      if (alive.current && run === generation.current) {
        setListing(result);
        setSigned(null);
        stage("saved");
      }
    } catch (e) {
      if (alive.current && run === generation.current) {
        setError(errorText(e));
        stage("signed");
      }
    } finally {
      lock.current = false;
    }
  }

  if (!visible) return null;
  const options = eligibility ? expiryOptions(eligibility) : [];
  return (
    <section className="pts-panel" aria-label="Sell ticket">
      <header className="pts-heading">
        <div>
          <h2 ref={heading} tabIndex={-1}>
            Sell ticket
          </h2>
          <p>
            {ticket.variant === "ERC721" ? "ERC-721" : "ERC-1155"} · Token #{ticket.tokenId}
          </p>
        </div>
        <button type="button" className="ptt-secondary" onClick={onClose}>
          Close
        </button>
      </header>
      {error && (
        <p className="pts-error" role="alert">
          {error}
        </p>
      )}
      {phase === "loading" && <p role="status">Checking current ownership and resale eligibility…</p>}
      {listing && (
        <>
          <p role="status">Listing request recorded.</p>
          <ListingStatus listing={listing} />
        </>
      )}
      {eligibility && !eligibility.eligible && (
        <p role="status">
          {eligibility.reason ?? "This ticket is not eligible for resale."} Close and reload My Tickets before
          checking again.
        </p>
      )}
      {eligibility?.eligible && ["editing", "signing"].includes(phase) && (
        <form
          className="pts-form"
          onSubmit={(e) => {
            e.preventDefault();
            void sign();
          }}
        >
          <dl className="pts-facts">
            <dt>Maximum resale price</dt>
            <dd>{money(eligibility.maxResalePriceMinor)}</dd>
            <dt>Resale window ends</dt>
            <dd>{formatSeconds(eligibility.resaleEndsAt)}</dd>
          </dl>
          <label>
            Asking price (EUR)
            <input
              type="text"
              inputMode="decimal"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              required
              maxLength={9}
              disabled={phase === "signing"}
            />
          </label>
          <label>
            Listing expires
            <select
              required
              value={expiry}
              disabled={phase === "signing"}
              onChange={(e) => setExpiry(e.target.value)}
            >
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <p className="pts-note">
            The wallet signs listing terms. No ETH or mock payment is charged here. Your signature is valid
            for up to two minutes.
          </p>
          <button type="submit" disabled={phase === "signing" || !expiry}>
            {phase === "signing" ? "Waiting for wallet authorization…" : "Review and sign listing"}
          </button>
        </form>
      )}
      {signed && ["signed", "submitting"].includes(phase) && (
        <div className="pts-form">
          <p role="status">
            Listing signature verified in your wallet. Submit the exact signed terms to save the request.
          </p>
          <dl className="pts-facts">
            <dt>Asking price</dt>
            <dd>{money(signed.priceMinor)}</dd>
            <dt>Listing expires</dt>
            <dd>{formatSeconds(signed.expiresAt)}</dd>
            <dt>Authorization expires</dt>
            <dd>{formatSeconds(signed.deadline)}</dd>
          </dl>
          <button disabled={phase === "submitting"} onClick={() => void submit()}>
            {phase === "submitting" ? "Saving listing…" : "Submit signed listing"}
          </button>
          <p className="pts-note">
            If the result is uncertain, retry this same request. Refresh My resale listings before preparing
            another one. Closing discards the in-memory signature.
          </p>
        </div>
      )}
    </section>
  );
}
