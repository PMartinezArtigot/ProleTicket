import { scanLogs } from "../blockchain/logRanges.js";
import type { Pool, PoolClient } from "pg";
import { getAddress, getAbiItem, keccak256, TransactionReceiptNotFoundError } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "../blockchain/client.js";
import { admissionAbi, challengeKey, digestOf } from "../blockchain/admissionCredentialPolicy.js";
import type { CredentialBinding, Credential } from "../blockchain/admissionCredentialPolicy.js";
import { admissionEvents, checkAdmissionReceipt } from "../blockchain/admissionReceiptPolicy.js";
import type { EntryIntent } from "../blockchain/admissionReceiptPolicy.js";
import { demand, equal } from "../blockchain/venueStaffPolicy.js";

type DB = Pool | PoolClient;
export interface IntentRow {
  challenge: Hex;
  event_uuid: string;
  benefit_bit: number;
  manager_deployment_uuid: string;
  event_id: string;
  controller_uuid: string;
  ticket_deployment_uuid: string;
  scanner_user_id: string;
  scanner_wallet: Address;
  assignment_uuid: string;
  issued_at_chain: string;
  deadline_chain: string;
  created_block_number: string;
  created_block_hash: Hex;
  expires_at: Date;
  primary_order_uuid: string;
  owner_user_id: string;
  owner_wallet: Address;
  owner_generation: string;
  token_id: string;
  credential_digest: Hex;
  signature_hash: Hex;
  calldata_hash: Hex;
  prepared_block_number: string;
  prepared_block_hash: Hex;
  controller_address: Address;
  ticket_address: Address;
  deployment_key: Hex;
}
export interface ReceiptRow {
  challenge: Hex;
  benefit_bit: number;
  controller_uuid: string;
  ticket_deployment_uuid: string;
  token_id: string;
  transaction_hash: Hex;
  receipt_block_number: string;
  receipt_block_hash: Hex;
  chain_timestamp: string;
  redemption_log_index: number;
  admission_log_index: number;
}
export async function recordAdmissionIntent(
  db: PoolClient,
  challenge: Hex,
  controllerUuid: string,
  ticketDeploymentUuid: string,
  tokenId: bigint,
  data: Hex,
  block: bigint,
  blockHash: Hex,
) {
  const hash = keccak256(data);
  await db.query(
    `INSERT INTO admission_redemption_intents(challenge,controller_uuid,ticket_deployment_uuid,token_id,calldata_hash,prepared_block_number,prepared_block_hash)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(challenge) DO NOTHING`,
    [challenge, controllerUuid, ticketDeploymentUuid, String(tokenId), hash, String(block), blockHash],
  );
  const row = (
    await db.query<{
      controller_uuid: string;
      ticket_deployment_uuid: string;
      token_id: string;
      calldata_hash: Hex;
      prepared_block_number: string;
      prepared_block_hash: Hex;
    }>("SELECT * FROM admission_redemption_intents WHERE challenge=$1", [challenge])
  ).rows[0];
  demand(
    row &&
      row.controller_uuid === controllerUuid &&
      row.ticket_deployment_uuid === ticketDeploymentUuid &&
      row.token_id === String(tokenId) &&
      equal(row.calldata_hash, hash) &&
      BigInt(row.prepared_block_number) <= block,
    "Existing admission intent differs",
  );
  demand(
    equal(
      (await publicClient.getBlock({ blockNumber: BigInt(row.prepared_block_number) })).hash,
      row.prepared_block_hash,
    ),
    "Admission intent is no longer canonical",
  );
  return { preparedBlock: row.prepared_block_number, preparedBlockHash: row.prepared_block_hash };
}

export async function readIntent(db: DB, challenge: Hex, lock = false) {
  return (
    await db.query<IntentRow>(
      `SELECT c.challenge,c.event_uuid,c.benefit_bit,c.manager_deployment_uuid,c.event_id::text,c.controller_uuid,c.ticket_deployment_uuid,
 c.scanner_user_id,c.scanner_wallet,c.assignment_uuid,c.issued_at_chain::text,c.deadline_chain::text,c.created_block_number::text,c.created_block_hash,c.expires_at,
 cl.primary_order_uuid,cl.owner_user_id,cl.owner_wallet,cl.owner_generation::text,cl.token_id::text,cl.credential_digest,
 a.signature_hash,i.calldata_hash,i.prepared_block_number::text,i.prepared_block_hash,
 d.contract_address AS controller_address,d.ticket_address,d.deployment_key
 FROM admission_redemption_intents i JOIN admission_challenges c ON c.challenge=i.challenge
 JOIN admission_credential_claims cl ON cl.challenge=i.challenge
 JOIN admission_credential_authorizations a ON a.challenge=i.challenge
 JOIN admission_controllers d ON d.id=c.controller_uuid AND d.ticket_deployment_uuid=c.ticket_deployment_uuid
 WHERE i.challenge=$1${lock ? " FOR UPDATE OF i" : ""}`,
      [challenge],
    )
  ).rows[0];
}
export async function readReceipt(db: DB, challenge: Hex) {
  return (
    await db.query<ReceiptRow>("SELECT * FROM admission_redemption_receipts WHERE challenge=$1", [challenge])
  ).rows[0];
}
export function intentEvidence(row: IntentRow): EntryIntent {
  const binding: CredentialBinding = {
    controller: getAddress(row.controller_address),
    ticket: getAddress(row.ticket_address),
    deploymentKey: row.deployment_key,
  };
  const credential: Credential = {
    eventId: BigInt(row.event_id),
    tokenId: BigInt(row.token_id),
    holder: getAddress(row.owner_wallet),
    scanner: getAddress(row.scanner_wallet),
    challenge: row.challenge,
    benefitBit: BigInt(row.benefit_bit),
    issuedAt: BigInt(row.issued_at_chain),
    deadline: BigInt(row.deadline_chain),
  };
  demand(equal(digestOf(binding, credential), row.credential_digest), "Prepared admission digest mismatch");
  return {
    binding,
    credential,
    digest: row.credential_digest,
    signatureHash: row.signature_hash,
    calldataHash: row.calldata_hash,
    preparedBlock: BigInt(row.prepared_block_number),
  };
}
export async function checkIntentBlocks(row: IntentRow, head: bigint) {
  const created = BigInt(row.created_block_number),
    prepared = BigInt(row.prepared_block_number);
  demand(
    created > 0n && created <= prepared && prepared <= head,
    "Admission preparation block outside current chain",
  );
  const [c, p] = await Promise.all([
    publicClient.getBlock({ blockNumber: created }),
    publicClient.getBlock({ blockNumber: prepared }),
  ]);
  demand(
    equal(c.hash, row.created_block_hash) && equal(p.hash, row.prepared_block_hash),
    "Admission preparation is no longer canonical",
  );
}
export async function discoverAdmissionHash(e: EntryIntent, head: bigint) {
  if (head <= e.preparedBlock) return undefined;
  demand(
    head - e.preparedBlock <= 50000n,
    "Recovery range is too large; provide the original transaction hash",
  );
  const c = e.credential;
  const logs = await scanLogs("admission:"+e.binding.controller+":"+c.eventId+":"+c.tokenId+":"+c.scanner,e.preparedBlock + 1n,head,(fromBlock,toBlock,client)=>client.getLogs({
    address: e.binding.controller,
    event: getAbiItem({ abi: admissionEvents, name: "AdmissionAccepted" }),
    args: { eventId: c.eventId, tokenId: c.tokenId, scanner: c.scanner },
    fromBlock,
    toBlock,
    strict: true,
  }));
  const matches = logs.filter(
    (l) =>
      equal(l.args.credentialDigest, e.digest) &&
      equal(l.args.holder, c.holder) &&
      l.args.benefitBit === c.benefitBit &&
      !l.removed,
  );
  demand(matches.length <= 1, "Ambiguous admission logs");
  return matches[0]?.transactionHash ?? undefined;
}
export async function readMinedAdmission(e: EntryIntent, hash: Hex, head: bigint) {
  let receipt;
  try {
    receipt = await publicClient.getTransactionReceipt({ hash });
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return null;
    throw error;
  }
  demand(receipt.blockNumber <= head, "Admission mined after verification snapshot; refresh");
  const [tx, block] = await Promise.all([
    publicClient.getTransaction({ hash }),
    publicClient.getBlock({ blockNumber: receipt.blockNumber }),
  ]);
  const proof = checkAdmissionReceipt(e, hash, tx, receipt, block.hash, block.timestamp, head);
  return {
    proof,
    hash,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    timestamp: block.timestamp,
  };
}
export function matchReceipt(
  row: ReceiptRow,
  intent: IntentRow,
  chain: NonNullable<Awaited<ReturnType<typeof readMinedAdmission>>>,
) {
  demand(
    chain.proof.outcome === "CONFIRMED" &&
      row.challenge === intent.challenge &&
      row.benefit_bit === intent.benefit_bit &&
      row.controller_uuid === intent.controller_uuid &&
      row.ticket_deployment_uuid === intent.ticket_deployment_uuid &&
      row.token_id === intent.token_id &&
      equal(row.transaction_hash, chain.hash) &&
      row.receipt_block_number === String(chain.blockNumber) &&
      equal(row.receipt_block_hash, chain.blockHash) &&
      row.chain_timestamp === String(chain.timestamp) &&
      row.redemption_log_index === chain.proof.redemptionLogIndex &&
      row.admission_log_index === chain.proof.admissionLogIndex,
    "Stored admission receipt differs from canonical evidence",
  );
}
export async function assertConsumed(e: EntryIntent, number: bigint) {
  demand(
    await publicClient.readContract({
      address: e.binding.controller,
      abi: admissionAbi,
      functionName: "usedChallenges",
      args: [challengeKey(e.credential)],
      blockNumber: number,
    }),
    "Admission challenge is not consumed on chain",
  );
}

// My Tickets calls this only after proving current native ownership and the full issuance/resale history.
// Never present a stale or unrecorded redemption as an SQL-confirmed admission.
export async function ticketAdmissionStatus(
  pool: Pool,
  identity: {
    orderId: string;
    ownerUserId: string;
    ownerWallet: Address;
    generation: string;
    ticketDeploymentUuid: string;
    tokenId: string;
    ticketAddress: Address;
    redeemed: boolean;
    head: bigint;
  },
) {
  if (!identity.redeemed) return null;
  const pending = { status: "AWAITING_RECONCILIATION" as const };
  const receipt = (
    await pool.query<ReceiptRow>(
      `SELECT r.* FROM admission_redemption_receipts r JOIN admission_credential_claims cl ON cl.challenge=r.challenge
 WHERE r.benefit_bit=0 AND r.ticket_deployment_uuid=$1 AND r.token_id=$2 AND cl.primary_order_uuid=$3 AND cl.owner_user_id=$4 AND cl.owner_wallet=$5 AND cl.owner_generation=$6`,
      [
        identity.ticketDeploymentUuid,
        identity.tokenId,
        identity.orderId,
        identity.ownerUserId,
        identity.ownerWallet.toLowerCase(),
        identity.generation,
      ],
    )
  ).rows[0];
  if (!receipt) return pending;
  const row = await readIntent(pool, receipt.challenge);
  demand(
    row && equal(row.ticket_address, identity.ticketAddress),
    "Stored admission ticket identity mismatch",
  );
  const e = intentEvidence(row);
  // A chain reset is already caught by the ticket registry. Also avoid displaying
  // a historical fork receipt as confirmed if the block has changed.
  if (BigInt(receipt.receipt_block_number) > identity.head) return pending;
  const canonical = await publicClient.getBlock({ blockNumber: BigInt(receipt.receipt_block_number) });
  if (!equal(canonical.hash, receipt.receipt_block_hash)) return pending;
  await checkIntentBlocks(row, identity.head);
  const mined = await readMinedAdmission(e, receipt.transaction_hash, identity.head);
  if (!mined) return pending;
  matchReceipt(receipt, row, mined);
  await assertConsumed(e, identity.head);
  return {
    status: "CONFIRMED" as const,
    transactionHash: receipt.transaction_hash,
    blockNumber: receipt.receipt_block_number,
    admittedAt: receipt.chain_timestamp,
  };
}
