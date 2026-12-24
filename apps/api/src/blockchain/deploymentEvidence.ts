import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { keccak256, parseAbi, parseEventLogs, zeroHash } from "viem";
import type { Address, Hex, TransactionReceipt } from "viem";

const constructorRoleAbi = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Constructor evidence, not a current authorization check. Call only after
 * verifying the success, sender, address and canonical block of the creation
 * transaction and matching its bytecode and constructor arguments.
 */
export function assertConstructorAdminGrant(
  receipt: Pick<TransactionReceipt, "logs">,
  contract: Address,
  administrator: Address,
): void {
  const relevant = (log: { address: Address; args: { role: Hex } }) =>
    same(log.address, contract) && same(log.args.role, zeroHash);
  const grants = parseEventLogs({
    abi: constructorRoleAbi, logs: receipt.logs, eventName: "RoleGranted", strict: true,
  }).filter(relevant);
  const revocations = parseEventLogs({
    abi: constructorRoleAbi, logs: receipt.logs, eventName: "RoleRevoked", strict: true,
  }).filter(relevant);
  if (grants.length !== 1 || revocations.length !== 0 ||
      !same(grants[0].args.account, administrator) ||
      !same(grants[0].args.sender, administrator)) {
    throw new Error("Missing or conflicting constructor administrator grant");
  }
}

type TicketName = "Ticket721" | "Ticket1155";

/**
 * Verify the retained, locally trusted compilation artifact. The reviewed
 * TicketPassBase initializes nextTokenId to 1; matching its creation bytecode
 * to the creation transaction preserves that code-based evidence without
 * replaying state at an old block. Never accept a missing/mismatched artifact.
 */
export async function assertTicketCreationArtifact(
  root: string, contractName: TicketName, expectedHash: Hex,
): Promise<void> {
  const directories = [root];
  const matches: string[] = [];
  try {
    while (directories.length) {
      const dir = directories.pop()!;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) directories.push(path);
        else if (entry.isFile() && entry.name === `${contractName}.json`) matches.push(path);
      }
    }
  } catch {
    throw new Error(`Missing trusted ${contractName} compilation artifact directory`);
  }
  if (matches.length !== 1) {
    throw new Error(`Expected one trusted ${contractName} compilation artifact`);
  }
  let artifact: { contractName?: unknown; bytecode?: unknown };
  try {
    artifact = JSON.parse(await readFile(matches[0], "utf8"));
  } catch {
    throw new Error(`Invalid ${contractName} compilation artifact`);
  }
  if (!artifact || artifact.contractName !== contractName ||
      typeof artifact.bytecode !== "string" ||
      !/^0x(?:[0-9a-f]{2})+$/i.test(artifact.bytecode) ||
      !same(keccak256(artifact.bytecode as Hex), expectedHash)) {
    throw new Error(`${contractName} creation artifact hash mismatch`);
  }
}

/** Current snapshot sanity check, not a historical storage replay. */
export function assertTicketCounterEvidence(nextId: bigint, firstState: number): void {
  if (nextId < 1n || nextId >= (1n << 256n) ||
      !Number.isInteger(firstState) || firstState < 0 || firstState > 3 ||
      (nextId === 1n ? firstState !== 0 : firstState === 0)) {
    throw new Error("Ticket counter and first-token state mismatch");
  }
}
