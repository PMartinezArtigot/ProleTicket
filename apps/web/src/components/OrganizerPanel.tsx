import { CHAIN_ID, frontendNetwork } from "../config/network";
import { assertSelectedWallet, estimateSelectedWalletGas, selectedWalletFees } from "../config/walletSafety";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAccount, useSendTransaction } from "wagmi";
import type { Address, Hex } from "viem";

type Action = "CREATE" | "PUBLISH";
type Variant = "ERC721" | "ERC1155";
interface Props {
  userId: string;
  address: string;
  chainId: number;
}
interface Attempt {
  action: Action;
  tx_hash: Hex;
  status: string;
  detail: string | null;
}
interface EventRow {
  id: string;
  title: string;
  venue: string;
  description: string;
  variant: Variant;
  contract_address: Address;
  event_id: string | null;
  chainStatus: string;
  creation_tx_hash: Hex | null;
  publication_tx_hash: Hex | null;
  config: {
    maxSupply: string;
    faceValueMinor: string;
    maxResalePriceMinor: string;
    saleStartsAt: string;
    saleEndsAt: string;
    resaleEndsAt: string;
    admissionStartsAt: string;
    admissionEndsAt: string;
  };
  attempts: Attempt[];
}
interface List {
  userId: string;
  address: string;
  chainId: number;
  events: EventRow[];
  hasMore: boolean;
}
interface Prepared {
  eventId: string;
  action: Action;
  chainId: number;
  account: Address;
  to: Address;
  data: Hex;
  value: string;
}
interface Confirmed {
  status: string;
  txHash: Hex;
  detail?: string;
  eventId?: string;
}
const hexHash = /^0x[0-9a-fA-F]{64}$/;
const message = (error: unknown) => (error instanceof Error ? error.message : "Unexpected error");
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: "same-origin", cache: "no-store" });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data as T;
}
function post<T>(path: string, body: object) {
  return api<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
function localDate(ms: number) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function epoch(value: string) {
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms) || ms <= 0) throw new Error("Invalid date/time");
  return Math.floor(ms / 1000).toString();
}
function minor(value: string) {
  const m = /^(0|[1-9][0-9]{0,5})(?:\.([0-9]{1,2}))?$/.exec(value.trim());
  if (!m) throw new Error("Use euro amounts with up to two decimal places (e.g. 50.00)");
  return (BigInt(m[1]) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"))).toString();
}
function euros(value: string) {
  const n = BigInt(value);
  return `€${n / 100n}.${(n % 100n).toString().padStart(2, "0")}`;
}
function guardKey(props: Props, id: string, action: Action) {
  return `pt:event:${CHAIN_ID}:${props.userId}:${props.address.toLowerCase()}:${id}:${action}`;
}
function readGuard(key: string) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "STORAGE_UNAVAILABLE";
  }
}
function setGuard(key: string, value: string) {
  if (value) localStorage.setItem(key, value);
  else localStorage.removeItem(key);
}

export default function OrganizerPanel(props: Props) {
  const { userId, address, chainId } = props;
  const account = useAccount();
  const { sendTransactionAsync } = useSendTransaction();
  const identity = { expectedUserId: userId, expectedWallet: address };
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<{
    offset: number;
    revision: number;
    data: List | null;
    error: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [recovery, setRecovery] = useState<{ id: string; action: Action; hash: string } | null>(null);
  const [defaults] = useState(() => {
    const now = Date.now();
    return [1, 24, 48, 48, 52].map((h) => localDate(now + h * 3600000));
  });
  const mounted = useRef(false);
  const working = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (chainId !== CHAIN_ID) return;
    const controller = new AbortController();
    void api<List>(`/api/events/mine?offset=${offset}`, { signal: controller.signal })
      .then((data) => {
        if (
          data.userId !== userId ||
          data.address.toLowerCase() !== address.toLowerCase() ||
          data.chainId !== chainId
        )
          throw new Error("Authenticated wallet changed; sign in again");
        if (!controller.signal.aborted) setLoaded({ offset, revision, data, error: "" });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setLoaded({ offset, revision, data: null, error: message(err) });
      });
    return () => controller.abort();
  }, [userId, address, chainId, offset, revision]);
  const current = loaded?.offset === offset && loaded.revision === revision ? loaded : null;
  const refresh = () => setRevision((v) => v + 1);
  async function run(fn: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (err) {
      if (mounted.current) setError(message(err));
    } finally {
      working.current = false;
      if (mounted.current) {
        setBusy(false);
        refresh();
      }
    }
  }
  async function createIntent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const f = new FormData(form);
    const field = (key: string) => String(f.get(key) ?? "");
    await run(async () => {
      const config = {
        maxSupply: field("supply"),
        faceValueMinor: minor(field("price")),
        maxResalePriceMinor: minor(field("cap")),
        saleStartsAt: epoch(field("saleStartsAt")),
        saleEndsAt: epoch(field("saleEndsAt")),
        resaleEndsAt: epoch(field("resaleEndsAt")),
        admissionStartsAt: epoch(field("admissionStartsAt")),
        admissionEndsAt: epoch(field("admissionEndsAt")),
      };
      const result = await post<{ event: { id: string } }>("/api/events", {
        ...identity,
        variant: field("variant"),
        title: field("title"),
        venue: field("venue"),
        description: field("description"),
        config,
      });
      if (mounted.current) {
        setOffset(0);
        setNotice(
          `Creation intent saved (${result.event.id}). Select Send CREATE below to sign the transaction.`,
        );
        form.reset();
      }
    });
  }
  async function verify(id: string, action: Action, hash: string) {
    if (!hexHash.test(hash)) throw new Error("Enter a valid transaction hash");
    const result = await post<Confirmed>(`/api/events/${id}/confirm`, { ...identity, action, txHash: hash });
    if (result.status === "CONFIRMED" || result.status === "REVERTED" || result.status === "REJECTED") {
      const key = guardKey(props, id, action);
      if (
        readGuard(key).toLowerCase() === hash.toLowerCase() ||
        (readGuard(key) === "UNKNOWN" && result.status !== "REJECTED")
      )
        setGuard(key, "");
    }
    if (mounted.current)
      setNotice(
        `${action}: ${result.status}${result.detail ? ` — ${result.detail}` : ""}${result.eventId ? ` — on-chain event ${result.eventId}` : ""}`,
      );
  }
  async function send(row: EventRow, action: Action) {
    await run(async () => {
      const key = guardKey(props, row.id, action);
      if (readGuard(key))
        throw new Error("Previous submission requires investigation; use transaction verification");
      const tx = await post<Prepared>(`/api/events/${row.id}/prepare`, { ...identity, action });
      if (
        tx.chainId !== CHAIN_ID ||
        tx.account.toLowerCase() !== address.toLowerCase() ||
        tx.to.toLowerCase() !== row.contract_address.toLowerCase() ||
        tx.eventId !== row.id ||
        tx.action !== action ||
        tx.value !== "0"
      )
        throw new Error("Prepared transaction does not match the requested event");
      if (!mounted.current) return;
      if (
        !window.confirm(
          `${action} ${row.title} on ${row.variant}? Confirm in MetaMask. If the result is uncertain, check wallet activity before submitting again.`,
        )
      )
        return;
      if (!account.connector) throw new Error("Connected wallet provider unavailable");
      const provider = await account.connector.getProvider();
      await assertSelectedWallet(provider, address);
      const gas = frontendNetwork.testnet ? await estimateSelectedWalletGas(provider, address, tx.to, tx.data) : undefined;
      const fees = gas === undefined ? {} : await selectedWalletFees(provider, address, gas);
      if (!mounted.current) return;
      if (readGuard(key)) throw new Error("Previous submission requires investigation");
      // A local guard persists even when the wallet response is uncertain.
      setGuard(key, "UNKNOWN");
      const hash = await sendTransactionAsync({
        account: tx.account,
        connector: account.connector,
        chainId: CHAIN_ID,
        to: tx.to,
        data: tx.data,
        value: 0n,
        ...(gas === undefined ? {} : { gas }),
        ...fees,
      });
      if (mounted.current) setNotice(`Submitted ${hash}. Preserve this hash for recovery.`);
      try { setGuard(key, hash); } catch {
        throw new Error(`Transaction submitted; unable to save locally. Recover hash ${hash}`);
      }
      if (!mounted.current) return;
      setRecovery({ id: row.id, action, hash });
      await verify(row.id, action, hash);
    });
  }
  if (chainId !== CHAIN_ID)
    return (
      <section>
        <h2>Organizer dashboard</h2>
        <p>Switch to the selected network and sign in again to manage events.</p>
      </section>
    );
  return (
    <section className="pt-legacy-workspace" aria-labelledby="organizer-heading">
      <h2 id="organizer-heading">Organizer dashboard</h2>
      <p>Test-network prototype — no real payments. Each event belongs to one token-standard deployment.</p>
      <details className="pt-inline-details">
        <summary>Create legacy event intent</summary>
        <form onSubmit={(event) => void createIntent(event)}>
          <fieldset disabled={busy}>
            <p>
              <label>
                Token standard{" "}
                <select name="variant">
                  <option value="ERC721">ERC-721</option>
                  <option value="ERC1155">ERC-1155</option>
                </select>
              </label>
            </p>
            <p>
              <label>
                Title <input name="title" maxLength={120} required />
              </label>
            </p>
            <p>
              <label>
                Venue <input name="venue" maxLength={160} required />
              </label>
            </p>
            <p>
              <label>
                Description <textarea name="description" maxLength={2000} />
              </label>
            </p>
            <p>
              <label>
                Maximum ticket supply{" "}
                <input
                  name="supply"
                  type="number"
                  min="1"
                  max="1000000"
                  step="1"
                  defaultValue="500"
                  required
                />
              </label>
            </p>
            <p>
              <label>
                Face value (EUR) <input name="price" inputMode="decimal" defaultValue="50.00" required />
              </label>
            </p>
            <p>
              <label>
                Resale ceiling (EUR) <input name="cap" inputMode="decimal" defaultValue="45.00" required />
              </label>
            </p>
            <p>
              Times use your browser's local timezone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
            </p>
            {(
              [
                ["saleStartsAt", "Primary sale opens"],
                ["saleEndsAt", "Primary sale closes"],
                ["resaleEndsAt", "Resale closes"],
                ["admissionStartsAt", "Admission opens"],
                ["admissionEndsAt", "Admission closes"],
              ] as const
            ).map(([name, label], i) => (
              <p key={name}>
                <label>
                  {label} <input name={name} type="datetime-local" defaultValue={defaults[i]} required />
                </label>
              </p>
            ))}
            <button type="submit">Save event intent</button>
          </fieldset>
        </form>
      </details>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      <h3>My events</h3>
      <button type="button" disabled={busy} onClick={refresh}>
        Refresh events
      </button>
      {!current && <p>Loading events…</p>}
      {current?.error && <p role="alert">{current.error}</p>}
      {current?.data?.events.length === 0 && <p>No event intents yet.</p>}
      {current?.data?.events.map((row) => (
        <article key={row.id} style={{ border: "1px solid #888", padding: "1rem", margin: "1rem 0" }}>
          <h4>
            {row.title} — {row.variant}
          </h4>
          <p>
            {row.venue} · {euros(row.config.faceValueMinor)} · {row.config.maxSupply} tickets
          </p>
          <p>Intent: {row.id}</p>
          <p>On-chain ID: {row.event_id ?? "Not confirmed"}</p>
          <p>
            Last verified chain state: <strong>{row.chainStatus}</strong>
          </p>
          {row.creation_tx_hash && (
            <p style={{ overflowWrap: "anywhere" }}>Creation transaction: {row.creation_tx_hash}</p>
          )}
          {row.publication_tx_hash && (
            <p style={{ overflowWrap: "anywhere" }}>Publication transaction: {row.publication_tx_hash}</p>
          )}
          {(["CREATE", "PUBLISH"] as const).map((action) => {
            const pending = row.attempts.find((a) => a.action === action && a.status === "PENDING");
            const key = guardKey(props, row.id, action),
              guard = readGuard(key);
            const eligible =
              action === "CREATE"
                ? !row.event_id && row.chainStatus === "PENDING_CREATE"
                : !!row.event_id && row.chainStatus === "DRAFT" && !row.publication_tx_hash;
            if (action === "PUBLISH" && !row.event_id) return null;
            const hash = hexHash.test(guard) ? guard : (pending?.tx_hash ?? "");
            return (
              <div key={action}>
                {eligible && (
                  <button
                    type="button"
                    disabled={busy || !!pending || !!guard}
                    onClick={() => void send(row, action)}
                  >
                    Send {action} transaction
                  </button>
                )}{" "}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setRecovery({ id: row.id, action, hash })}
                >
                  Verify / recover {action}
                </button>
                {guard === "UNKNOWN" && (
                  <p role="alert">
                    Wallet response uncertain. Check MetaMask activity before retrying.{" "}
                    <button
                      type="button"
                      disabled={busy || !!pending}
                      onClick={() => {
                        if (
                          window.confirm(
                            "Only clear this local guard if you verified that NO transaction was submitted. An untracked transaction could create a duplicate event. Clear guard?",
                          )
                        ) {
                          setGuard(key, "");
                          refresh();
                        }
                      }}
                    >
                      Clear local guard
                    </button>
                  </p>
                )}
                {pending && (
                  <p style={{ overflowWrap: "anywhere" }}>
                    Unresolved {action}: {pending.tx_hash}
                  </p>
                )}
                {recovery?.id === row.id && recovery.action === action && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const h = recovery.hash;
                      void run(() => verify(row.id, action, h));
                    }}
                  >
                    <label>
                      Transaction hash{" "}
                      <input
                        value={recovery.hash}
                        onChange={(e) => setRecovery({ ...recovery, hash: e.target.value })}
                        required
                        pattern="0x[0-9a-fA-F]{64}"
                        disabled={busy}
                      />
                    </label>{" "}
                    <button type="submit" disabled={busy || !hexHash.test(recovery.hash)}>
                      Verify receipt
                    </button>
                  </form>
                )}
              </div>
            );
          })}
          {row.attempts.length > 0 && (
            <details>
              <summary>Transaction attempts ({row.attempts.length})</summary>
              {row.attempts.map((a) => (
                <p key={`${a.action}:${a.tx_hash}`} style={{ overflowWrap: "anywhere" }}>
                  {a.action}: {a.status} — {a.tx_hash} {a.detail ?? ""}
                </p>
              ))}
            </details>
          )}
        </article>
      ))}
      <button
        type="button"
        disabled={busy || offset === 0}
        onClick={() => setOffset((n) => Math.max(0, n - 20))}
      >
        Previous
      </button>{" "}
      <button
        type="button"
        disabled={busy || !current?.data?.hasMore}
        onClick={() => setOffset((n) => n + 20)}
      >
        Next
      </button>
    </section>
  );
}
