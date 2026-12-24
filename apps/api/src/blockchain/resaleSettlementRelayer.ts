import { getOperationalGasPrice, estimateOperationalGas } from "./gasPricing.js";
import { sendSignedTransaction } from "./broadcast.js";
import { CHAIN_ID, isWorkerEnvironment, requireBroadcast, network } from "./network.js";
import type { Pool, PoolClient } from "pg";
import { keccak256, parseAbi, TransactionReceiptNotFoundError } from "viem";
import type { Address, Hex, TransactionSerializedLegacy } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { assertMiningMode, publicClient } from "./client.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import { SETTLER } from "./resaleDeployments.js";
import { verifiedResaleRegistry } from "./resaleDeploymentRegistry.js";
import { equalHex, resaleIntentAbi } from "./resaleIntents.js";
import { ticketAbi } from "./ticketAdapter.js";
import { assertListingNetwork } from "./resaleListingRelayer.js";
import {
  listingRecoveryAction,
  requireListing,
} from "./resaleListingPolicy.js";
import type { SignedListingEvidence } from "./resaleListingPolicy.js";
import {
  checkSettlementBytes,
  checkSettlementReceipt,
  settlementCall,
  settlementGas,
} from "./resaleSettlementPolicy.js";
import type { SettlementEvidence } from "./resaleSettlementPolicy.js";
import {
  assertCheckoutHead,
  verifyCapturedResaleListing,
} from "../services/publicResaleCatalogue.js";
import {
  orderHash,
  quoteHash,
  settlementFee,
} from "../services/resaleCheckoutPolicy.js";

type Registry = Awaited<ReturnType<typeof verifiedResaleRegistry>>;
type Account = ReturnType<typeof privateKeyToAccount>;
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
  order_hash: Hex;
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
  listing_cost: string;
  gas_fee_minor: string;
  total_minor: string;
  amount_minor: string;
  quote_block: string;
  quote_block_hash: Hex;
  deadline: string;
  live: boolean;
  active: boolean;
}
interface Attempt extends SignedListingEvidence {
  id: string;
  listing_uuid: string;
  reservation_uuid: string;
  deployment_id: string;
  operation: string;
  eth_eur_minor: string;
}
const lower = <T extends string>(x: T) => x.toLowerCase() as T;
export function settlementConfig(env: NodeJS.ProcessEnv = process.env) {
  requireBroadcast();
  requireListing(
    isWorkerEnvironment(env) &&
    env.NODE_ENV === "development" &&
      env.MOCK_PAYMENTS_ONLY === "true" &&
      env.RESALE_SETTLEMENT_RELAYER_ENABLED === "true" &&
      env.PGHOST === "127.0.0.1" &&
      env.PGDATABASE === network.database &&
      !env.PGSERVICE,
    "Explicit local development opt-in required",
  );
  const key = env.RESALE_SETTLER_PRIVATE_KEY;
  requireListing(
    key && /^0x[0-9a-fA-F]{64}$/.test(key),
    "Dedicated local key required",
  );
  const account = privateKeyToAccount(key as Hex);
  requireListing(
    equalHex(account.address, SETTLER),
    network.testnet ? "Dedicated settlement relayer key/address mismatch" : "Only dedicated Hardhat #7 is supported",
  );
  return { account };
}
async function load(db: PoolClient, id: string) {
  const j = (
    await db.query<Job>(
      `SELECT r.id,r.listing_uuid,l.marketplace_uuid,l.seller_user_id,l.seller_wallet,
    r.actor_user_id,r.actor_wallet,l.token_id::text,l.listing_hash,o.order_hash,l.price_minor::text AS listing_price,
    a.receipt_block_number::text AS listing_block,a.receipt_block_hash AS listing_block_hash,
    q.id AS quote_id,q.quote_hash,q.price_minor::text,q.gas_units::text,q.gas_price_wei::text,q.eth_eur_minor::text,q.buffer_bps,
    q.admin_minor::text,q.listing_allocation_minor::text,g.cost_minor::text AS listing_cost,q.gas_fee_minor::text,
    q.total_minor::text,p.amount_minor::text,q.block_number::text AS quote_block,q.block_hash AS quote_block_hash,
    floor(extract(epoch FROM least(r.expires_at,l.expires_at)))::bigint::text AS deadline,
    least(r.expires_at,l.expires_at)>clock_timestamp()+interval '5 seconds' AS live,
    resale_active_customer(r.actor_user_id,r.actor_wallet) AND resale_active_customer(l.seller_user_id,l.seller_wallet) AS active
    FROM resale_reservations r JOIN resale_listings l ON l.id=r.listing_uuid
    JOIN resale_orders o ON o.reservation_uuid=r.id
    JOIN resale_mock_payments p ON p.reservation_uuid=r.id AND p.decision='CAPTURED'
    JOIN resale_fee_quotes q ON q.id=p.quote_uuid AND q.reservation_uuid=r.id
    JOIN resale_pending_assistance pa ON pa.reservation_uuid=r.id
    JOIN resale_transaction_attempts a ON a.listing_uuid=l.id AND a.operation='LIST' AND a.status='CONFIRMED'
    JOIN platform_gas_ledger g ON g.attempt_uuid=a.id
    WHERE r.id=$1 AND r.kind='BUY' AND r.status='CAPTURED' AND l.status='ACTIVE' AND p.created_at<=q.expires_at`,
      [id],
    )
  ).rows[0];
  requireListing(
    j &&
      equalHex(j.order_hash, orderHash(id)) &&
      equalHex(j.quote_hash, quoteHash(j.quote_id)) &&
      !equalHex(j.seller_wallet, j.actor_wallet) &&
      j.seller_user_id !== j.actor_user_id &&
      j.listing_price === j.price_minor &&
      j.listing_cost === j.listing_allocation_minor &&
      j.total_minor === j.amount_minor &&
      BigInt(j.gas_fee_minor) ===
        settlementFee(
          BigInt(j.gas_units),
          BigInt(j.gas_price_wei),
          BigInt(j.eth_eur_minor),
          BigInt(j.buffer_bps),
        ) &&
      BigInt(j.total_minor) ===
        BigInt(j.price_minor) +
          BigInt(j.gas_fee_minor) +
          BigInt(j.admin_minor) +
          BigInt(j.listing_allocation_minor),
    "Captured order or quote mismatch",
  );
  return j;
}
function evidence(v: Registry, j: Job): SettlementEvidence {
  const m = v.markets.find((m) => m.id === j.marketplace_uuid);
  requireListing(m, "Settlement outside current deployment");
  return {
    market: m.contract_address,
    ticket: m.ticket_address,
    variant: m.variant,
    orderHash: j.order_hash,
    listingHash: j.listing_hash,
    tokenId: BigInt(j.token_id),
    seller: j.seller_wallet,
    buyer: j.actor_wallet,
    priceMinor: BigInt(j.price_minor),
    quoteBlock: BigInt(j.quote_block),
    listingBlock: BigInt(j.listing_block),
  };
}
async function canonical(v: Registry, j: Job) {
  const q = BigInt(j.quote_block),
    l = BigInt(j.listing_block),
    m = v.markets.find((x) => x.id === j.marketplace_uuid);
  requireListing(
    m &&
      l >= BigInt(m.deployment_block_number) &&
      q >= l &&
      q <= v.parent.versions.v2.blockNumber,
    "Invalid quote block ordering",
  );
  const [qb, lb] = await Promise.all([
    publicClient.getBlock({ blockNumber: q }),
    publicClient.getBlock({ blockNumber: l }),
  ]);
  requireListing(
    equalHex(qb.hash, j.quote_block_hash) &&
      equalHex(lb.hash, j.listing_block_hash),
    "Captured quote/listing block not canonical",
  );
}
async function liveProof(pool: Pool, db: PoolClient, v: Registry, j: Job) {
  requireListing(
    j.live && j.active,
    "Captured hold expired or customer inactive",
  );
  const p = await verifyCapturedResaleListing(pool, j.listing_uuid, j.id, v);
  requireListing(
    p &&
      p.market.id === j.marketplace_uuid &&
      equalHex(p.listingHash, j.listing_hash) &&
      p.tokenId === j.token_id &&
      p.listingBlock === BigInt(j.listing_block) &&
      p.sellerUserId === j.seller_user_id &&
      equalHex(p.sellerWallet, j.seller_wallet) &&
      p.listing.priceMinor === j.price_minor &&
      p.blockNumber === v.parent.versions.v2.blockNumber &&
      equalHex(p.blockHash, v.parent.versions.v2.blockHash),
    "Captured listing proof changed",
  );
  const head = await publicClient.getBlock({ blockNumber: p.blockNumber });
  requireListing(
    head.timestamp + 5n < BigInt(j.deadline),
    "Chain clock too close to hold deadline",
  );
  const options = {
    address: p.market.ticket_address,
    abi: ticketAbi,
    blockNumber: p.blockNumber,
  } as const;
  const [fulfilled, token] = await Promise.all([
    publicClient.readContract({
      ...options,
      functionName: "isFulfilledOrder",
      args: [j.order_hash],
    }),
    publicClient.readContract({
      ...options,
      functionName: "fulfilledOrderToken",
      args: [j.order_hash],
    }),
  ]);
  requireListing(!fulfilled && token === 0n, "Resale order already fulfilled");
  await assertCheckoutHead(p, db);
  return p;
}
async function noncePair(account: Account) {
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
async function prepare(
  pool: Pool,
  db: PoolClient,
  v: Registry,
  account: Account,
  id: string,
) {
  const job = await load(db, id),
    e = evidence(v, job);
  await canonical(v, job);
  const proof = await liveProof(pool, db, v, job);
  const call = settlementCall(e);
  const [[nonce, pending], estimate, price, balance] = await Promise.all([
    noncePair(account),
    estimateOperationalGas({ ...call, account: account.address }),
    getOperationalGasPrice(),
    publicClient.getBalance({ address: account.address }),
  ]);
  const gas = settlementGas(
    estimate,
    price,
    BigInt(job.eth_eur_minor),
    BigInt(job.gas_fee_minor),
  );
  requireListing(
    nonce === pending && (!network.testnet || gas * price <= 20_000_000_000_000_000n) && balance >= gas * price,
    "Settlement nonce or funding unavailable",
  );
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SELECT resale_lock_hold($1)", [id]);
    const current = await load(db, id);
    requireListing(
      current.live &&
        current.active &&
        JSON.stringify(current) === JSON.stringify(job),
      "Captured decision changed",
    );
    requireListing(
      !(
        await db.query(
          `SELECT 1 FROM resale_transaction_attempts
      WHERE reservation_uuid=$1 OR (deployment_id=$2 AND signer=$3 AND (status='SIGNED' OR nonce>=$4))`,
          [id, v.manifest.deploymentId, lower(SETTLER), nonce],
        )
      ).rowCount,
      "Attempt or nonce already recorded",
    );
    await canonical(v, current);
    await assertVersionSnapshots(v.parent.versions);
    await assertCheckoutHead(proof, db);
    const raw = await account.signTransaction({
      type: "legacy",
      chainId: CHAIN_ID,
      nonce,
      ...call,
      gas,
      gasPrice: price,
    });
    const a: SignedListingEvidence = {
      signer: account.address,
      nonce: String(nonce),
      transaction_hash: keccak256(raw),
      signed_transaction: raw as TransactionSerializedLegacy,
      gas_limit: String(gas),
      gas_price_wei: String(price),
    };
    await checkSettlementBytes(e, a);
    await db.query(
      `INSERT INTO resale_transaction_attempts(listing_uuid,reservation_uuid,deployment_id,operation,signer,nonce,transaction_hash,signed_transaction,gas_limit,gas_price_wei,eth_eur_minor)
      VALUES($1,$2,$3,'BUY',$4,$5,$6,$7,$8,$9,$10)`,
      [
        job.listing_uuid,
        id,
        v.manifest.deploymentId,
        lower(SETTLER),
        a.nonce,
        a.transaction_hash,
        a.signed_transaction,
        a.gas_limit,
        a.gas_price_wei,
        job.eth_eur_minor,
      ],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  console.log(`[Resale settlement] ${id}: signed attempt committed`);
}
const native721 = parseAbi([
  "function ownerOf(uint256) view returns (address)",
]);
const native1155 = parseAbi([
  "function balanceOf(address,uint256) view returns (uint256)",
]);
export async function verifySettledOwnership(
  e: SettlementEvidence,
  blockNumber: bigint,
) {
  const o = { address: e.ticket, abi: ticketAbi, blockNumber } as const;
  const [holder, fulfilled, token, listing] = await Promise.all([
    publicClient.readContract({
      ...o,
      functionName: "holderOfTicket",
      args: [e.tokenId],
    }),
    publicClient.readContract({
      ...o,
      functionName: "isFulfilledOrder",
      args: [e.orderHash],
    }),
    publicClient.readContract({
      ...o,
      functionName: "fulfilledOrderToken",
      args: [e.orderHash],
    }),
    publicClient.readContract({
      address: e.market,
      abi: resaleIntentAbi,
      blockNumber,
      functionName: "getListing",
      args: [e.listingHash],
    }),
  ]);
  requireListing(
    equalHex(holder, e.buyer) &&
      fulfilled &&
      token === e.tokenId &&
      listing.status === 3 &&
      equalHex(listing.seller, e.seller) &&
      listing.tokenId === e.tokenId &&
      listing.priceMinor === e.priceMinor,
    "Historical settlement state mismatch",
  );
  if (e.variant === "ERC721") {
    requireListing(
      equalHex(
        await publicClient.readContract({
          address: e.ticket,
          abi: native721,
          blockNumber,
          functionName: "ownerOf",
          args: [e.tokenId],
        }),
        e.buyer,
      ),
      "ERC721 ownership mismatch",
    );
  } else {
    const options = {
      address: e.ticket,
      abi: native1155,
      blockNumber,
      functionName: "balanceOf",
    } as const;
    const [buyer, seller] = await Promise.all([
      publicClient.readContract({ ...options, args: [e.buyer, e.tokenId] }),
      publicClient.readContract({ ...options, args: [e.seller, e.tokenId] }),
    ]);
    requireListing(buyer === 1n && seller === 0n, "ERC1155 ownership mismatch");
  }
}
async function recover(
  pool: Pool,
  db: PoolClient,
  v: Registry,
  account: Account,
  a: Attempt,
) {
  requireListing(
    a.operation === "BUY" &&
      a.deployment_id === v.manifest.deploymentId &&
      a.reservation_uuid,
    "Unexpected settler operation",
  );
  const j = await load(db, a.reservation_uuid),
    e = evidence(v, j);
  requireListing(
    j.listing_uuid === a.listing_uuid &&
      j.eth_eur_minor === a.eth_eur_minor &&
      settlementFee(
        BigInt(a.gas_limit),
        BigInt(a.gas_price_wei),
        BigInt(a.eth_eur_minor),
        0n,
      ) <= BigInt(j.gas_fee_minor),
    "Stored attempt or funding mismatch",
  );
  await canonical(v, j);
  await checkSettlementBytes(e, a);
  const receipt = await publicClient
    .getTransactionReceipt({ hash: a.transaction_hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    });
  if (!receipt) {
    const [latest, pending] = await noncePair(account);
    if (
      listingRecoveryAction(latest, pending, Number(a.nonce)) !==
        "REBROADCAST" ||
      !j.live ||
      !j.active
    ) {
      console.log(
        `[Resale settlement] ${j.id}: awaiting receipt or manual review; no replacement`,
      );
      return;
    }
    const proof = await liveProof(pool, db, v, j);
    // Keep SQL's contention lock through the final time/authorization check and send.
    // Unknown RPC outcome leaves the already committed SIGNED attempt untouched.
    await db.query("BEGIN");
    try {
      await db.query("SET LOCAL lock_timeout='5s'");
      await db.query("SELECT resale_lock_hold($1)", [j.id]);
      const current = await load(db, j.id);
      requireListing(
        current.live &&
          current.active &&
          JSON.stringify(current) === JSON.stringify(j),
        "Captured decision changed",
      );
      await assertVersionSnapshots(v.parent.versions);
      await assertCheckoutHead(proof, db);
      const hash = await sendSignedTransaction({
        serializedTransaction: a.signed_transaction,
      });
      requireListing(
        equalHex(hash, a.transaction_hash),
        "Unexpected broadcaster hash",
      );
      await db.query("COMMIT");
      console.log(`[Resale settlement] ${j.id}: broadcast ${hash}`);
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    return;
  }
  if (receipt.blockNumber > v.parent.versions.v2.blockNumber) return;
  const [tx, block] = await Promise.all([
    publicClient.getTransaction({ hash: a.transaction_hash }),
    publicClient.getBlock({ blockNumber: receipt.blockNumber }),
  ]);
  const result = checkSettlementReceipt(e, a, tx, receipt, block.hash);
  if (result.outcome === "CONFIRMED")
    await verifySettledOwnership(e, receipt.blockNumber);
  await assertVersionSnapshots(v.parent.versions);
  requireListing(
    equalHex(
      (await publicClient.getBlock({ blockNumber: receipt.blockNumber })).hash,
      receipt.blockHash,
    ),
    "Settlement receipt no longer canonical",
  );
  await db.query("SELECT finalize_resale_attempt($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
    a.id,
    a.transaction_hash,
    result.outcome,
    String(receipt.blockNumber),
    receipt.blockHash,
    String(receipt.gasUsed),
    String(receipt.effectiveGasPrice),
    result.logIndex,
    result.ticketLogIndex,
  ]);
  console.log(
    `[Resale settlement] ${j.id}: ${result.outcome}; actual gas accounted`,
  );
}
// Caller holds the session lock (604218,18) across both marketplaces.
export async function settlementCycle(
  pool: Pool,
  db: PoolClient,
  config: ReturnType<typeof settlementConfig>,
) {
  requireListing(
    equalHex(config.account.address, SETTLER),
    "Wrong settlement signer",
  );
  await assertListingNetwork();
  const v = await verifiedResaleRegistry(pool);
  const attempts = (
    await db.query<Attempt>(
      "SELECT * FROM resale_transaction_attempts WHERE deployment_id=$1 AND signer=$2 AND status='SIGNED'",
      [v.manifest.deploymentId, lower(SETTLER)],
    )
  ).rows;
  requireListing(attempts.length <= 1, "Multiple unresolved settler attempts");
  if (attempts[0]) {
    await recover(pool, db, v, config.account, attempts[0]);
    return;
  }
  const jobs = (
    await db.query<{ id: string }>(
      `SELECT r.id FROM resale_reservations r JOIN resale_listings l ON l.id=r.listing_uuid
    WHERE l.marketplace_uuid=ANY($1::uuid[]) AND l.status='ACTIVE' AND r.kind='BUY' AND r.status='CAPTURED'
    AND least(r.expires_at,l.expires_at)>clock_timestamp()+interval '5 seconds'
    AND resale_active_customer(r.actor_user_id,r.actor_wallet) AND resale_active_customer(l.seller_user_id,l.seller_wallet)
    AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts a WHERE a.reservation_uuid=r.id OR (a.listing_uuid=l.id AND a.status='SIGNED'))
    ORDER BY r.created_at,r.id LIMIT 1`,
      [v.markets.map((m) => m.id)],
    )
  ).rows;
  if (jobs[0]) await prepare(pool, db, v, config.account, jobs[0].id);
}
