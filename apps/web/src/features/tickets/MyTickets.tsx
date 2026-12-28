import { CHAIN_ID } from "../../config/network";
import Disclosure from "../../components/ui/Disclosure";
import AdmissionPassPanel from "../admissionPass/AdmissionPassPanel";
import { admissionTicket, type AdmissionTicket } from "../admissionPass/admissionPassPolicy";
import ResaleFinancialHistory from "../resaleFinance/ResaleFinancialHistory";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAccount } from "wagmi";
import TicketCard from "./TicketCard";
import SellerListingPanel from "../resale/SellerListingPanel";
import SellerHistory from "../resale/SellerHistory";
import type { Listing, TicketReference } from "../resale/resaleApi";
import { matchingSession, fetchTickets, saveAssistance, type Ticket, type TicketPage } from "./ticketsApi";
import "./tickets.css";
import "../admissionPass/admissionPass.css";
import "../qrCamera/qrCamera.css";
function Tickets({
  address,
  chainId,
  getProvider,
}: {
  address: string;
  chainId: number | undefined;
  getProvider: () => Promise<unknown>;
}) {
  const [page, setPage] = useState<TicketPage | null>(null),
    [cursor, setCursor] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [selection, setSelection] = useState<TicketReference | null>(null);
  const [admissionSelection, setAdmissionSelection] = useState<AdmissionTicket | null>(null);
  const [cancellation, setCancellation] = useState<Listing | null>(null);
  const closeListing = useCallback(() => setSelection(null), []);
  const active = useRef(false),
    locked = useRef(false),
    epoch = useRef(0);
  useEffect(() => {
    active.current = true;
    const invalidate = () => {
      epoch.current++;
    };
    const clear = () => {
      invalidate();
      setPage(null);
      setNotice("");
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") clear();
    };
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active.current = false;
      invalidate();
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  async function run(after: string | null, edit?: { ticket: Ticket; values: number[] }) {
    if (locked.current) return;
    locked.current = true;
    const generation = epoch.current;
    setBusy(true);
    setError("");
    setNotice("");
    setPage(null);
    try {
      const u = await matchingSession(address, chainId);
      if (!active.current || generation !== epoch.current) return;
      if (edit) await saveAssistance(u, edit.ticket, edit.values);
      const result = await fetchTickets(u, after);
      const fresh = await matchingSession(address, chainId);
      if (fresh.userId !== u.userId) throw new Error("Session changed; reload tickets");
      if (active.current && generation === epoch.current) {
        setPage(result);
        setCursor(after);
        if (edit) setNotice("Assistance updated.");
      }
    } catch (e) {
      if (active.current && generation === epoch.current)
        setError(e instanceof Error ? e.message : "Ticket request failed");
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }
  return (
    <main className="ptt">
      <header className="ptt-hero">
        <p className="ptt-eyebrow">PROLETICKET · TEST PROTOTYPE</p>
        <h1>My Tickets</h1>
        <p>Your verified tickets, seating, VIP benefits and private assistance.</p>
      </header>
      {!address || chainId !== CHAIN_ID ? (
        <p role="alert">
          Connect the local test wallet and <Link to="/workspace">sign in</Link> before loading your tickets.
        </p>
      ) : (
        <section className="ptt-toolbar">
          <button disabled={busy || admissionSelection !== null} onClick={() => void run(null)}>
            Load / refresh my tickets
          </button>
          <Link to="/checkout">My orders</Link>
          <p className="ptt-note">
            Active listings have a Manage cancellation button on the ticket. Private ticket details clear when
            you switch away. Reload to verify ownership again. An in-progress resale authorization stays in
            memory until you submit or close it.
          </p>
        </section>
      )}
      {error && (
        <p className="ptt-error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {busy && <p role="status">Verifying ticket ownership…</p>}
      {selection && (
        <SellerListingPanel
          key={selection.orderId}
          ticket={selection}
          address={address}
          chainId={chainId}
          getProvider={getProvider}
          onClose={closeListing}
        />
      )}
      {admissionSelection && (
        <AdmissionPassPanel
          key={`${admissionSelection.orderId}:${admissionSelection.ownerGeneration}`}
          ticket={admissionSelection}
          address={address}
          chainId={chainId}
          getProvider={getProvider}
          onClose={() => {
            setAdmissionSelection(null);
            setPage(null);
          }}
        />
      )}
      {page && !admissionSelection && (
        <>
          <p className="ptt-note">
            Verified chain block {page.verifiedBlock}. Primary and resale tickets you currently own; refresh
            for current status.
          </p>
          {page.tickets.length === 0 ? (
            <p>No verified tickets currently owned on this page.</p>
          ) : (
            <div className="ptt-grid">
              {page.tickets.map((t) => (
                <TicketCard
                  key={`${t.orderId}:${t.ownerGeneration}`}
                  ticket={t}
                  busy={busy || selection !== null || cancellation !== null}
                  onManage={setCancellation}
                  onAdmission={() => setAdmissionSelection(admissionTicket(t))}
                  onSell={() =>
                    setSelection({
                      orderId: t.orderId,
                      tokenId: t.tokenId,
                      variant: t.variant,
                      contractAddress: t.contractAddress,
                    })
                  }
                  onSave={(ticket, values) => void run(cursor, { ticket, values })}
                />
              ))}
            </div>
          )}
          <div className="ptt-actions">
            {cursor && (
              <button disabled={busy || admissionSelection !== null} onClick={() => void run(null)}>
                First page
              </button>
            )}
            {page.nextCursor && (
              <button disabled={busy} onClick={() => void run(page.nextCursor)}>
                Next page
              </button>
            )}
          </div>
        </>
      )}
      {address && chainId === CHAIN_ID && !admissionSelection && (
        <SellerHistory
          address={address}
          chainId={chainId}
          getProvider={getProvider}
          disabled={busy || selection !== null}
          selection={cancellation}
          onManage={setCancellation}
          onClose={() => {
            setCancellation(null);
            if (page) void run(cursor);
          }}
        />
      )}
      {address && chainId === CHAIN_ID && !admissionSelection && (
        <Disclosure
          title="Resale financial history"
          description="Review recorded simulated fees and proceeds."
        >
          <ResaleFinancialHistory address={address} chainId={chainId} />
        </Disclosure>
      )}
    </main>
  );
}
export default function MyTickets() {
  const { address, chainId, connector } = useAccount();
  const getProvider = useCallback(async () => {
    if (!connector) throw new Error("Connect your wallet first");
    return connector.getProvider();
  }, [connector]);
  return (
    <Tickets
      key={`${address ?? ""}:${chainId ?? ""}:${connector?.uid ?? ""}`}
      address={address ?? ""}
      chainId={chainId}
      getProvider={getProvider}
    />
  );
}
