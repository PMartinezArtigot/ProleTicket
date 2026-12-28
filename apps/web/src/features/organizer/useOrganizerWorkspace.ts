import { assertSelectedWallet, selectedWalletFees } from "../../config/walletSafety";
import { CHAIN_ID } from "../../config/network";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAccount, useSendTransaction, usePublicClient } from "wagmi";
import {
  bits,
  root,
  hashPattern,
  same,
  msg,
  post,
  field,
  guardKey,
  api,
  minor,
  epoch,
  local,
  seatsFromText,
  stored,
  setStored,
  verifyIdentity,
} from "./organizerModel";
import type { Props, Kind, EventRow, Category, Detail, List, Prepared, Result } from "./organizerModel";
export function useOrganizerWorkspace(props: Props) {
  const { userId, address, chainId } = props;
  const account = useAccount();
  const { sendTransactionAsync } = useSendTransaction();
  const publicClient = usePublicClient({ chainId: CHAIN_ID });
  const identity = { expectedUserId: userId, expectedWallet: address };
  const [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0),
    [selected, setSelected] = useState("");
  const [list, setList] = useState<{
    data: List | null;
    error: string;
    offset: number;
    revision: number;
  } | null>(null);
  const [detail, setDetail] = useState<{
    data: Detail | null;
    error: string;
    id: string;
    revision: number;
  } | null>(null);
  const [notice, setNotice] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [defaults] = useState(() => [1, 24, 48, 48, 52].map((h) => local(Date.now() + h * 3600000)));
  const working = useRef(false),
    mounted = useRef(false),
    live = useRef(false);
  const matching =
    chainId === CHAIN_ID && account.isConnected && account.chainId === CHAIN_ID && same(account.address, address);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    live.current = matching;
    return () => {
      live.current = false;
    };
  }, [matching]);
  useEffect(() => {
    if (!matching) return;
    const c = new AbortController();
    void api<List>(`${root}/mine?offset=${offset}`, { signal: c.signal })
      .then((d) => {
        verifyIdentity(d, { userId, address, chainId });
        if (!c.signal.aborted) setList({ data: d, error: "", offset, revision });
      })
      .catch((e) => {
        if (!c.signal.aborted) setList({ data: null, error: msg(e), offset, revision });
      });
    return () => c.abort();
  }, [matching, userId, address, chainId, offset, revision]);
  useEffect(() => {
    if (!matching || !selected) return;
    const c = new AbortController();
    void api<Detail>(`${root}/${selected}`, { signal: c.signal })
      .then((d) => {
        verifyIdentity(d, { userId, address, chainId });
        if (d.event.id !== selected) throw new Error("Event identity mismatch");
        if (!c.signal.aborted) setDetail({ data: d, error: "", id: selected, revision });
      })
      .catch((e) => {
        if (!c.signal.aborted) setDetail({ data: null, error: msg(e), id: selected, revision });
      });
    return () => c.abort();
  }, [matching, userId, address, chainId, selected, revision]);
  const l = list?.offset === offset && list.revision === revision ? list : null;
  const d = detail?.id === selected && detail.revision === revision ? detail : null;
  const refresh = () => setRevision((x) => x + 1);
  async function run(fn: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (!live.current) throw new Error("Connect and authenticate with the same wallet on the selected network");
      await fn();
    } catch (e) {
      if (mounted.current) setError(msg(e));
    } finally {
      working.current = false;
      if (mounted.current) {
        setBusy(false);
        refresh();
      }
    }
  }
  async function newEvent(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const form = ev.currentTarget,
      f = new FormData(form);
    await run(async () => {
      const r = await post<{ event: EventRow }>(root, {
        ...identity,
        variant: field(f, "variant"),
        title: field(f, "title"),
        venue: field(f, "venue"),
        description: field(f, "description"),
        config: {
          maxSupply: field(f, "supply"),
          saleStartsAt: epoch(field(f, "saleStartsAt")),
          saleEndsAt: epoch(field(f, "saleEndsAt")),
          resaleEndsAt: epoch(field(f, "resaleEndsAt")),
          admissionStartsAt: epoch(field(f, "admissionStartsAt")),
          admissionEndsAt: epoch(field(f, "admissionEndsAt")),
        },
      });
      if (mounted.current) {
        setOffset(0);
        setSelected(r.event.id);
        setNotice("Event intent saved. Sign CREATE to register it on-chain.");
        form.reset();
      }
    });
  }
  async function newCategory(ev: FormEvent<HTMLFormElement>, e: EventRow) {
    ev.preventDefault();
    const form = ev.currentTarget,
      f = new FormData(form);
    await run(async () => {
      const included = bits.filter(([b]) => f.get(`benefit-${b}`) === "on");
      if (!window.confirm("Save this immutable category policy? It cannot be edited in this prototype."))
        return;
      await post(`${root}/${e.id}/categories`, {
        ...identity,
        name: field(f, "name"),
        description: field(f, "description"),
        policy: {
          maxSupply: field(f, "supply"),
          faceValueMinor: minor(field(f, "price")),
          maxResalePriceMinor: minor(field(f, "cap")),
          assignedSeating: f.get("assigned") === "on",
          benefitsMask: included.reduce((m, [b]) => m | b, 0),
        },
        benefits: included.map(([b]) => ({ bit: b, description: field(f, `description-${b}`) })),
      });
      if (mounted.current) {
        setNotice("Category intent saved. Sign CATEGORY to register it.");
        form.reset();
      }
    });
  }
  async function newBatch(ev: FormEvent<HTMLFormElement>, e: EventRow, c: Category) {
    ev.preventDefault();
    const form = ev.currentTarget,
      f = new FormData(form);
    await run(async () => {
      const seats = seatsFromText(field(f, "seats"));
      if (seats.length < 1 || seats.length > 100) throw new Error("Enter 1–100 seats per batch");
      if (!window.confirm(`Seal ${seats.length} seats? The batch cannot be edited after saving.`)) return;
      await post(`${root}/${e.id}/categories/${c.id}/batches`, {
        ...identity,
        sectionCode: field(f, "code"),
        sectionName: field(f, "section"),
        seats,
      });
      if (mounted.current) {
        setNotice("Seating batch saved and sealed. Sign SEATS to register it.");
        form.reset();
      }
    });
  }
  async function verify(e: EventRow, kind: Kind, targetId: string, hash: string) {
    if (!hashPattern.test(hash)) throw new Error("Enter a valid transaction hash");
    const r = await post<Result>(`${root}/${e.id}/confirm`, { ...identity, kind, targetId, txHash: hash });
    const key = guardKey(props, e, kind, targetId),
      old = stored(key);
    if (r.status === "CONFIRMED" || (r.status === "REVERTED" && same(old, hash))) {
      try {
        setStored(key, "");
      } catch {
        /* Verified evidence is still in SQL. */
      }
    }
    if (mounted.current)
      setNotice(
        `${kind}: ${r.status}${r.detail ? ` — ${r.detail}` : ""}${r.onchainId ? ` — on-chain ID ${r.onchainId}` : ""}`,
      );
  }
  async function send(e: EventRow, kind: Kind, targetId: string) {
    await run(async () => {
      const key = guardKey(props, e, kind, targetId);
      if (stored(key))
        throw new Error("Previous or unavailable local submission record; investigate before retrying");
      const tx = await post<Prepared>(`${root}/${e.id}/prepare`, { ...identity, kind, targetId });
      if (
        tx.eventId !== e.id ||
        tx.targetId !== targetId ||
        tx.kind !== kind ||
        tx.chainId !== CHAIN_ID ||
        !same(tx.account, address) ||
        !same(tx.to, e.contract_address) ||
        tx.value !== "0" ||
        !/^0x[0-9a-fA-F]+$/.test(tx.data)
      )
        throw new Error("Prepared transaction identity mismatch");
      if (!mounted.current || !live.current) throw new Error("Wallet changed");
      if (!publicClient || publicClient.chain?.id !== CHAIN_ID)
        throw new Error("Selected blockchain client unavailable");
      if (!window.confirm(`Sign ${kind} for ${e.title}? Check MetaMask activity before any retry.`)) return;
      const estimatedGas = await publicClient.estimateGas({
        account: tx.account,
        to: tx.to,
        data: tx.data,
        value: 0n,
      });
      // Round up the 20% execution allowance; do not exceed the transaction gas cap.
      const gasLimit = (estimatedGas * 120n + 99n) / 100n;
      if (gasLimit > 16_777_216n)
        throw new Error(
          "Estimated gas with safety margin exceeds the transaction gas cap. Reduce the seat batch size if applicable.",
        );
      if (!account.connector) throw new Error("Connected wallet provider unavailable");
      const provider = await account.connector.getProvider();
      await assertSelectedWallet(provider, address);
      const fees = await selectedWalletFees(provider, address, gasLimit);
      if (!mounted.current || !live.current) throw new Error("Wallet changed");
      if (stored(key))
        throw new Error("Previous or unavailable local submission record; investigate before retrying");
      console.info("[Organizer transaction]", {
        kind,
        estimatedGas: estimatedGas.toString(),
        gasLimit: gasLimit.toString(),
      });
      setStored(key, "UNKNOWN");
      const hash = await sendTransactionAsync({
        account: tx.account,
        connector: account.connector,
        chainId: CHAIN_ID,
        to: tx.to,
        data: tx.data,
        value: 0n,
        gas: gasLimit,
        ...fees,
      });
      if (mounted.current) setNotice(`Submitted ${kind}: ${hash}. Preserve this hash for recovery.`);
      try {
        setStored(key, hash);
      } catch {
        throw new Error(`Transaction submitted; unable to save locally. Recover hash ${hash}`);
      }
      if (!mounted.current || !live.current) return;
      await verify(e, kind, targetId, hash);
    });
  }

  return {
    matching,
    busy,
    notice,
    error,
    defaults,
    offset,
    setOffset,
    selected,
    setSelected,
    list: l,
    detail: d,
    refresh,
    newEvent,
    newCategory,
    newBatch,
    verify,
    send,
    run,
    setError,
  };
}
export type OrganizerController = ReturnType<typeof useOrganizerWorkspace>;
