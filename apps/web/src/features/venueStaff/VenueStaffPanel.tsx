import { CHAIN_ID, frontendNetwork } from "../../config/network";
import { selectedWalletFees } from "../../config/walletSafety";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAccount, usePublicClient, useSendTransaction } from "wagmi";
import type { Hex } from "viem";
import { loadStaff, prepareStaff, reconcileStaff } from "./staffApi";
import type { Change, StaffEvent, StaffPage } from "./staffApi";
import {
  assertConnected,
  checkPrepared,
  guardKey,
  parseGuard,
  scannerWallet,
  validHash,
} from "./staffWallet";
import type { SubmissionGuard } from "./staffWallet";
import StaffAssignmentCard from "./StaffAssignmentCard";
import "./venueStaff.css";

function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : "Venue staff operation failed";
}
function StaffPanel(event: StaffEvent) {
  const { connector } = useAccount();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const { sendTransactionAsync } = useSendTransaction();
  const [page, setPage] = useState<StaffPage | null>(null),
    [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [scanner, setScanner] = useState(""),
    [approved, setApproved] = useState(true),
    [hash, setHash] = useState("");
  const [guard, setGuard] = useState<SubmissionGuard | null>(null),
    [storageError, setStorageError] = useState("");
  const active = useRef(false),
    locked = useRef(false);
  const key = guardKey(event);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  async function checkWallet() {
    if (!active.current || !connector) throw new Error("Wallet changed");
    await assertConnected(await connector.getProvider(), event.address);
    if (!active.current) throw new Error("Wallet changed");
  }
  function readGuard() {
    try {
      const current = parseGuard(window.localStorage.getItem(key));
      if (active.current) {
        setGuard(current);
        setStorageError("");
      }
      return current;
    } catch (e) {
      if (active.current) setStorageError(errorMessage(e));
      throw e;
    }
  }
  function saveGuard(value: SubmissionGuard | null) {
    if (value) window.localStorage.setItem(key, JSON.stringify(value));
    else window.localStorage.removeItem(key);
    if (active.current) setGuard(value);
  }
  async function refresh(next = offset) {
    const value = await loadStaff(event, next);
    await checkWallet();
    if (active.current) {
      setPage(value);
      setOffset(next);
    }
  }
  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await checkWallet();
      await action();
    } catch (e) {
      if (active.current) setError(errorMessage(e));
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function reconcile(change: Change, txHash?: Hex) {
    await checkWallet();
    const result = await reconcileStaff(event, change, txHash);
    await checkWallet();
    // The verified database change remains valid even when local storage is unavailable.
    try {
      const pending = readGuard();
      if (
        pending &&
        pending.hash &&
        result.assignment.latestTxHash?.toLowerCase() === pending.hash.toLowerCase() &&
        pending.scanner.toLowerCase() === change.scanner.toLowerCase() &&
        pending.approved === change.approved
      )
        saveGuard(null);
    } catch (e) {
      if (active.current) setStorageError(errorMessage(e));
    }
    if (active.current)
      setNotice(
        result.assignment.chainApproved
          ? "Permission verified and recorded."
          : "Revocation verified and recorded.",
      );
    await refresh(0);
  }
  async function send(change: Change) {
    if (readGuard())
      throw new Error(
        "An earlier permission submission requires verification; do not send a second transaction",
      );
    const prepared = await prepareStaff(event, change);
    const tx = checkPrepared(event, change, prepared);
    await checkWallet();
    if (!client || client.chain?.id !== CHAIN_ID) throw new Error("Selected blockchain client unavailable");
    if (
      !window.confirm(
        (change.approved ? "Grant" : "Revoke") +
          " scanner permission for " +
          change.scanner +
          " on event #" +
          event.eventId +
          "?",
      )
    )
      return;
    const estimate = await client.estimateGas({ account: tx.account, to: tx.to, data: tx.data, value: 0n });
    const gas = (estimate * 120n + 99n) / 100n;
    if (gas > 16_777_216n) throw new Error("Estimated gas exceeds the transaction gas cap");
    const fees = await selectedWalletFees(await connector?.getProvider(), event.address, gas);
    await checkWallet();
    if (readGuard()) throw new Error("Another permission submission is unresolved");
    saveGuard({ ...change, hash: null });
    const submitted = await sendTransactionAsync({ ...tx, connector, gas, ...fees });
    if (active.current) setNotice("Submitted " + submitted + ". Preserve this hash for verification.");
    try {
      saveGuard({ ...change, hash: submitted });
    } catch {
      throw new Error("Transaction submitted; preserve hash " + submitted);
    }
    if (!active.current) return;
    const receipt = await client.waitForTransactionReceipt({ hash: submitted, timeout: frontendNetwork.testnet ? 180000 : 30000, checkReplacement: false });
    if (receipt.transactionHash.toLowerCase() !== submitted.toLowerCase() || receipt.status !== "success")
      throw new Error("Transaction reverted; inspect the receipt before clearing the submission guard");
    await reconcile(change, submitted);
  }
  function formChange(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    void run(() => send({ scanner: scannerWallet(scanner), approved }));
  }
  function formVerify(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    void run(async () => {
      const v = hash.trim();
      if (v && !validHash(v)) throw new Error("Enter a valid transaction hash");
      await reconcile({ scanner: scannerWallet(scanner), approved }, v ? (v as Hex) : undefined);
    });
  }
  return (
    <details className="pt-staff-panel">
      <summary>Manage venue staff</summary>
      <div className="pt-staff-body">
        <div className="pt-staff-head">
          <p>Assign registered venue staff to this event. Changes must be signed by your organizer wallet.</p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                try {
                  readGuard();
                } catch {
                  /* Read-only verification remains available. */
                }
                await refresh(0);
              })
            }
          >
            Load / refresh staff
          </button>
        </div>
        {page && (
          <p className="pt-staff-muted">
            Verified block {page.verifiedBlock} · {page.status}
            {page.admissionOpen ? " · Admission open" : ""}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
        {storageError && <p role="alert">{storageError}</p>}
        {guard && (
          <div className="pt-staff-guard">
            <strong>Unresolved permission transaction</strong>
            <p>
              <code>{guard.scanner}</code> · {guard.approved ? "Grant" : "Revoke"}
            </p>
            <p>
              <code>{guard.hash ?? "Hash unknown — inspect wallet activity"}</code>
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => reconcile(guard, guard.hash ?? undefined))}
            >
              Verify submission
            </button>{" "}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (
                    window.confirm(
                      "Only clear this guard after verifying that no pending transaction can still change this permission. Have you checked wallet activity and the blockchain?",
                    )
                  ) {
                    saveGuard(null);
                    setNotice("Local submission guard cleared after investigation.");
                  }
                })
              }
            >
              Clear after investigation
            </button>
          </div>
        )}
        {page && (
          <>
            {page.assignments.some((item) => item.chainApproved && !item.eligible) && (
              <p role="alert">
                An inactive staff wallet still has on-chain permission. Revoke it to remove scanner access.
              </p>
            )}
            <form className="pt-staff-form" onSubmit={formChange}>
              <label>
                Staff wallet address
                <input
                  value={scanner}
                  onChange={(e) => setScanner(e.target.value)}
                  placeholder="0x…"
                  required
                  disabled={busy}
                  spellCheck={false}
                />
              </label>
              <label>
                Permission
                <select
                  value={approved ? "grant" : "revoke"}
                  onChange={(e) => setApproved(e.target.value === "grant")}
                  disabled={busy}
                >
                  <option value="grant">Grant scanner access</option>
                  <option value="revoke">Revoke scanner access</option>
                </select>
              </label>
              <button
                type="submit"
                disabled={busy || !!guard || !!storageError || (approved ? !page.canGrant : !page.canRevoke)}
              >
                {approved ? "Grant permission" : "Revoke permission"}
              </button>
            </form>
            <details className="pt-staff-recovery">
              <summary>Verify / recover a transaction</summary>
              <form onSubmit={formVerify} className="pt-staff-form">
                <label>
                  Transaction hash (optional)
                  <input
                    value={hash}
                    onChange={(e) => setHash(e.target.value)}
                    placeholder="0x… or use latest change"
                    disabled={busy}
                  />
                </label>
                <button disabled={busy}>Verify selected wallet and permission</button>
              </form>
            </details>
            {page.assignments.length === 0 && (
              <p className="pt-staff-muted">No scanner permission changes for this event.</p>
            )}
            <div className="pt-staff-grid">
              {page.assignments.map((item) => (
                <StaffAssignmentCard
                  key={item.scanner}
                  item={item}
                  disabled={busy || !!guard || !!storageError}
                  canGrant={page.canGrant}
                  canRevoke={page.canRevoke}
                  onChange={(change) => void run(() => send(change))}
                  onVerify={(change) => void run(() => reconcile(change))}
                />
              ))}
            </div>
            <div className="pt-staff-actions">
              <button
                type="button"
                disabled={busy || offset === 0}
                onClick={() => void run(() => refresh(Math.max(0, offset - 25)))}
              >
                Previous
              </button>
              <button
                type="button"
                disabled={busy || page.nextOffset === null}
                onClick={() => void run(() => refresh(page.nextOffset ?? 0))}
              >
                Next
              </button>
            </div>
          </>
        )}
      </div>
    </details>
  );
}
export default function VenueStaffPanel(props: StaffEvent) {
  const account = useAccount();
  if (
    !account.isConnected ||
    account.chainId !== CHAIN_ID ||
    props.chainId !== CHAIN_ID ||
    account.address?.toLowerCase() !== props.address.toLowerCase()
  )
    return null;
  return <StaffPanel key={guardKey(props) + ":" + account.connector?.uid} {...props} />;
}
