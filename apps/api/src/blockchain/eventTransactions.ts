import { encodeFunctionData, parseAbi, parseEventLogs, getAddress,
  TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { publicClient } from "./client.js";
import { assertSnapshot, getDeployment, ORGANIZER_ROLE } from "./deployments.js";
import type { Variant, VerifiedDeployments } from "./deployments.js";
import { eventManagerAbi } from "./eventManager.js";

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
export const configSchema = z.object({
  maxSupply: decimal, faceValueMinor: decimal, maxResalePriceMinor: decimal,
  saleStartsAt: decimal, saleEndsAt: decimal, resaleEndsAt: decimal,
  admissionStartsAt: decimal, admissionEndsAt: decimal,
}).strict().superRefine((c, ctx) => {
  // Practical prototype limits, not Solidity's maximum values.
  const n = Object.values(c);
  if (!n.every(v => /^(0|[1-9][0-9]{0,15})$/.test(v))) return;
  const supply = BigInt(c.maxSupply), face = BigInt(c.faceValueMinor);
  const cap = BigInt(c.maxResalePriceMinor);
  const start = BigInt(c.saleStartsAt), end = BigInt(c.saleEndsAt);
  const resale = BigInt(c.resaleEndsAt), admission = BigInt(c.admissionStartsAt);
  const finish = BigInt(c.admissionEndsAt);
  if (supply < 1n || supply > 1000000n || face < 1n || face > 10000000n || cap > face ||
      start < 1n || start >= end || end > resale || resale > admission || admission >= finish || finish > 4102444800n) {
    ctx.addIssue({ code: "custom", message: "Invalid supply, price or schedule" });
  }
});
export type Config = z.infer<typeof configSchema>;
export type Action = "CREATE" | "PUBLISH";
export interface EventRecord {
  id: string; organizer_user_id: string; organizer_wallet: Address; variant: Variant;
  chain_id: number; contract_address: Address; genesis_block_hash: Hex; deployment_block_hash: Hex;
  title: string; venue: string; description: string; config: Config; creation_data: Hex;
  event_id: string | null; creation_tx_hash: Hex | null; creation_block_number: string | null;
  creation_block_hash: Hex | null; publication_tx_hash: Hex | null;
  publication_block_number: string | null; publication_block_hash: Hex | null; created_at: Date;
}
export class EventError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
const abi = parseAbi([
  "function createEvent((uint256 maxSupply,uint256 faceValueMinor,uint256 maxResalePriceMinor,uint256 saleStartsAt,uint256 saleEndsAt,uint256 resaleEndsAt,uint256 admissionStartsAt,uint256 admissionEndsAt) config) returns (uint256 eventId)",
  "function publishEvent(uint256 eventId)",
  "event EventCreated(uint256 indexed eventId,address indexed organizer,uint256 maxSupply,uint256 faceValueMinor,uint256 maxResalePriceMinor)",
  "event EventPublished(uint256 indexed eventId,address indexed organizer)",
]);
function bigintConfig(c: Config) {
  return {
    maxSupply: BigInt(c.maxSupply), faceValueMinor: BigInt(c.faceValueMinor),
    maxResalePriceMinor: BigInt(c.maxResalePriceMinor), saleStartsAt: BigInt(c.saleStartsAt),
    saleEndsAt: BigInt(c.saleEndsAt), resaleEndsAt: BigInt(c.resaleEndsAt),
    admissionStartsAt: BigInt(c.admissionStartsAt), admissionEndsAt: BigInt(c.admissionEndsAt),
  };
}
export function createData(config: Config): Hex {
  return encodeFunctionData({ abi, functionName: "createEvent", args: [bigintConfig(config)] });
}
export function actionData(row: EventRecord, action: Action): Hex {
  if (action === "CREATE") return createData(configSchema.parse(row.config));
  if (!row.event_id) throw new EventError(409, "Confirm event creation first");
  return encodeFunctionData({ abi, functionName: "publishEvent", args: [BigInt(row.event_id)] });
}
const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
export function assertDeployment(row: EventRecord, verified: VerifiedDeployments) {
  const d = getDeployment(verified.manifest, row.variant);
  if (row.chain_id !== verified.manifest.chainId || !same(row.contract_address, d.address) ||
      !same(row.genesis_block_hash, verified.manifest.genesisBlockHash) ||
      !same(row.deployment_block_hash, d.deploymentBlockHash)) {
    throw new EventError(409, "Event belongs to a previous or different deployment");
  }
  return d;
}
export async function assertOrganizer(verified: VerifiedDeployments, variant: Variant, wallet: Address) {
  const d = getDeployment(verified.manifest, variant);
  const allowed = await publicClient.readContract({ address: d.address, abi: eventManagerAbi,
    functionName: "hasRole", args: [ORGANIZER_ROLE, getAddress(wallet)], blockNumber: verified.blockNumber });
  if (!allowed) throw new EventError(409, "On-chain organizer permission is missing; check role synchronization");
  await assertSnapshot(verified);
}
async function canonical(blockNumber: bigint, blockHash: Hex) {
  const b = await publicClient.getBlock({ blockNumber });
  if (!same(b.hash, blockHash)) throw new EventError(409, "Recorded transaction block is no longer canonical");
}
export async function currentPolicy(row: EventRecord, verified: VerifiedDeployments, id = row.event_id) {
  assertDeployment(row, verified);
  if (row.creation_block_number && row.creation_block_hash) {
    if (BigInt(row.creation_block_number) > verified.blockNumber) throw new EventError(409, "Creation block is missing");
    await canonical(BigInt(row.creation_block_number), row.creation_block_hash);
  }
  if (!id) return null;
  const options = { address: getAddress(row.contract_address), abi: eventManagerAbi,
    args: [BigInt(id)] as const, blockNumber: verified.blockNumber } as const;
  if (!await publicClient.readContract({ ...options, functionName: "eventExists" })) {
    throw new EventError(409, "Recorded event no longer exists");
  }
  const p = await publicClient.readContract({ ...options, functionName: "getPolicy" });
  const c = bigintConfig(configSchema.parse(row.config));
  if (!same(p.organizer, row.organizer_wallet) || Object.entries(c).some(([k,v]) => p.config[k as keyof typeof c] !== v)) {
    throw new EventError(409, "On-chain event policy does not match stored intent");
  }
  const state = ["DRAFT", "PUBLISHED", "CANCELLED", "COMPLETED"][p.status];
  if (!state) throw new EventError(409, "Unknown event state");
  await assertSnapshot(verified);
  return state;
}
export type Evidence = { status: "PENDING" | "REVERTED" | "REJECTED"; detail: string } |
  { status: "CONFIRMED"; eventId: string; blockNumber: string; blockHash: Hex };
export async function verifyEventTransaction(row: EventRecord, action: Action, hash: Hex,
  verified: VerifiedDeployments): Promise<Evidence> {
  const deployment = assertDeployment(row, verified);
  const expectedData = actionData(row, action);
  // Verify immutable saved creation intent independently of the caller.
  if (action === "CREATE" && !same(expectedData, row.creation_data)) throw new EventError(409, "Creation intent is inconsistent");
  let tx;
  try { tx = await publicClient.getTransaction({ hash }); }
  catch (error) {
    if (error instanceof TransactionNotFoundError) return { status: "PENDING", detail: "Transaction not found yet; do not resend blindly" };
    throw error;
  }
  if (!same(tx.from, row.organizer_wallet) || !same(tx.to, row.contract_address) ||
      !same(tx.input, expectedData) || tx.value !== 0n) {
    return { status: "REJECTED", detail: "Transaction sender, destination, calldata or value does not match" };
  }
  let receipt;
  try { receipt = await publicClient.getTransactionReceipt({ hash }); }
  catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return { status: "PENDING", detail: "Receipt not available yet" };
    throw error;
  }
  if (receipt.blockNumber > verified.blockNumber) return { status: "PENDING", detail: "Receipt is newer than verification snapshot; retry" };
  if (receipt.blockNumber <= BigInt(deployment.deploymentBlockNumber) || !same(receipt.from, row.organizer_wallet) ||
      !same(receipt.to, row.contract_address) || !same(receipt.transactionHash, hash) ||
      !same(tx.blockHash, receipt.blockHash) || tx.blockNumber !== receipt.blockNumber) {
    return { status: "REJECTED", detail: "Transaction receipt does not match the deployment or transaction" };
  }
  await canonical(receipt.blockNumber, receipt.blockHash);
  await assertSnapshot(verified);
  if (receipt.status !== "success") return { status: "REVERTED", detail: "Transaction reverted on-chain" };
  let eventId: string;
  if (action === "CREATE") {
    const logs = parseEventLogs({ abi, eventName: "EventCreated", logs: receipt.logs }).filter(l => same(l.address, row.contract_address));
    if (logs.length !== 1) return { status: "REJECTED", detail: "Expected exactly one EventCreated log" };
    const a = logs[0].args;
    if (!same(a.organizer, row.organizer_wallet) || a.maxSupply !== BigInt(row.config.maxSupply) ||
        a.faceValueMinor !== BigInt(row.config.faceValueMinor) || a.maxResalePriceMinor !== BigInt(row.config.maxResalePriceMinor)) {
      return { status: "REJECTED", detail: "EventCreated log does not match intent" };
    }
    eventId = a.eventId.toString();
  } else {
    const logs = parseEventLogs({ abi, eventName: "EventPublished", logs: receipt.logs }).filter(l => same(l.address, row.contract_address));
    if (logs.length !== 1 || logs[0].args.eventId.toString() !== row.event_id || !same(logs[0].args.organizer, row.organizer_wallet)) {
      return { status: "REJECTED", detail: "EventPublished log does not match event" };
    }
    eventId = row.event_id!;
  }
  await currentPolicy(row, verified, eventId);
  await assertSnapshot(verified);
  return { status: "CONFIRMED", eventId, blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash };
}
