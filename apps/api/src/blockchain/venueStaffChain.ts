import { scanLogs } from "./logRanges.js";
import { CHAIN_ID } from "./network.js";
import type { Pool } from "pg";
import { encodeFunctionData, getAddress, parseAbi, parseAbiItem, parseEventLogs } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "./client.js";
import { verifiedAdmissionRegistry } from "./admissionDeploymentRegistry.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import { eventManagerV2Abi } from "./eventManagerV2.js";
import { ORGANIZER_ROLE } from "./deployments.js";
import {
  demand,
  equal,
  eventNumber,
  scannerAbi,
  scannerEvent,
  latestByScanner,
  checkScannerTransaction,
} from "./venueStaffPolicy.js";
import type { ScopeIdentity, PermissionLog } from "./venueStaffPolicy.js";

type Registry = Awaited<ReturnType<typeof verifiedAdmissionRegistry>>;
export interface EventRow {
  id: string;
  contract_version: number;
  deployment_uuid: string;
  event_id: string | null;
  organizer_user_id: string;
  organizer_wallet: Address;
  variant: "ERC721" | "ERC1155";
  chain_id: number;
  contract_address: Address;
  genesis_block_hash: Hex;
  deployment_block_hash: Hex;
  creation_data: Hex;
  creation_tx_hash: Hex | null;
  creation_block_number: string | null;
  creation_block_hash: Hex | null;
  title: string;
  venue: string;
  config: Record<string, string>;
}
export interface StaffScope extends ScopeIdentity {
  registry: Registry;
  row: EventRow;
  blockNumber: bigint;
  blockHash: Hex;
  creationBlock: bigint;
  status: number;
  admissionEndsAt: bigint;
  eventAllowsPermission: boolean;
  admissionOpen: boolean;
  organizerHasRole: boolean;
}
const createdEvent = parseAbiItem(
  "event EventCreated(uint256 indexed eventId,address indexed organizer,uint256 maxSupply)",
);
const createAbi = parseAbi([
  "function createEvent((uint256 maxSupply,uint256 saleStartsAt,uint256 saleEndsAt,uint256 resaleEndsAt,uint256 admissionStartsAt,uint256 admissionEndsAt) config) returns (uint256)",
]);

export async function verifyStaffScope(pool: Pool, row: EventRow): Promise<StaffScope> {
  demand(
    row.contract_version === 2 &&
      row.chain_id === CHAIN_ID &&
      row.event_id !== null &&
      row.creation_tx_hash &&
      row.creation_block_number &&
      row.creation_block_hash,
    "Event creation is not confirmed",
  );
  const registry = await verifiedAdmissionRegistry(pool);
  const parent = registry.parent,
    v = parent.versions.v2;
  const manager = parent.managers.find((d) => d.id === row.deployment_uuid && d.contract_version === 2);
  demand(
    manager &&
      manager.variant === row.variant &&
      manager.chain_id === row.chain_id &&
      equal(manager.contract_address, row.contract_address) &&
      equal(manager.genesis_block_hash, row.genesis_block_hash) &&
      equal(manager.deployment_block_hash, row.deployment_block_hash),
    "Event belongs to a stale or different deployment",
  );
  const ticket = parent.tickets.find((t) => t.manager_deployment_uuid === manager.id);
  demand(
    ticket && registry.controllers.some((c) => c.ticket_deployment_uuid === ticket.id),
    "Admission controller not registered for event",
  );
  const eventId = eventNumber(row.event_id),
    creationBlock = BigInt(row.creation_block_number);
  demand(
    creationBlock > BigInt(manager.deployment_block_number) && creationBlock <= v.blockNumber,
    "Event creation block is inconsistent",
  );
  const address = getAddress(manager.contract_address),
    organizer = getAddress(row.organizer_wallet);
  const o = { address, blockNumber: v.blockNumber } as const;
  const [policy, role, block, receipt, tx, canonical] = await Promise.all([
    publicClient.readContract({ ...o, abi: eventManagerV2Abi, functionName: "getPolicy", args: [eventId] }),
    publicClient.readContract({
      ...o,
      abi: eventManagerV2Abi,
      functionName: "hasRole",
      args: [ORGANIZER_ROLE, organizer],
    }),
    publicClient.getBlock({ blockNumber: v.blockNumber }),
    publicClient.getTransactionReceipt({ hash: row.creation_tx_hash }),
    publicClient.getTransaction({ hash: row.creation_tx_hash }),
    publicClient.getBlock({ blockNumber: creationBlock }),
  ]);
  demand(
    equal(policy.organizer, organizer) && policy.status >= 0 && policy.status <= 3,
    "Event organizer or status differs from chain",
  );
  demand(
    Object.entries(policy.config).every(([key, value]) => row.config[key] === String(value)),
    "Event configuration differs from chain",
    503,
  );
  const createData = encodeFunctionData({
    abi: createAbi,
    functionName: "createEvent",
    args: [policy.config],
  });
  demand(
    equal(row.creation_data, createData) &&
      equal(tx.input, createData) &&
      tx.value === 0n &&
      equal(tx.hash, row.creation_tx_hash) &&
      equal(receipt.transactionHash, row.creation_tx_hash) &&
      equal(tx.from, organizer) &&
      equal(receipt.from, organizer) &&
      equal(tx.to, address) &&
      equal(receipt.to, address) &&
      receipt.status === "success" &&
      tx.blockNumber === creationBlock &&
      receipt.blockNumber === creationBlock &&
      equal(tx.blockHash, row.creation_block_hash) &&
      equal(receipt.blockHash, row.creation_block_hash) &&
      equal(canonical.hash, row.creation_block_hash),
    "Event creation evidence mismatch",
    503,
  );
  const logs = parseEventLogs({
    abi: [createdEvent],
    logs: receipt.logs.filter((l) => equal(l.address, address)),
    strict: true,
  });
  demand(
    logs.length === 1 &&
      logs[0].args.eventId === eventId &&
      equal(logs[0].args.organizer, organizer) &&
      logs[0].args.maxSupply === policy.config.maxSupply,
    "Wrong event creation log",
    503,
  );
  demand(equal(block.hash, v.blockHash), "Event verification block changed", 503);
  await assertVersionSnapshots(parent.versions);
  return {
    registry,
    row,
    blockNumber: v.blockNumber,
    blockHash: v.blockHash,
    creationBlock,
    eventUuid: row.id,
    managerDeploymentUuid: manager.id,
    eventId,
    manager: address,
    organizer,
    administrator: getAddress(manager.administrator),
    status: policy.status,
    admissionEndsAt: policy.config.admissionEndsAt,
    organizerHasRole: role,
    eventAllowsPermission:
      (policy.status === 0 || policy.status === 1) && block.timestamp < policy.config.admissionEndsAt,
    admissionOpen:
      policy.status === 1 &&
      block.timestamp >= policy.config.admissionStartsAt &&
      block.timestamp < policy.config.admissionEndsAt,
  };
}
export async function scannerLogs(scope: StaffScope, scanner?: Address) {
  const logs = await scanLogs("scanner:"+scope.manager+":"+scope.eventId+":"+(scanner??"*"),scope.creationBlock,scope.blockNumber,(fromBlock,toBlock,client)=>client.getLogs({
    address: scope.manager,
    event: scannerEvent,
    args: { eventId: scope.eventId, ...(scanner ? { scanner } : {}) },
    fromBlock,
    toBlock,
    strict: true,
  }));
  const entries: PermissionLog[] = logs.map((l) => {
    demand(
      l.blockNumber !== null &&
        l.blockHash &&
        l.transactionHash &&
        l.logIndex !== null &&
        l.args.eventId === scope.eventId,
      "Incomplete scanner log",
      503,
    );
    return {
      scanner: l.args.scanner,
      approved: l.args.approved,
      txHash: l.transactionHash,
      blockNumber: l.blockNumber,
      blockHash: l.blockHash,
      logIndex: l.logIndex,
    };
  });
  return latestByScanner(entries);
}
export async function chainPermission(scope: StaffScope, scanner: Address) {
  return publicClient.readContract({
    address: scope.manager,
    abi: scannerAbi,
    functionName: "hasScannerPermission",
    args: [scope.eventId, scanner],
    blockNumber: scope.blockNumber,
  });
}
export async function verifyScannerReceipt(scope: StaffScope, log: PermissionLog) {
  demand(
    log.blockNumber >= scope.creationBlock && log.blockNumber <= scope.blockNumber,
    "Scanner receipt outside verification block",
  );
  const [tx, r, canonical] = await Promise.all([
    publicClient.getTransaction({ hash: log.txHash }),
    publicClient.getTransactionReceipt({ hash: log.txHash }),
    publicClient.getBlock({ blockNumber: log.blockNumber }),
  ]);
  checkScannerTransaction(scope, log, tx);
  // An administrator emergency revoke is valid only if they held the actual admin role
  // on the manager at the receipt block; local registry pins the original administrator.
  if (!equal(tx.from, scope.organizer)) {
    demand(
      await publicClient.readContract({
        address: scope.manager,
        abi: eventManagerV2Abi,
        functionName: "hasRole",
        args: ["0x0000000000000000000000000000000000000000000000000000000000000000", tx.from],
        blockNumber: log.blockNumber,
      }),
      "Emergency revocation administrator role not confirmed",
    );
  }
  demand(
    r.status === "success" &&
      equal(r.transactionHash, log.txHash) &&
      equal(r.from, tx.from) &&
      equal(r.to, scope.manager) &&
      r.blockNumber === log.blockNumber &&
      equal(r.blockHash, log.blockHash) &&
      equal(canonical.hash, log.blockHash),
    "Scanner receipt identity mismatch",
  );
  const logs = parseEventLogs({
    abi: [scannerEvent],
    logs: r.logs.filter((l) => equal(l.address, scope.manager)),
    strict: true,
  });
  demand(
    logs.length === 1 &&
      logs[0].args.eventId === scope.eventId &&
      equal(logs[0].args.scanner, log.scanner) &&
      logs[0].args.approved === log.approved &&
      logs[0].logIndex === log.logIndex,
    "Scanner event log mismatch",
  );
  demand((await chainPermission(scope, log.scanner)) === log.approved, "Scanner permission changed; refresh");
  await assertVersionSnapshots(scope.registry.parent.versions);
  return getAddress(tx.from);
}
