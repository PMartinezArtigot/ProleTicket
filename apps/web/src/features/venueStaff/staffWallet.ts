import { CHAIN_ID, frontendNetwork } from "../../config/network";
import { encodeFunctionData, getAddress, parseAbi, zeroAddress } from "viem";
import type { Address, Hex } from "viem";
import { checkScope } from "./staffApi";
import type { StaffEvent, Change, PreparedChange } from "./staffApi";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export function scannerWallet(value: string) {
  const wallet = value.trim();
  ensure(
    /^0x[0-9a-f]{40}$/i.test(wallet) && !same(wallet, zeroAddress),
    "Enter a valid nonzero staff wallet address",
  );
  return getAddress(wallet.toLowerCase());
}
export const validHash = (s: string): s is Hex => /^0x[0-9a-f]{64}$/i.test(s);
const abi = parseAbi(["function setScannerRole(uint256 eventId,address scanner,bool approved)"]);
export function checkPrepared(event: StaffEvent, change: Change, p: PreparedChange) {
  checkScope(event, p);
  ensure(
    /^[1-9][0-9]{0,77}$/.test(event.eventId) && BigInt(event.eventId) < 1n << 256n,
    "Invalid event identifier",
  );
  const account = scannerWallet(event.address),
    to = scannerWallet(event.manager),
    scanner = scannerWallet(change.scanner);
  const data = encodeFunctionData({
    abi,
    functionName: "setScannerRole",
    args: [BigInt(event.eventId), scanner, change.approved],
  });
  ensure(
    same(p.account, account) &&
      same(p.to, to) &&
      same(p.scanner, scanner) &&
      p.approved === change.approved &&
      p.value === "0" &&
      same(p.data, data),
    "Prepared scanner permission does not match the selected event and wallet",
  );
  return { account, to, data, value: 0n, chainId: CHAIN_ID };
}
type Provider = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> };
export async function assertConnected(raw: unknown, expected: string) {
  ensure(
    typeof raw === "object" && raw !== null && "request" in raw && typeof raw.request === "function",
    "Wallet provider unavailable",
  );
  const provider = raw as Provider;
  const [accounts, id] = await Promise.all([
    provider.request({ method: "eth_accounts" }),
    provider.request({ method: "eth_chainId" }),
  ]);
  ensure(
    Array.isArray(accounts) &&
      typeof accounts[0] === "string" &&
      same(accounts[0], expected) &&
      typeof id === "string" &&
      /^0x[0-9a-f]+$/i.test(id) &&
      BigInt(id) === BigInt(CHAIN_ID),
    "Wallet or chain changed; sign in again",
  );
}
export interface SubmissionGuard {
  scanner: Address;
  approved: boolean;
  hash: Hex | null;
}
export const guardKey = (e: StaffEvent) =>
  "pt:staff:" + (frontendNetwork.testnet ? CHAIN_ID + ":" : "") + e.userId + ":" + e.address.toLowerCase() + ":" + e.managerDeploymentUuid + ":" + e.eventUuid;
export function parseGuard(raw: string | null): SubmissionGuard | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw);
    ensure(
      typeof value === "object" &&
        value !== null &&
        typeof value.scanner === "string" &&
        typeof value.approved === "boolean" &&
        (value.hash === null || (typeof value.hash === "string" && validHash(value.hash))),
      "Invalid submission record",
    );
    return { scanner: scannerWallet(value.scanner), approved: value.approved, hash: value.hash };
  } catch {
    throw new Error("Local permission submission record is unreadable; inspect the wallet before retrying");
  }
}
