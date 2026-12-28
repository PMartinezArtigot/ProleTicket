import { getOperationalGasPrice, estimateOperationalGas } from "./gasPricing.js";
import { sendSignedTransaction } from "./broadcast.js";
import { CHAIN_ID, isWorkerEnvironment, requireBroadcast, network, safeNetworkError } from "./network.js";
import { currentSnapshot } from "./client.js";
import { describeListingPreflightError } from "./resaleListingDiagnostics.js";
import type { Pool, PoolClient } from "pg";
import { keccak256, TransactionReceiptNotFoundError } from "viem";
import type { Address, Hex, TransactionSerializedLegacy } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  assertMiningMode,
  publicClient,
  verifyBlockchainConnection,
} from "./client.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import { RELAYER } from "./resaleDeployments.js";
import { verifiedResaleRegistry } from "./resaleDeploymentRegistry.js";
import type { RegisteredMarket } from "./resaleDeploymentRegistry.js";
import { equalHex } from "./resaleIntents.js";
import { reconcileExpiredResaleListings } from "./resaleExpiry.js";
import { verifyPendingListingAuthorization } from "../services/resaleAuthorization.js";
import {
  bufferedListingGas,
  checkListingReceipt,
  listingRecoveryAction,
  listingTransaction,
  MAX_GAS_PRICE,
  requireListing,
} from "./resaleListingPolicy.js";
import type {
  ListingEvidence,
  SignedListingEvidence,
} from "./resaleListingPolicy.js";

import {
  prepareCancellationAttempt,
  recoverCancellationAttempt,
} from "./resaleCancellationRelayer.js";

type Registry = Awaited<ReturnType<typeof verifiedResaleRegistry>>;
type Account = ReturnType<typeof privateKeyToAccount>;
interface Listing {
  id: string;
  marketplace_uuid: string;
  primary_order_uuid: string;
  token_id: string;
  owner_generation: string;
  seller_user_id: string;
  seller_wallet: Address;
  listing_hash: Hex;
  price_minor: string;
  intent_nonce: string;
  signature: Hex;
  deadline: string;
  expires: string;
  verified_block_number: string;
  verified_block_hash: Hex;
  status: string;
}
interface Attempt extends SignedListingEvidence {
  id: string;
  listing_uuid: string;
  deployment_id: string;
  operation: string;
  reservation_uuid: string | null;
  eth_eur_minor: string;
}
const fields = `l.*,extract(epoch FROM l.signature_deadline)::bigint::text AS deadline,
  extract(epoch FROM l.expires_at)::bigint::text AS expires`;
const lower = <T extends string>(x: T) => x.toLowerCase() as T;
export function listingConfig(env: NodeJS.ProcessEnv = process.env) {
  requireBroadcast();
  requireListing(
    isWorkerEnvironment(env) &&
    env.NODE_ENV === "development" &&
      env.MOCK_PAYMENTS_ONLY === "true" &&
      env.RESALE_LISTING_RELAYER_ENABLED === "true" &&
      env.PGHOST === "127.0.0.1" &&
      env.PGDATABASE === network.database &&
      !env.PGSERVICE,
    "Explicit local development opt-in required",
  );
  const key = env.RESALE_RELAYER_PRIVATE_KEY,
    rate = env.MOCK_ETH_EUR_MINOR;
  requireListing(
    key && /^0x[0-9a-fA-F]{64}$/.test(key),
    "Dedicated local key required",
  );
  requireListing(
    rate && /^[1-9][0-9]{0,8}$/.test(rate) && BigInt(rate) <= 100_000_000n,
    "Invalid mock ETH/EUR rate",
  );
  const account = privateKeyToAccount(key as Hex);
  requireListing(
    equalHex(account.address, RELAYER),
    network.testnet ? "Dedicated listing relayer key/address mismatch" : "Only dedicated Hardhat #6 is supported",
  );
  return { account, rate: BigInt(rate) };
}
export const assertListingNetwork = assertMiningMode;
function marketFor(v: Registry, l: Listing) {
  const market = v.markets.find((m) => m.id === l.marketplace_uuid);
  requireListing(market, "Listing outside current deployment");
  return market;
}
function evidence(l: Listing, m: RegisteredMarket): ListingEvidence {
  return {
    binding: {
      chainId: m.chain_id,
      marketplace: m.contract_address,
      ticket: m.ticket_address,
      deploymentKey: m.deployment_key,
    },
    intent: {
      seller: l.seller_wallet,
      tokenId: BigInt(l.token_id),
      priceMinor: BigInt(l.price_minor),
      expiresAt: BigInt(l.expires),
      nonce: BigInt(l.intent_nonce),
      deadline: BigInt(l.deadline),
    },
    signature: l.signature,
    listingHash: l.listing_hash,
  };
}
async function load(db: PoolClient, id: string, lock = false) {
  const l = (
    await db.query<Listing>(
      `SELECT ${fields} FROM resale_listings l WHERE l.id=$1${lock ? " FOR UPDATE" : ""}`,
      [id],
    )
  ).rows[0];
  requireListing(l && l.status === "PENDING", "Pending listing unavailable");
  return l;
}
async function active(db: PoolClient, l: Listing) {
  requireListing(
    (
      await db.query<{ active: boolean }>(
        "SELECT resale_active_customer($1,$2) AS active",
        [l.seller_user_id, l.seller_wallet],
      )
    ).rows[0]?.active,
    "Seller suspended or no longer active",
  );
}
async function originalBlock(v: Registry, l: Listing, m: RegisteredMarket) {
  const number = BigInt(l.verified_block_number);
  requireListing(
    number >= BigInt(m.deployment_block_number) &&
      number <= v.parent.versions.v2.blockNumber &&
      equalHex(
        (await publicClient.getBlock({ blockNumber: number })).hash,
        l.verified_block_hash,
      ),
    "Listing verification block no longer canonical",
  );
}
async function current(v: Registry) {
  await assertVersionSnapshots(v.parent.versions);
  const head = await currentSnapshot(v.parent.versions.v2.blockNumber, v.parent.versions.v2.blockHash);
  return head.timestamp;
}
async function noncePair(account: Account) {
  return Promise.all(
    ["latest", "pending"].map((blockTag) =>
      publicClient.getTransactionCount({
        address: account.address,
        blockTag: blockTag as "latest" | "pending",
      }),
    ),
  );
}
async function prepare(
  pool: Pool,
  db: PoolClient,
  v: Registry,
  account: Account,
  rate: bigint,
  id: string,
  trace: (stage: string) => void,
) {
  trace("pending listing and marketplace binding");
  const l = await load(db, id),
    m = marketFor(v, l),
    e = evidence(l, m);
  trace("original authorization block canonicality");
  await originalBlock(v, l, m);
  const proof = await verifyPendingListingAuthorization(
    pool,
    {
      userId: l.seller_user_id,
      address: l.seller_wallet,
      chainId: CHAIN_ID,
      roles: ["CUSTOMER"],
    },
    {
      primaryOrderId: l.primary_order_uuid,
      marketplaceId: m.id,
      deploymentKey: m.deployment_key,
      priceMinor: l.price_minor,
      expiresAt: l.expires,
      nonce: l.intent_nonce,
      deadline: l.deadline,
      signature: l.signature,
    },
    id,
    v,
    trace,
  );
  trace("authorization evidence and snapshot equality");
  requireListing(
    equalHex(proof.digest, l.listing_hash) &&
      proof.tokenId === l.token_id &&
      proof.ownerGeneration === l.owner_generation &&
      BigInt(proof.verifiedBlock) === v.parent.versions.v2.blockNumber &&
      equalHex(proof.verifiedBlockHash, v.parent.versions.v2.blockHash),
    "Pending authorization evidence changed",
  );
  const call = proof.call;
  trace("relayer nonce, gas estimate, gas price and balance");
  const [nonces, estimate, gasPrice, balance] = await Promise.all([
    noncePair(account),
    estimateOperationalGas({
      account: account.address,
      to: call.to,
      data: call.data,
      value: 0n,
    }),
    getOperationalGasPrice(),
    publicClient.getBalance({ address: account.address }),
  ]);
  const [nonce, pending] = nonces,
    gas = bufferedListingGas(estimate);
  requireListing(
    nonce === pending &&
      gasPrice > 0n &&
      gasPrice <= MAX_GAS_PRICE &&
      (!network.testnet || gas * gasPrice <= 20_000_000_000_000_000n) && balance >= gas * gasPrice,
    "Relayer nonce or gas funding unavailable",
  );
  trace("locked database preconditions");
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL lock_timeout='5s'");
    await load(db, id, true);
    await active(db, l);
    requireListing(
      !(
        await db.query(
          "SELECT 1 FROM resale_transaction_attempts WHERE listing_uuid=$1 OR (deployment_id=$2 AND signer=$3 AND (status='SIGNED' OR nonce>=$4))",
          [id, m.deployment_id, lower(account.address), nonce],
        )
      ).rowCount,
      "Relayer attempt or nonce already recorded",
    );
    trace("final canonical snapshot");
    await current(v);
    trace("transaction signing and signed evidence validation");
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
    await listingTransaction(e, a);
    trace("durable attempt insert and commit");
    await db.query(
      `INSERT INTO resale_transaction_attempts(listing_uuid,deployment_id,operation,signer,nonce,transaction_hash,signed_transaction,gas_limit,gas_price_wei,eth_eur_minor)
      VALUES($1,$2,'LIST',$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        m.deployment_id,
        lower(a.signer),
        a.nonce,
        a.transaction_hash,
        a.signed_transaction,
        a.gas_limit,
        a.gas_price_wei,
        String(rate),
      ],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  console.log(`[Resale listing] ${id}: signed attempt committed`);
}
async function recover(
  db: PoolClient,
  v: Registry,
  account: Account,
  a: Attempt,
) {
  requireListing(
    a.operation === "LIST" && a.deployment_id === v.manifest.deploymentId,
    "Another operation owns the relayer nonce",
  );
  const l = await load(db, a.listing_uuid),
    m = marketFor(v, l),
    e = evidence(l, m);
  await originalBlock(v, l, m);
  await listingTransaction(e, a);
  const receipt = await publicClient
    .getTransactionReceipt({ hash: a.transaction_hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    });
  if (!receipt) {
    const [latest, pending] = await noncePair(account);
    if (
      listingRecoveryAction(latest, pending, Number(a.nonce)) !== "REBROADCAST"
    ) {
      console.log(
        `[Resale listing] ${l.id}: unresolved nonce; awaiting receipt or review`,
      );
      return;
    }
    await active(db, l);
    const chainTime = await current(v);
    const wall = (
      await db.query<{ seconds: string }>(
        "SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS seconds",
      )
    ).rows[0];
    if (
      BigInt(wall.seconds) >= e.intent.deadline &&
      chainTime <= e.intent.deadline
    ) {
      console.log(
        `[Resale listing] ${l.id}: expired authorization; waiting for chain clock before replay`,
      );
      return;
    }
    // Already committed signed bytes. Replaying only these bytes is safe even if a previous
    // broadcast acknowledgement was lost. An expired authorization can revert and consume gas.
    const hash = await sendSignedTransaction({
      serializedTransaction: a.signed_transaction,
    });
    requireListing(
      equalHex(hash, a.transaction_hash),
      "Unexpected broadcaster hash",
    );
    console.log(`[Resale listing] ${l.id}: broadcast ${hash}`);
    return;
  }
  if (receipt.blockNumber > v.parent.versions.v2.blockNumber) return;
  const tx = await publicClient.getTransaction({ hash: a.transaction_hash });
  const canonical = await publicClient.getBlock({
    blockNumber: receipt.blockNumber,
  });
  const result = checkListingReceipt(
    e,
    a,
    tx,
    receipt,
    canonical.hash,
    BigInt(l.verified_block_number),
  );
  await assertVersionSnapshots(v.parent.versions);
  requireListing(
    equalHex(
      (await publicClient.getBlock({ blockNumber: receipt.blockNumber })).hash,
      receipt.blockHash,
    ),
    "Receipt canonicality changed",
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
    `[Resale listing] ${l.id}: ${result.outcome}; actual gas accounted`,
  );
}
// Caller holds the session-scoped relayer advisory lock across both marketplaces.
export async function listingCycle(
  pool: Pool,
  db: PoolClient,
  config: ReturnType<typeof listingConfig>,
) {
  requireListing(
    equalHex(config.account.address, RELAYER),
    "Wrong relayer account",
  );
  await assertListingNetwork();
  const v = await verifiedResaleRegistry(pool),
    ids = v.markets.map((m) => m.id);
  const attempts = await db.query<Attempt>(
    "SELECT * FROM resale_transaction_attempts WHERE deployment_id=$1 AND signer=$2 AND status='SIGNED'",
    [v.manifest.deploymentId, lower(RELAYER)],
  );
  requireListing(
    attempts.rows.length <= 1,
    "Multiple unresolved relayer attempts",
  );
  // Reconcile independent expired listings even while another listing awaits
  // a receipt. The SQL guard never expires or reverses unresolved signed work.
  for (const expired of await reconcileExpiredResaleListings(db, ids)) {
    if (expired.result === "EXPIRED") {
      console.log(`[Resale listing] ${expired.id}: expiry reconciled`);
    }
  }
  if (attempts.rows[0]) {
    const attempt = attempts.rows[0];
    if (attempt.operation === "CANCEL")
      await recoverCancellationAttempt(pool, db, v, config.account, attempt);
    else await recover(db, v, config.account, attempt);
    return;
  }
  const cancellation = (
    await db.query<{ id: string }>(
      `SELECT r.id FROM resale_reservations r JOIN resale_listings l ON l.id=r.listing_uuid
    JOIN resale_cancellations c ON c.reservation_uuid=r.id
    WHERE l.marketplace_uuid=ANY($1::uuid[]) AND l.status='ACTIVE' AND r.kind='CANCEL' AND r.status='CAPTURED'
    AND least(r.expires_at,c.signature_deadline)>clock_timestamp()+interval '5 seconds'
    AND resale_active_customer(r.actor_user_id,r.actor_wallet)
    AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts a WHERE a.reservation_uuid=r.id)
    ORDER BY c.signature_deadline,r.id LIMIT 1`,
      [ids],
    )
  ).rows[0];
  if (cancellation) {
    await prepareCancellationAttempt(
      pool,
      db,
      v,
      config.account,
      cancellation.id,
    );
    return;
  }
  const jobs = await db.query<{ id: string }>(
    `SELECT l.id FROM resale_listings l WHERE l.marketplace_uuid=ANY($1::uuid[])
    AND l.status='PENDING' AND l.signature_deadline>clock_timestamp() AND resale_active_customer(l.seller_user_id,l.seller_wallet)
    AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts a WHERE a.listing_uuid=l.id)
    ORDER BY l.created_at,l.id LIMIT 20`,
    [ids],
  );
  for (const { id } of jobs.rows) {
    let stage = "listing preparation";
    try {
      await prepare(pool, db, v, config.account, config.rate, id, next => { stage = next; });
      return;
    } catch (error) {
      console.error(
        `[Resale listing] ${id}: preflight deferred; check authorization, registry, nonce and funding`,
      );
      if (network.testnet) {
        const reason = safeNetworkError(error);
        console.error("[Resale listing] Preflight stage:", stage);
        console.error("[Resale listing] Preflight cause:", describeListingPreflightError(error));
        if (/rate limit|timed out/.test(reason)) throw error;
        console.error("[Resale listing] Preflight:", reason);
      }
      // A lost commit response or DB error must not lead to another signature in this cycle.
      return;
    }
  }
}
