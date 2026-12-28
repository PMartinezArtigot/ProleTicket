import { CHAIN_ID } from "../../config/network";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAccount } from "wagmi";
import {
  api,
  identity,
  checkoutRoot,
  ordersRoot,
  money,
  type Session,
  type Order,
  type Quote,
  type Authorization,
} from "./checkoutApi";
import CheckoutReview from "./CheckoutReview";
import OrderSummary from "./OrderSummary";
import "./checkout.css";
function Checkout({ address, chainId }: { address: string; chainId: number | undefined }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const eventId = params.get("eventId"),
    categoryId = params.get("categoryId"),
    seatId = params.get("seatId"),
    orderId = params.get("orderId");
  const [order, setOrder] = useState<Order | null>(null),
    [quote, setQuote] = useState<Quote | null>(null),
    [needs, setNeeds] = useState<number[]>([]),
    [scenario, setScenario] = useState<"APPROVE" | "DECLINE">("APPROVE"),
    [accepted, setAccepted] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [recent, setRecent] = useState<Order[]>([]),
    [now, setNow] = useState(() => Date.now());
  const locked = useRef(false),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
    };
  }, []);
  async function session() {
    const { user } = await api<{ user: Session }>("/api/auth/me");
    if (
      !address ||
      chainId !== CHAIN_ID ||
      user.chainId !== CHAIN_ID ||
      user.address.toLowerCase() !== address.toLowerCase() ||
      !user.roles.includes("CUSTOMER")
    )
      throw new Error("Sign in as the connected customer on the selected network in My workspace");
    return user;
  }
  async function run(fn: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  const current =
    order &&
    (orderId === order.id ||
      (!orderId && order.eventId === eventId && order.categoryId === categoryId && order.seatId === seatId))
      ? order
      : null;
  async function load(id: string) {
    await session();
    const result = await api<Order>(`${checkoutRoot}/${id}`);
    if (alive.current) {
      setOrder(result);
      setQuote(null);
      setAccepted(false);
      setNeeds([]);
    }
  }
  function reserve() {
    void run(async () => {
      if (!eventId || !categoryId) throw new Error("Select an event and category first");
      const u = await session();
      const key = `pt:reserve:${u.userId}:${u.address.toLowerCase()}:${eventId}:${categoryId}:${seatId ?? "GA"}`;
      let requestKey = sessionStorage.getItem(key);
      if (!requestKey) {
        requestKey = crypto.randomUUID();
        sessionStorage.setItem(key, requestKey);
      }
      const result = await api<Order>(ordersRoot, {
        ...identity(u),
        eventId,
        categoryId,
        ...(seatId ? { seatId } : {}),
        requestKey,
      });
      if (!alive.current) return;
      if (result.status === "CANCELLED" || result.status === "EXPIRED") {
        sessionStorage.removeItem(key);
        setNotice("Previous hold is closed. Select Reserve again to create a new hold.");
        return;
      }
      setOrder(result);
      setParams(
        { eventId, categoryId, ...(seatId ? { seatId } : {}), orderId: result.id },
        { replace: true },
      );
      await load(result.id);
    });
  }
  function authorize() {
    void run(async () => {
      if (!current || !quote || !accepted) throw new Error("Review and accept a valid quote first");
      const u = await session();
      const result = await api<Authorization | { id: string; status: "DECLINED"; ticketIssued: false }>(
        `${checkoutRoot}/${current.id}/authorize`,
        { ...identity(u), quoteId: quote.id, scenario, assistance: needs },
      );
      if (!alive.current) return;
      if (result.status === "DECLINED") {
        setNotice(
          "Mock payment declined. No payment or assistance was recorded; your hold remains active until expiry.",
        );
        setAccepted(false);
        return;
      }
      setOrder({ ...current, status: result.status, payment: result });
      setQuote(null);
      setNeeds([]);
      setAccepted(false);
      setNotice("Mock authorization recorded. Ticket issuance is pending.");
    });
  }
  const remaining = current ? Math.max(0, Math.ceil((Date.parse(current.expiresAt) - now) / 1000)) : 0;
  const quoteRemaining = quote ? Math.max(0, Math.ceil((Date.parse(quote.expiresAt) - now) / 1000)) : 0;
  return (
    <main className="pt-check">
      <header className="pt-check-hero">
        <h1>Primary checkout</h1>
        <p>
          Simulated payments only. Test-network tickets are issued by the backend relayer. No real card
          details or funds.
        </p>
      </header>
      {(!address || chainId !== CHAIN_ID) && (
        <p role="alert">Connect your test wallet on the selected network and sign in through My workspace.</p>
      )}
      {error && (
        <p role="alert" className="pt-check-error">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!current && (
        <section className="pt-check-card">
          <h2>
            {orderId
              ? "Recover checkout"
              : eventId && categoryId
                ? "Reserve selected ticket"
                : "My recent orders"}
          </h2>
          {orderId ? (
            <button disabled={busy} onClick={() => void run(() => load(orderId))}>
              Retrieve order status
            </button>
          ) : eventId && categoryId ? (
            <>
              <p>
                One ticket · {seatId ? "Assigned seat" : "General admission"}. The server verifies inventory
                before creating a hold.
              </p>
              <button disabled={busy || !address || chainId !== CHAIN_ID} onClick={reserve}>
                Reserve ticket for up to 5 minutes
              </button>
            </>
          ) : (
            <>
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await session();
                    const r = await api<{ orders: Order[] }>(`${ordersRoot}/mine`);
                    if (alive.current) setRecent(r.orders);
                  })
                }
              >
                Load recent orders
              </button>
              <ul>
                {recent.map((o) => (
                  <li key={o.id}>
                    <Link to={`/checkout?orderId=${o.id}`}>
                      {o.status} · {money(o.faceValueMinor)} · {o.id.slice(0, 8)}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}
      {current && (
        <>
          <section className="pt-check-card">
            <h2>Order {current.id.slice(0, 8)}</h2>
            <p>
              Status:{" "}
              <strong>
                {current.status === "RESERVED" && remaining === 0
                  ? "EXPIRED (refresh to confirm)"
                  : current.status}
              </strong>
            </p>
            <h3>{current.eventTitle ?? "Selected event"}</h3>
            <p>
              {current.venue} · {current.categoryName} · {current.seatLabel ?? "General admission"}
            </p>
            <p>Ticket face value: {money(current.faceValueMinor)}</p>
            <Link to={`/catalogue/${current.eventId}`}>View event details</Link>
            <p>
              {current.status === "RESERVED"
                ? `Reservation time remaining: ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`
                : current.status === "PAYMENT_AUTHORIZED"
                  ? "Inventory remains protected until issuance or reconciliation."
                  : ""}
            </p>
            <button disabled={busy} onClick={() => void run(() => load(current.id))}>
              Refresh order / recover uncertain response
            </button>
          </section>
          {current.payment && (
            <>
              <OrderSummary quote={current.payment.quote} />
              <section className="pt-check-card">
                <h2>
                  {current.status === "ISSUED"
                    ? "Ticket issuance recorded"
                    : current.status === "ISSUANCE_FAILED"
                      ? "Mock authorization reversed"
                      : "Mock payment authorized"}
                </h2>
                <p>
                  {current.status === "ISSUED"
                    ? "The relayer verified the issuance receipt and initial ownership."
                    : current.status === "ISSUANCE_FAILED"
                      ? "The mint reverted. The simulated authorization was reversed."
                      : "Ticket issuance pending. Refresh order to check progress."}{" "}
                  No real money was charged.
                </p>
                <p>
                  {current.status === "ISSUANCE_FAILED"
                    ? "Pending assistance removed."
                    : current.payment.assistanceRequested
                      ? current.status === "ISSUED"
                        ? "Private support request activated."
                        : "Private support selections saved pending issuance."
                      : "No personal assistance requested."}
                </p>
              </section>
            </>
          )}
          {["ISSUED", "ISSUANCE_FAILED"].includes(current.status) && (
            <button
              className="pt-check-secondary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const u = await session();
                  sessionStorage.removeItem(
                    `pt:reserve:${u.userId}:${u.address.toLowerCase()}:${current.eventId}:${current.categoryId}:${current.seatId ?? "GA"}`,
                  );
                  if (alive.current) navigate(`/catalogue/${current.eventId}`);
                })
              }
            >
              Choose another ticket
            </button>
          )}
          {current.issuance && (
            <section className="pt-check-card">
              <h2>Blockchain issuance</h2>
              <p>Status: {current.issuance.status}</p>
              {current.issuance.tokenId && (
                <p>
                  {current.issuance.variant} · Token #{current.issuance.tokenId}
                </p>
              )}
              <p style={{ overflowWrap: "anywhere" }}>
                Transaction hash: <code>{current.issuance.transactionHash}</code>
              </p>
              {current.issuance.gasUsed && (
                <p>
                  Gas used: {current.issuance.gasUsed} · Actual gas expenditure:{" "}
                  {current.issuance.actualGasWei} wei
                </p>
              )}
              <p>
                {current.issuance.status === "SIGNED"
                  ? "Signed transaction prepared; receipt not yet verified."
                  : "Recorded blockchain evidence. Current ownership and deployment validity will be checked in My Tickets."}
              </p>
            </section>
          )}
          {current.status === "RESERVED" && remaining > 0 && (
            <>
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const u = await session();
                    const q = await api<Quote>(`${checkoutRoot}/${current.id}/quote`, identity(u));
                    if (alive.current) {
                      setQuote(q);
                      setAccepted(false);
                    }
                  })
                }
              >
                {quote ? "Refresh fee quote" : "Calculate management fee"}
              </button>
              {quote && (
                <>
                  <CheckoutReview
                    quote={quote}
                    quoteRemaining={quoteRemaining}
                    busy={busy}
                    needs={needs}
                    setNeeds={setNeeds}
                    scenario={scenario}
                    setScenario={setScenario}
                    accepted={accepted}
                    setAccepted={setAccepted}
                    authorize={authorize}
                  />
                </>
              )}
              <button
                className="pt-check-secondary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const u = await session();
                    await api(`${ordersRoot}/${current.id}/cancel`, identity(u));
                    await load(current.id);
                  })
                }
              >
                Cancel reservation
              </button>
            </>
          )}
        </>
      )}
      {busy && <p role="status">Verifying request…</p>}
    </main>
  );
}
export default function CheckoutPage() {
  const { address, chainId } = useAccount();
  const [params] = useSearchParams();
  return (
    <Checkout
      key={`${address ?? ""}:${chainId ?? ""}:${params.has("eventId") ? [params.get("eventId"), params.get("categoryId"), params.get("seatId")].join(":") : (params.get("orderId") ?? "recent")}`}
      address={address ?? ""}
      chainId={chainId}
    />
  );
}
