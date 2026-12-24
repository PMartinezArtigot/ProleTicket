import { CHAIN_ID } from "./network.js";
import { decodeFunctionData, keccak256, parseAbi, parseEventLogs } from "viem";
import type { Address, Hex, Transaction, TransactionReceipt, Log } from "viem";
import { z } from "zod";
import { admissionAbi, challengeSchema, digestOf, entryCall } from "./admissionCredentialPolicy.js";
import type { Credential, CredentialBinding } from "./admissionCredentialPolicy.js";
import { demand, equal, txHashSchema } from "./venueStaffPolicy.js";

export const confirmAdmissionSchema = z
  .object({
    challenge: challengeSchema,
    txHash: txHashSchema.optional(),
  })
  .strict();

export const admissionEvents = parseAbi([
  "event TicketRedeemed(uint256 indexed tokenId,address indexed holder,bytes32 credentialDigest)",
  "event BenefitConsumed(uint256 indexed tokenId,uint256 indexed benefitBit)",
  "event AdmissionAccepted(uint256 indexed eventId,uint256 indexed tokenId,address indexed scanner,address holder,uint256 benefitBit,bytes32 credentialDigest)",
]);

export interface EntryIntent {
  binding: CredentialBinding;
  credential: Credential;
  digest: Hex;
  signatureHash: Hex;
  calldataHash: Hex;
  preparedBlock: bigint;
}

export type ReceiptProof =
  | { outcome: "REVERTED" }
  | { outcome: "CONFIRMED"; redemptionLogIndex: number; admissionLogIndex: number };

function checkLog(l: Log, r: TransactionReceipt, expected: Address) {
  demand(
    equal(l.address, expected) &&
      equal(l.transactionHash, r.transactionHash) &&
      equal(l.blockHash, r.blockHash) &&
      l.blockNumber === r.blockNumber &&
      l.transactionIndex === r.transactionIndex &&
      Number.isSafeInteger(l.logIndex) &&
      l.logIndex! >= 0 &&
      !l.removed,
    "Admission log identity mismatch",
  );
}

// No signature bytes from the client at confirmation. Verify the signed data
// already on-chain against the hashes and exact credential that were prepared.
export function checkEntryInput(e: EntryIntent, input: Hex) {
  demand(
    equal(digestOf(e.binding, e.credential), e.digest) && equal(keccak256(input), e.calldataHash),
    "Admission calldata or digest mismatch",
  );
  let signature: Hex;
  try {
    const decoded = decodeFunctionData({ abi: admissionAbi, data: input });
    demand(decoded.functionName === "admit", "Not an entry transaction");
    signature = decoded.args[1];
  } catch {
    demand(false, "Invalid entry calldata");
  }
  demand(
    equal(keccak256(signature), e.signatureHash) &&
      equal(entryCall(e.binding, e.credential, signature).data, input),
    "Admission signature or calldata mismatch",
  );
}

export function checkAdmissionReceipt(
  e: EntryIntent,
  hash: Hex,
  tx: Transaction,
  r: TransactionReceipt,
  canonicalHash: Hex | null,
  timestamp: bigint,
  head: bigint,
): ReceiptProof {
  demand(
    equal(tx.hash, hash) &&
      equal(r.transactionHash, hash) &&
      equal(tx.from, e.credential.scanner) &&
      equal(r.from, e.credential.scanner) &&
      equal(tx.to, e.binding.controller) &&
      equal(r.to, e.binding.controller) &&
      tx.value === 0n &&
      (tx.chainId === undefined || tx.chainId === CHAIN_ID) &&
      tx.blockNumber === r.blockNumber &&
      equal(tx.blockHash, r.blockHash) &&
      equal(canonicalHash, r.blockHash) &&
      tx.transactionIndex === r.transactionIndex &&
      r.blockNumber > e.preparedBlock &&
      r.blockNumber <= head &&
      r.contractAddress === null &&
      r.gasUsed > 0n &&
      r.gasUsed <= tx.gas,
    "Admission transaction or receipt identity mismatch",
  );
  checkEntryInput(e, tx.input);
  if (r.status === "reverted") {
    demand(r.logs.length === 0, "Reverted admission unexpectedly has logs");
    return { outcome: "REVERTED" };
  }
  demand(
    r.status === "success" &&
      timestamp >= e.credential.issuedAt &&
      timestamp < e.credential.deadline &&
      r.logs.length === 2,
    "Admission receipt is not a successful entry within the credential window",
  );
  // Both entry and benefit operations emit exactly the expected ticket log and
  // controller log, with no transfer or unrelated successful state change.
  const ticketLog = r.logs[0],
    controllerLog = r.logs[1];
  checkLog(ticketLog, r, e.binding.ticket);
  checkLog(controllerLog, r, e.binding.controller);
  const c = e.credential;
  if (c.benefitBit === 0n) {
    const [entry] = parseEventLogs({abi: admissionEvents, eventName: "TicketRedeemed", logs: [ticketLog], strict: true});
    demand(entry && entry.args.tokenId === c.tokenId && equal(entry.args.holder, c.holder) &&
      equal(entry.args.credentialDigest, e.digest), "Entry log fields mismatch");
  } else {
    const [benefit] = parseEventLogs({abi: admissionEvents, eventName: "BenefitConsumed", logs: [ticketLog], strict: true});
    demand(benefit && benefit.args.tokenId === c.tokenId && benefit.args.benefitBit === c.benefitBit,
      "Benefit log fields mismatch");
  }
  const b = parseEventLogs({
    abi: admissionEvents,
    eventName: "AdmissionAccepted",
    logs: [controllerLog],
    strict: true,
  });
  demand(b.length === 1, "Missing or invalid admission logs");
  const accepted = b[0];
  demand(
    accepted.args.eventId === c.eventId &&
      accepted.args.tokenId === c.tokenId &&
      equal(accepted.args.scanner, c.scanner) &&
      equal(accepted.args.holder, c.holder) &&
      accepted.args.benefitBit === c.benefitBit &&
      equal(accepted.args.credentialDigest, e.digest) &&
      ticketLog.logIndex! < accepted.logIndex!,
    "Admission log fields or ordering mismatch",
  );
  return {
    outcome: "CONFIRMED",
    redemptionLogIndex: ticketLog.logIndex!,
    admissionLogIndex: accepted.logIndex!,
  };
}
