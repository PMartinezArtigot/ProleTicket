import { scanLogs } from "../blockchain/logRanges.js";
import type { Pool, PoolClient } from "pg";
import { parseAbiItem } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "../blockchain/client.js";
import type { VerifiedTicketRegistry } from "../blockchain/ticketDeploymentRegistry.js";
import { verifiedResaleRegistry } from "../blockchain/resaleDeploymentRegistry.js";
import { equalHex, requireIntent } from "../blockchain/resaleIntents.js";
import {
  checkSettlementBytes,
  checkSettlementReceipt,
} from "../blockchain/resaleSettlementPolicy.js";
import type { SettlementEvidence } from "../blockchain/resaleSettlementPolicy.js";
import type { SignedListingEvidence } from "../blockchain/resaleListingPolicy.js";
import { verifySettledOwnership } from "../blockchain/resaleSettlementRelayer.js";
import { orderHash, quoteHash } from "./resaleCheckoutPolicy.js";

type Registry = Awaited<ReturnType<typeof verifiedResaleRegistry>>;
export interface Owner {
  userId: string;
  wallet: Address;
  generation: string;
  reservationId: string | null;
}
export interface TransferOwner {
  generation: string;
  seller_user_id: string;
  seller_wallet: Address;
  buyer_user_id: string;
  buyer_wallet: Address;
  reservation_uuid: string;
}
export function proveGeneration(
  original: Owner,
  expected: Owner,
  history: readonly TransferOwner[],
) {
  let current = original;
  for (const t of history) {
    requireIntent(
      BigInt(t.generation) === BigInt(current.generation) + 1n &&
        t.seller_user_id === current.userId &&
        equalHex(t.seller_wallet, current.wallet) &&
        t.buyer_user_id !== t.seller_user_id &&
        !equalHex(t.buyer_wallet, t.seller_wallet),
      "Ownership history is discontinuous",
      503,
    );
    current = {
      userId: t.buyer_user_id,
      wallet: t.buyer_wallet,
      generation: t.generation,
      reservationId: t.reservation_uuid,
    };
  }
  requireIntent(
    current.userId === expected.userId &&
      equalHex(current.wallet, expected.wallet) &&
      current.generation === expected.generation &&
      current.reservationId === expected.reservationId,
    "Current ownership generation mismatch",
    503,
  );
}
interface History extends TransferOwner, SignedListingEvidence {
  marketplace_uuid: string;
  deployment_id: string;
  listing_uuid: string;
  listing_hash: Hex;
  token_id: string;
  order_hash: Hex;
  price_minor: string;
  receipt_block_number: string;
  receipt_block_hash: Hex;
  log_index: number;
  ticket_log_index: number;
  gas_used: string;
  effective_gas_price: string;
  quote_id: string;
  quote_hash: Hex;
  quote_block: string;
  quote_block_hash: Hex;
  listing_block: string;
  listing_block_hash: Hex;
  quoted_price: string;
  total_minor: string;
  amount_minor: string;
  management_fee_minor: string;
}
const resaleEvent = parseAbiItem(
  "event TicketResold(bytes32 indexed orderHash,uint256 indexed tokenId,address indexed seller,address buyer,uint256 priceMinor)",
);
const proof = (ok: unknown): void =>
  requireIntent(ok, "Ticket resale evidence could not be verified", 503);
export function resaleProofRegistry(pool: Pool, v: VerifiedTicketRegistry) {
  let pending: Promise<Registry> | undefined;
  return () =>
    (pending ??= (async () => {
      const r = await verifiedResaleRegistry(pool, v);
      proof(
        r.parent.versions.v2.blockNumber === v.versions.v2.blockNumber &&
          equalHex(r.parent.versions.v2.blockHash, v.versions.v2.blockHash),
      );
      return r;
    })());
}
export async function verifyOwnershipHistory(
  db: Pool | PoolClient,
  v: VerifiedTicketRegistry,
  registry: () => Promise<Registry>,
  identity: {
    orderId: string;
    ticketDeploymentId: string;
    ticketAddress: Address;
    tokenId: bigint;
    issueBlock: bigint;
    original: Owner;
    expected: Owner;
  },
) {
  const rows = (
    await db.query<History>(
      `SELECT a.*,l.marketplace_uuid,l.listing_hash,l.token_id::text,l.price_minor::text,(l.owner_generation+1)::text AS generation,
   l.seller_user_id,l.seller_wallet,r.actor_user_id AS buyer_user_id,r.actor_wallet AS buyer_wallet,o.order_hash,
   q.id AS quote_id,q.quote_hash,q.block_number::text AS quote_block,q.block_hash AS quote_block_hash,
   reg.receipt_block_number::text AS listing_block,reg.receipt_block_hash AS listing_block_hash,
   q.price_minor::text AS quoted_price,q.total_minor::text,p.amount_minor::text,
   (q.total_minor-q.price_minor)::text AS management_fee_minor
 FROM resale_transaction_attempts a JOIN resale_listings l ON l.id=a.listing_uuid AND l.status='FILLED'
 JOIN resale_reservations r ON r.id=a.reservation_uuid AND r.listing_uuid=l.id AND r.kind='BUY' AND r.status='COMPLETED'
 JOIN resale_orders o ON o.reservation_uuid=r.id
 JOIN resale_mock_payments p ON p.reservation_uuid=r.id AND p.decision='CAPTURED'
 JOIN resale_fee_quotes q ON q.id=p.quote_uuid AND q.reservation_uuid=r.id
 JOIN resale_transaction_attempts reg ON reg.listing_uuid=l.id AND reg.operation='LIST' AND reg.status='CONFIRMED' AND reg.deployment_id=a.deployment_id
 WHERE l.primary_order_uuid=$1 AND a.operation='BUY' AND a.status='CONFIRMED'
 ORDER BY l.owner_generation`,
      [identity.orderId],
    )
  ).rows;
  proveGeneration(identity.original, identity.expected, rows);
  const logs = await scanLogs("ownership:"+identity.ticketAddress+":"+identity.tokenId,identity.issueBlock,v.versions.v2.blockNumber,(fromBlock,toBlock,client)=>client.getLogs({
    address: identity.ticketAddress,
    event: resaleEvent,
    args: { tokenId: identity.tokenId },
    fromBlock,
    toBlock,
    strict: true,
  }));
  proof(logs.length === rows.length);
  if (rows.length === 0) return null;
  const markets = await registry();
  let lastBlock = identity.issueBlock;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i],
      log = logs[i],
      m = markets.markets.find((m) => m.id === r.marketplace_uuid);
    requireIntent(
      m &&
        m.deployment_id === r.deployment_id &&
        m.ticket_deployment_uuid === identity.ticketDeploymentId &&
        equalHex(m.ticket_address, identity.ticketAddress),
      "Wrong ticket marketplace",
      503,
    );
    const block = BigInt(r.receipt_block_number),
      qb = BigInt(r.quote_block),
      lb = BigInt(r.listing_block);
    proof(
      BigInt(r.token_id) === identity.tokenId &&
        equalHex(r.order_hash, orderHash(r.reservation_uuid)) &&
        equalHex(r.quote_hash, quoteHash(r.quote_id)) &&
        r.price_minor === r.quoted_price &&
        r.amount_minor === r.total_minor &&
        block > lastBlock &&
        lb >= lastBlock &&
        qb >= lb &&
        block > qb &&
        block <= v.versions.v2.blockNumber &&
        log.blockNumber === block &&
        equalHex(log.transactionHash, r.transaction_hash) &&
        log.logIndex === r.ticket_log_index &&
        !log.removed,
    );
    const e: SettlementEvidence = {
      market: m.contract_address,
      ticket: m.ticket_address,
      variant: m.variant,
      orderHash: r.order_hash,
      listingHash: r.listing_hash,
      tokenId: identity.tokenId,
      seller: r.seller_wallet,
      buyer: r.buyer_wallet,
      priceMinor: BigInt(r.price_minor),
      quoteBlock: qb,
      listingBlock: lb,
    };
    await checkSettlementBytes(e, r);
    const [tx, receipt, canonical, quote, listing] = await Promise.all([
      publicClient.getTransaction({ hash: r.transaction_hash }),
      publicClient.getTransactionReceipt({ hash: r.transaction_hash }),
      publicClient.getBlock({ blockNumber: block }),
      publicClient.getBlock({ blockNumber: qb }),
      publicClient.getBlock({ blockNumber: lb }),
    ]);
    proof(
      equalHex(quote.hash, r.quote_block_hash) &&
        equalHex(listing.hash, r.listing_block_hash) &&
        equalHex(receipt.blockHash, r.receipt_block_hash) &&
        receipt.blockNumber === block &&
        receipt.gasUsed === BigInt(r.gas_used) &&
        receipt.effectiveGasPrice === BigInt(r.effective_gas_price),
    );
    const checked = checkSettlementReceipt(e, r, tx, receipt, canonical.hash);
    proof(
      checked.outcome === "CONFIRMED" &&
        checked.logIndex === r.log_index &&
        checked.ticketLogIndex === r.ticket_log_index,
    );
    await verifySettledOwnership(e, block);
    lastBlock = block;
  }
  const current = rows[rows.length - 1];
  return {
    listingId: current.listing_uuid,
    transactionHash: current.transaction_hash,
    priceMinor: current.price_minor,
    managementFeeMinor: current.management_fee_minor,
    totalMinor: current.total_minor,
  };
}
