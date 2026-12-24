import { getOperationalGasPrice, estimateOperationalGas } from "./gasPricing.js";
import { sendSignedTransaction } from "./broadcast.js";
import { currentSnapshot } from "./client.js";
import { CHAIN_ID, network } from "./network.js";
import type { Pool, PoolClient } from "pg";
import { keccak256, parseAbi, TransactionReceiptNotFoundError } from "viem";
import type { Address, Hex, TransactionSerializedLegacy } from "viem";
import type { privateKeyToAccount } from "viem/accounts";
import { publicClient } from "./client.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import { RELAYER } from "./resaleDeployments.js";
import type { verifiedResaleRegistry } from "./resaleDeploymentRegistry.js";
import { equalHex, resaleIntentAbi } from "./resaleIntents.js";
import {
  requireListing,
  listingRecoveryAction,
} from "./resaleListingPolicy.js";
import type { SignedListingEvidence } from "./resaleListingPolicy.js";
import { ticketAbi } from "./ticketAdapter.js";
import {
  verifyCancellationListing,
  assertCheckoutHead,
} from "../services/publicResaleCatalogue.js";
import { quoteHash, settlementFee } from "../services/resaleCheckoutPolicy.js";
import {
  CANCELLATION_GAS_BUDGET,
  cancellationGas,
} from "../services/resaleCancellationPolicy.js";
import {
  cancelCall,
  checkCancellationBytes,
  checkCancellationConsent,
  checkCancellationReceipt,
} from "./resaleCancellationPolicy.js";
import type { CancellationEvidence } from "./resaleCancellationPolicy.js";

type Registry = Awaited<ReturnType<typeof verifiedResaleRegistry>>;
type Account = ReturnType<typeof privateKeyToAccount>;
export interface CancellationAttempt extends SignedListingEvidence {
  id: string;
  listing_uuid: string;
  reservation_uuid: string | null;
  deployment_id: string;
  operation: string;
  eth_eur_minor: string;
}
interface Job {
  id: string;
  listing_uuid: string;
  marketplace_uuid: string;
  seller_user_id: string;
  seller_wallet: Address;
  actor_user_id: string;
  actor_wallet: Address;
  token_id: string;
  listing_hash: Hex;
  listing_nonce: string;
  listing_price: string;
  listing_block: string;
  listing_block_hash: Hex;
  quote_id: string;
  quote_hash: Hex;
  price_minor: string;
  gas_units: string;
  gas_price_wei: string;
  eth_eur_minor: string;
  buffer_bps: number;
  admin_minor: string;
  listing_allocation_minor: string;
  gas_fee_minor: string;
  total_minor: string;
  amount_minor: string;
  quote_block: string;
  quote_block_hash: Hex;
  intent_nonce: string;
  deadline: string;
  intent_hash: Hex;
  signature: Hex;
  live: boolean;
  active: boolean;
}
async function load(db: PoolClient, id: string) {
  const j = (
    await db.query<Job>(
      `SELECT r.id,r.listing_uuid,l.marketplace_uuid,l.seller_user_id,l.seller_wallet,
  r.actor_user_id,r.actor_wallet,l.token_id::text,l.listing_hash,l.intent_nonce::text AS listing_nonce,l.price_minor::text AS listing_price,
  a.receipt_block_number::text AS listing_block,a.receipt_block_hash AS listing_block_hash,
  q.id AS quote_id,q.quote_hash,q.price_minor::text,q.gas_units::text,q.gas_price_wei::text,q.eth_eur_minor::text,q.buffer_bps,
  q.admin_minor::text,q.listing_allocation_minor::text,q.gas_fee_minor::text,q.total_minor::text,p.amount_minor::text,
  q.block_number::text AS quote_block,q.block_hash AS quote_block_hash,c.intent_nonce::text,
  extract(epoch FROM c.signature_deadline)::bigint::text AS deadline,c.intent_hash,c.signature,
  least(r.expires_at,l.expires_at,c.signature_deadline)>clock_timestamp()+interval '5 seconds' AS live,
  resale_active_customer(r.actor_user_id,r.actor_wallet) AS active
  FROM resale_reservations r JOIN resale_listings l ON l.id=r.listing_uuid
  JOIN resale_mock_payments p ON p.reservation_uuid=r.id AND p.decision='CAPTURED'
  JOIN resale_fee_quotes q ON q.id=p.quote_uuid AND q.reservation_uuid=r.id
  JOIN resale_cancellations c ON c.reservation_uuid=r.id AND c.quote_uuid=q.id
  JOIN resale_transaction_attempts a ON a.listing_uuid=l.id AND a.operation='LIST' AND a.status='CONFIRMED'
  WHERE r.id=$1 AND r.kind='CANCEL' AND r.status='CAPTURED' AND l.status='ACTIVE' AND p.created_at<=q.expires_at
  AND p.created_at<c.signature_deadline AND c.signature_deadline<=q.expires_at`,
      [id],
    )
  ).rows[0];
  requireListing(
    j &&
      j.actor_user_id === j.seller_user_id &&
      equalHex(j.actor_wallet, j.seller_wallet) &&
      BigInt(j.intent_nonce) === BigInt(j.listing_nonce) + 1n &&
      equalHex(j.quote_hash, quoteHash(j.quote_id)) &&
      j.price_minor === "0" &&
      j.admin_minor === "0" &&
      j.listing_allocation_minor === "0" &&
      BigInt(j.gas_units) === CANCELLATION_GAS_BUDGET &&
      j.total_minor === j.amount_minor &&
      j.total_minor === j.gas_fee_minor &&
      BigInt(j.gas_fee_minor) ===
        settlementFee(
          BigInt(j.gas_units),
          BigInt(j.gas_price_wei),
          BigInt(j.eth_eur_minor),
          BigInt(j.buffer_bps),
        ),
    "Captured cancellation or quote mismatch",
  );
  return j;
}
function evidence(v: Registry, j: Job): CancellationEvidence {
  const m = v.markets.find((m) => m.id === j.marketplace_uuid);
  requireListing(m, "Cancellation outside current deployment");
  return {
    binding: {
      chainId: m.chain_id,
      marketplace: m.contract_address,
      ticket: m.ticket_address,
      deploymentKey: m.deployment_key,
    },
    variant: m.variant,
    seller: j.seller_wallet,
    intent: {
      listingId: j.listing_hash,
      quoteId: j.quote_hash,
      nonce: BigInt(j.intent_nonce),
      deadline: BigInt(j.deadline),
    },
    signature: j.signature,
    digest: j.intent_hash,
    tokenId: BigInt(j.token_id),
    priceMinor: BigInt(j.listing_price),
    quoteBlock: BigInt(j.quote_block),
    listingBlock: BigInt(j.listing_block),
  };
}
async function canonical(v: Registry, j: Job, e: CancellationEvidence) {
  const m = v.markets.find((m) => m.id === j.marketplace_uuid)!;
  requireListing(
    e.listingBlock >= BigInt(m.deployment_block_number) &&
      e.quoteBlock >= e.listingBlock &&
      e.quoteBlock <= v.parent.versions.v2.blockNumber,
    "Invalid cancellation block ordering",
  );
  const [q, l] = await Promise.all([
    publicClient.getBlock({ blockNumber: e.quoteBlock }),
    publicClient.getBlock({ blockNumber: e.listingBlock }),
  ]);
  requireListing(
    equalHex(q.hash, j.quote_block_hash) &&
      equalHex(l.hash, j.listing_block_hash),
    "Cancellation proof block no longer canonical",
  );
}
async function current(v: Registry) {
  await assertVersionSnapshots(v.parent.versions);
  const h = await currentSnapshot(v.parent.versions.v2.blockNumber, v.parent.versions.v2.blockHash);
  return h.timestamp;
}
async function liveProof(
  pool: Pool,
  db: PoolClient,
  v: Registry,
  j: Job,
  e: CancellationEvidence,
) {
  requireListing(j.live && j.active, "Cancellation expired or seller inactive");
  const p = await verifyCancellationListing(pool, j.listing_uuid, j.id, true, v);
  requireListing(
    p &&
      p.market.id === j.marketplace_uuid &&
      equalHex(p.listingHash, j.listing_hash) &&
      p.tokenId === j.token_id &&
      p.intentNonce === j.listing_nonce &&
      p.listingBlock === e.listingBlock &&
      p.sellerUserId === j.seller_user_id &&
      equalHex(p.sellerWallet, j.seller_wallet) &&
      p.blockNumber === v.parent.versions.v2.blockNumber &&
      equalHex(p.blockHash, v.parent.versions.v2.blockHash),
    "Captured cancellation proof changed",
  );
  const o = {
    address: e.binding.marketplace,
    abi: resaleIntentAbi,
    blockNumber: p.blockNumber,
  } as const;
  const [nonce, used, digest] = await Promise.all([
    publicClient.readContract({
      ...o,
      functionName: "nonces",
      args: [e.tokenId],
    }),
    publicClient.readContract({
      ...o,
      functionName: "usedCancellationQuotes",
      args: [e.intent.quoteId],
    }),
    publicClient.readContract({
      ...o,
      functionName: "cancellationDigest",
      args: [e.intent],
    }),
  ]);
  requireListing(
    nonce === e.intent.nonce && !used && equalHex(digest, e.digest),
    "Cancellation nonce, quote or digest changed",
  );
  await assertCheckoutHead(p, db);
  requireListing(
    (await current(v)) + 5n < e.intent.deadline,
    "Chain clock too close to consent deadline",
  );
  return p;
}
async function nonces(account: Account) {
  return Promise.all([
    publicClient.getTransactionCount({
      address: account.address,
      blockTag: "latest",
    }),
    publicClient.getTransactionCount({
      address: account.address,
      blockTag: "pending",
    }),
  ]);
}
export async function prepareCancellationAttempt(
  pool: Pool,
  db: PoolClient,
  v: Registry,
  account: Account,
  id: string,
) {
  requireListing(equalHex(account.address, RELAYER), "Wrong relayer");
  const j = await load(db, id),
    e = evidence(v, j),
    call = cancelCall(e);
  await checkCancellationConsent(e);
  await canonical(v, j, e);
  const p = await liveProof(pool, db, v, j, e);
  const [[nonce, pending], estimate, gasPrice, balance] = await Promise.all([
    nonces(account),
    estimateOperationalGas({
      account: account.address,
      to: call.to,
      data: call.data,
      value: 0n,
    }),
    getOperationalGasPrice(),
    publicClient.getBalance({ address: account.address }),
  ]);
  const gas = cancellationGas(
    estimate,
    gasPrice,
    BigInt(j.eth_eur_minor),
    BigInt(j.gas_fee_minor),
  );
  requireListing(
    nonce === pending &&
      gas <= CANCELLATION_GAS_BUDGET &&
      (!network.testnet || gas * gasPrice <= 20_000_000_000_000_000n) && balance >= gas * gasPrice,
    "Cancellation nonce or gas funding unavailable",
  );
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SELECT resale_lock_hold($1)", [id]);
    const locked = await load(db, id);
    requireListing(
      locked.live &&
        locked.active &&
        locked.intent_hash === j.intent_hash &&
        locked.quote_id === j.quote_id,
      "Cancellation changed",
    );
    requireListing(
      !(
        await db.query(
          "SELECT 1 FROM resale_transaction_attempts WHERE reservation_uuid=$1 OR (deployment_id=$2 AND signer=$3 AND (status='SIGNED' OR nonce>=$4))",
          [id, v.manifest.deploymentId, RELAYER.toLowerCase(), nonce],
        )
      ).rowCount,
      "Cancellation attempt or nonce already recorded",
    );
    await assertCheckoutHead(p, db);
    await current(v);
    const raw = await account.signTransaction({
      type: "legacy",
      chainId: CHAIN_ID,
      nonce,
      to: call.to,
      data: call.data,
      value: 0n,
      gas,
      gasPrice,
    });
    const a: SignedListingEvidence = {
      signer: account.address,
      nonce: String(nonce),
      transaction_hash: keccak256(raw),
      signed_transaction: raw as TransactionSerializedLegacy,
      gas_limit: String(gas),
      gas_price_wei: String(gasPrice),
    };
    await checkCancellationBytes(e, a);
    await db.query(
      `INSERT INTO resale_transaction_attempts(listing_uuid,reservation_uuid,deployment_id,operation,signer,nonce,transaction_hash,signed_transaction,gas_limit,gas_price_wei,eth_eur_minor)
       VALUES($1,$2,$3,'CANCEL',$4,$5,$6,$7,$8,$9,$10)`,
      [
        j.listing_uuid,
        id,
        v.manifest.deploymentId,
        account.address.toLowerCase(),
        a.nonce,
        a.transaction_hash,
        a.signed_transaction,
        a.gas_limit,
        a.gas_price_wei,
        j.eth_eur_minor,
      ],
    );
    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
  console.log(`[Resale cancellation] ${id}: signed attempt committed`);
}
const native721 = parseAbi([
  "function ownerOf(uint256) view returns (address)",
]);
const native1155 = parseAbi([
  "function balanceOf(address,uint256) view returns (uint256)",
]);
export async function verifyCancelled(
  e: CancellationEvidence,
  blockNumber: bigint,
) {
  const o = {
    address: e.binding.marketplace,
    abi: resaleIntentAbi,
    blockNumber,
  } as const;
  const [listing, used, nonce, holder] = await Promise.all([
    publicClient.readContract({
      ...o,
      functionName: "getListing",
      args: [e.intent.listingId],
    }),
    publicClient.readContract({
      ...o,
      functionName: "usedCancellationQuotes",
      args: [e.intent.quoteId],
    }),
    publicClient.readContract({
      ...o,
      functionName: "nonces",
      args: [e.tokenId],
    }),
    publicClient.readContract({
      address: e.binding.ticket,
      abi: ticketAbi,
      blockNumber,
      functionName: "holderOfTicket",
      args: [e.tokenId],
    }),
  ]);
  requireListing(
    listing.status === 2 &&
      listing.tokenId === e.tokenId &&
      listing.priceMinor === e.priceMinor &&
      equalHex(listing.seller, e.seller) &&
      used &&
      nonce === e.intent.nonce + 1n &&
      equalHex(holder, e.seller),
    "Historical cancellation state mismatch",
  );
  if (e.variant === "ERC721")
    requireListing(
      equalHex(
        await publicClient.readContract({
          address: e.binding.ticket,
          abi: native721,
          blockNumber,
          functionName: "ownerOf",
          args: [e.tokenId],
        }),
        e.seller,
      ),
      "ERC721 holder changed",
    );
  else
    requireListing(
      (await publicClient.readContract({
        address: e.binding.ticket,
        abi: native1155,
        blockNumber,
        functionName: "balanceOf",
        args: [e.seller, e.tokenId],
      })) === 1n,
      "ERC1155 holder changed",
    );
}
export async function recoverCancellationAttempt(
  pool: Pool,
  db: PoolClient,
  v: Registry,
  account: Account,
  a: CancellationAttempt,
) {
  requireListing(
    a.operation === "CANCEL" &&
      a.deployment_id === v.manifest.deploymentId &&
      a.reservation_uuid &&
      equalHex(account.address, RELAYER),
    "Unexpected cancellation attempt",
  );
  const j = await load(db, a.reservation_uuid),
    e = evidence(v, j);
  requireListing(
    j.listing_uuid === a.listing_uuid &&
      a.eth_eur_minor === j.eth_eur_minor &&
      settlementFee(
        BigInt(a.gas_limit),
        BigInt(a.gas_price_wei),
        BigInt(a.eth_eur_minor),
        0n,
      ) <= BigInt(j.gas_fee_minor),
    "Signed attempt exceeds captured fee",
  );
  await canonical(v, j, e);
  await checkCancellationBytes(e, a);
  const receipt = await publicClient
    .getTransactionReceipt({ hash: a.transaction_hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    });
  if (!receipt) {
    const [latest, pending] = await nonces(account);
    if (
      listingRecoveryAction(latest, pending, Number(a.nonce)) !== "REBROADCAST"
    )
      return;
    const time = await current(v);
    // Expired bytes are replayable only once the chain clock itself guarantees
    // InvalidTime. A verified revert then releases the hold and reverses payment.
    if (time < e.intent.deadline) {
      if (!j.active || !j.live) return;
      await liveProof(pool, db, v, j, e);
    }
    await current(v);
    const hash = await sendSignedTransaction({
      serializedTransaction: a.signed_transaction,
    });
    requireListing(
      equalHex(hash, a.transaction_hash),
      "Unexpected broadcaster hash",
    );
    return;
  }
  if (receipt.blockNumber > v.parent.versions.v2.blockNumber) return;
  const tx = await publicClient.getTransaction({ hash: a.transaction_hash }),
    block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
  const result = checkCancellationReceipt(e, a, tx, receipt, block.hash);
  if (result.outcome === "CONFIRMED")
    await verifyCancelled(e, receipt.blockNumber);
  await assertVersionSnapshots(v.parent.versions);
  requireListing(
    equalHex(
      (await publicClient.getBlock({ blockNumber: receipt.blockNumber })).hash,
      receipt.blockHash,
    ),
    "Cancellation receipt no longer canonical",
  );
  await db.query(
    "SELECT finalize_resale_attempt($1,$2,$3,$4,$5,$6,$7,$8,NULL)",
    [
      a.id,
      a.transaction_hash,
      result.outcome,
      String(receipt.blockNumber),
      receipt.blockHash,
      String(receipt.gasUsed),
      String(receipt.effectiveGasPrice),
      result.logIndex,
    ],
  );
  console.log(
    `[Resale cancellation] ${j.id}: ${result.outcome}; actual gas accounted`,
  );
}
