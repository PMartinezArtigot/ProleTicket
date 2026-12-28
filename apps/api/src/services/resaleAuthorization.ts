import { currentSnapshot } from "../blockchain/client.js";
import type { Pool, PoolClient } from "pg";
import type { ResaleIntentPurpose } from "../blockchain/resaleIntentTiming.js";
import { parseAbi, parseEventLogs } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "../blockchain/client.js";
import { assertVersionSnapshots } from "../blockchain/deploymentRegistry.js";
import { RELAYER } from "../blockchain/resaleDeployments.js";
import { verifiedResaleRegistry } from "../blockchain/resaleDeploymentRegistry.js";
import { createTicketAdapter, ticketAbi } from "../blockchain/ticketAdapter.js";
import {
  cancellationCall,
  cancellationTypedData,
  cancelRequestSchema,
  checkDeadline,
  deadlineFor,
  equalHex,
  intentDigest,
  listingCall,
  listingTypedData,
  listRequestSchema,
  parseIntent,
  requireIntent,
  resaleIntentAbi,
  signedCancelSchema,
  signedListSchema,
  verifySellerSignature,
  walletSchema,
  walletTypedData,
  uuidSchema,
  RESALE_CHAIN_ID,
  ResaleIntentError,
} from "../blockchain/resaleIntents.js";
import type {
  CancelIntent,
  ListIntent,
  MarketBinding,
} from "../blockchain/resaleIntents.js";

// The actor MUST come from requireSession/requireRole, never from a request body.
// The next API stage must re-read the session before committing any write.
export interface ResaleActor {
  userId: string;
  address: Address;
  chainId: number;
  roles: readonly string[];
}
type Registry = Awaited<ReturnType<typeof verifiedResaleRegistry>>;
const policyAbi = parseAbi([
  "function isResaleOpen(uint256 eventId) view returns (bool)",
  "function getPolicy(uint256 eventId) view returns ((address organizer,uint8 status,(uint256 maxSupply,uint256 saleStartsAt,uint256 saleEndsAt,uint256 resaleEndsAt,uint256 admissionStartsAt,uint256 admissionEndsAt) config))",
]);
const lower = <T extends string>(value: T) => value.toLowerCase() as T;
const min = (...values: bigint[]) => values.reduce((a, b) => (a < b ? a : b));
async function dbClock(db: PoolClient): Promise<bigint> {
  const r = await db.query<{ seconds: string }>(
    "SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS seconds",
  );
  return BigInt(r.rows[0].seconds);
}
async function assertActive(db: Pool | PoolClient, a: ResaleActor) {
  requireIntent(
    a.chainId === RESALE_CHAIN_ID && a.roles.includes("CUSTOMER"),
    "Connect and sign in as a local customer",
    403,
  );
  const r = await db.query<{ active: boolean }>(
    "SELECT resale_active_customer($1,$2) AS active",
    [
      parseIntent(uuidSchema, a.userId),
      lower(parseIntent(walletSchema, a.address)),
    ],
  );
  requireIntent(
    r.rows[0]?.active,
    "Customer or wallet is no longer eligible",
    403,
  );
}
async function current(registry: Registry) {
  await assertVersionSnapshots(registry.parent.versions);
  const snapshot = registry.parent.versions.v2;
  const head = await currentSnapshot(snapshot.blockNumber, snapshot.blockHash);
  return head.timestamp;
}
async function readOnly<T>(
  pool: Pool,
  a: ResaleActor,
  fn: (db: PoolClient, v: Registry) => Promise<T>,
  selected?: Registry,
) {
  requireIntent(
    process.env.NODE_ENV === "development" &&
      process.env.MOCK_PAYMENTS_ONLY === "true",
    "Resale authorization is available only in the local mock development environment",
    503,
  );
  await assertActive(pool, a);
  const v = selected ?? await verifiedResaleRegistry(pool);
  const db = await pool.connect();
  let result: T;
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SET LOCAL statement_timeout='5s'");
    await assertActive(db, a);
    result = await fn(db, v);
    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
  await assertActive(pool, a);
  await current(v);
  return result;
}

interface Origin {
  id: string;
  ticket_deployment_uuid: string;
  manager_uuid: string;
  original_wallet: Address;
  current_wallet: Address;
  current_user: string;
  owner_generation: string;
  token_id: string;
  order_hash: Hex;
  event_id: string;
  category_id: string;
  seat_key: Hex;
  face_value_minor: string;
  resale_cap: string;
  benefits_mask: number | string;
  transaction_hash: Hex;
  receipt_block_number: string;
  receipt_block_hash: Hex;
  log_index: number;
  sale_starts: string;
  resale_ends: string;
  next_nonce: string;
  latest_receipt: string | null;
  live_listings: string;
}

async function origin(db: PoolClient, id: string, a: ResaleActor) {
  const r = await db.query<Origin>(
    `SELECT o.id,o.ticket_deployment_uuid,t.manager_deployment_uuid AS manager_uuid,
    o.customer_wallet AS original_wallet,coalesce(h.buyer_wallet,o.customer_wallet) AS current_wallet,
    coalesce(h.buyer_user_id,o.customer_user_id) AS current_user,coalesce(h.generation,0)::text AS owner_generation,
    i.token_id::text,o.order_hash,o.event_id::text,o.category_id::text,o.seat_key,o.face_value_minor::text,
    c.max_resale_price_minor::text AS resale_cap,c.benefits_mask,
    i.transaction_hash,i.receipt_block_number::text,i.receipt_block_hash,i.log_index,
    e.config->>'saleStartsAt' AS sale_starts,e.config->>'resaleEndsAt' AS resale_ends,
    history.next_nonce,history.latest_receipt,
    (SELECT count(*)::text FROM resale_listings l WHERE l.primary_order_uuid=o.id AND l.status IN ('PENDING','ACTIVE')) AS live_listings
    FROM primary_orders o
    JOIN primary_issuance_attempts i ON i.order_uuid=o.id AND i.status='CONFIRMED' AND i.ticket_deployment_uuid=o.ticket_deployment_uuid
    JOIN ticket_deployments t ON t.id=o.ticket_deployment_uuid
    JOIN events e ON e.id=o.event_uuid AND e.deployment_uuid=t.manager_deployment_uuid AND e.publication_tx_hash IS NOT NULL
    JOIN ticket_categories c ON c.id=o.category_uuid AND c.event_uuid=e.id
    LEFT JOIN LATERAL (SELECT buyer_wallet,buyer_user_id,generation FROM resale_ownership_history
      WHERE primary_order_uuid=o.id ORDER BY generation DESC LIMIT 1) h ON true
    CROSS JOIN LATERAL (SELECT count(*)::text AS next_nonce,max(a.receipt_block_number)::text AS latest_receipt
      FROM resale_transaction_attempts a JOIN resale_listings l ON l.id=a.listing_uuid
      WHERE l.primary_order_uuid=o.id AND a.status='CONFIRMED') history
    WHERE o.id=$1 AND o.status='ISSUED'`,
    [id],
  );
  const row = r.rows[0];
  requireIntent(
    row &&
      row.current_user === a.userId &&
      equalHex(row.current_wallet, a.address),
    "Current ticket not found",
    404,
  );
  return row;
}

export type SellerState = {
  tokenId: bigint;
  nonce: bigint;
  localNonce: bigint;
  holder: Address;
  seller: Address;
  state: string;
  resaleOpen: boolean;
  chainTime: bigint;
  dbTime: bigint;
  saleStarts: bigint;
  resaleEnds: bigint;
  priceCap: bigint;
  liveListings: bigint;
  latestId: Hex;
  listingStatus: number;
};
export function checkSellerState(s: SellerState) {
  requireIntent(
    s.state === "ISSUED" && equalHex(s.holder, s.seller),
    "Ticket is no longer held by this seller",
  );
  requireIntent(
    s.resaleOpen &&
      s.chainTime >= s.saleStarts &&
      s.dbTime >= s.saleStarts &&
      s.chainTime < s.resaleEnds &&
      s.dbTime < s.resaleEnds,
    "Resale window is closed",
  );
  requireIntent(
    s.nonce === s.localNonce,
    "Marketplace history is out of sync; reconcile before authorizing",
    503,
  );
}
export function checkListingTerms(
  s: SellerState,
  price: bigint,
  expires: bigint,
) {
  checkSellerState(s);
  requireIntent(
    s.liveListings === 0n && s.listingStatus !== 1 && s.listingStatus !== 6,
    "Ticket already has a listing or pending registration",
  );
  requireIntent(
    price >= 0n && price <= s.priceCap,
    "Price exceeds the ticket's resale ceiling",
  );
  requireIntent(
    expires <= s.resaleEnds && expires > s.chainTime && expires > s.dbTime,
    "Invalid listing expiry",
  );
}
export function checkCancellationTerms(
  s: SellerState,
  listingId: Hex,
  quoteUsed: boolean,
  listingNonce: bigint,
) {
  checkSellerState(s);
  requireIntent(
    s.liveListings === 1n &&
      s.listingStatus === 1 &&
      equalHex(s.latestId, listingId),
    "Listing is no longer active",
  );
  requireIntent(
    s.nonce === listingNonce + 1n && !quoteUsed,
    "Cancellation authorization is stale",
  );
}

async function loadSeller(
  db: PoolClient,
  v: Registry,
  a: ResaleActor,
  id: string,
  enforceEligibility = true,
  trace?: (stage: string) => void,
) {
  trace?.("seller order and deployment binding");
  const row = await origin(db, id, a);
  const market = v.markets.find(
    (m) => m.ticket_deployment_uuid === row.ticket_deployment_uuid,
  );
  requireIntent(market, "No current marketplace for this ticket", 404);
  const adapter = createTicketAdapter(v.parent, row.manager_uuid);
  requireIntent(
    adapter.deployment.id === row.ticket_deployment_uuid &&
      equalHex(adapter.deployment.contract_address, market.ticket_address),
    "Ticket marketplace binding mismatch",
    503,
  );
  const { blockNumber, blockHash } = adapter;
  const binding: MarketBinding = {
    chainId: market.chain_id,
    marketplace: market.contract_address,
    ticket: market.ticket_address,
    deploymentKey: market.deployment_key,
  };
  const tokenId = BigInt(row.token_id);
  const o = {
    address: binding.marketplace,
    abi: resaleIntentAbi,
    blockNumber,
  } as const;
  const p = {
    address: adapter.deployment.manager_contract_address,
    abi: policyAbi,
    blockNumber,
  } as const;
  trace?.("pinned ticket, ownership, marketplace and policy reads");
  const [
    ticket,
    orderToken,
    nonce,
    latestId,
    policy,
    resaleOpen,
    code,
    receipt,
  ] = await Promise.all([
    adapter.getTicket(tokenId),
    adapter.getOrderToken(row.order_hash),
    publicClient.readContract({
      ...o,
      functionName: "nonces",
      args: [tokenId],
    }),
    publicClient.readContract({
      ...o,
      functionName: "latestListingId",
      args: [tokenId],
    }),
    publicClient.readContract({
      ...p,
      functionName: "getPolicy",
      args: [BigInt(row.event_id)],
    }),
    publicClient.readContract({
      ...p,
      functionName: "isResaleOpen",
      args: [BigInt(row.event_id)],
    }),
    publicClient.getCode({ address: a.address, blockNumber }),
    publicClient.getTransactionReceipt({ hash: row.transaction_hash }),
  ]);
  requireIntent(
    !code || code === "0x",
    "Only standard externally owned MetaMask wallets are supported",
    400,
  );
  requireIntent(
    ticket &&
      orderToken === tokenId &&
      ticket.eventId === BigInt(row.event_id) &&
      ticket.categoryId === BigInt(row.category_id) &&
      equalHex(ticket.seatKey, row.seat_key) &&
      ticket.faceValueMinor === BigInt(row.face_value_minor) &&
      ticket.maxResalePriceMinor === BigInt(row.resale_cap) &&
      ticket.benefitsMask === BigInt(row.benefits_mask),
    "Ticket policy or issue mismatch",
    503,
  );
  const issueBlock = BigInt(row.receipt_block_number);
  requireIntent(
    issueBlock >= BigInt(adapter.deployment.deployment_block_number) &&
      issueBlock <= blockNumber &&
      (!row.latest_receipt || BigInt(row.latest_receipt) <= blockNumber),
    "Receipt outside verified deployment snapshot",
    503,
  );
  trace?.("issuance receipt and canonical log");
  const canonical = await publicClient.getBlock({ blockNumber: issueBlock });
  requireIntent(
    receipt.status === "success" &&
      equalHex(receipt.transactionHash, row.transaction_hash) &&
      equalHex(receipt.to, binding.ticket) &&
      receipt.blockNumber === issueBlock &&
      equalHex(receipt.blockHash, row.receipt_block_hash) &&
      equalHex(canonical.hash, row.receipt_block_hash),
    "Issue receipt is not canonical",
    503,
  );
  const logs = parseEventLogs({
    abi: ticketAbi,
    eventName: "TicketIssued",
    strict: true,
    logs: receipt.logs.filter((l) => equalHex(l.address, binding.ticket)),
  });
  requireIntent(
    logs.length === 1 &&
      logs[0].logIndex === row.log_index &&
      equalHex(logs[0].args.orderHash, row.order_hash) &&
      logs[0].args.tokenId === tokenId &&
      logs[0].args.eventId === ticket.eventId &&
      logs[0].args.categoryId === ticket.categoryId &&
      equalHex(logs[0].args.recipient, row.original_wallet) &&
      equalHex(logs[0].args.seatKey, ticket.seatKey),
    "Issue log does not match the stored order",
    503,
  );
  requireIntent(
    policy.config.saleStartsAt === BigInt(row.sale_starts) &&
      policy.config.resaleEndsAt === BigInt(row.resale_ends),
    "Resale schedule mismatch",
    503,
  );
  trace?.("marketplace listing status and current snapshot");
  const latest = await publicClient.readContract({
    ...o,
    functionName: "getListing",
    args: [latestId],
  });
  const chainTime = await current(v);
  const state: SellerState = {
    tokenId,
    nonce,
    localNonce: BigInt(row.next_nonce),
    holder: ticket.holder,
    seller: a.address,
    state: ticket.state,
    resaleOpen,
    chainTime,
    dbTime: await dbClock(db),
    saleStarts: policy.config.saleStartsAt,
    resaleEnds: policy.config.resaleEndsAt,
    priceCap: ticket.maxResalePriceMinor,
    liveListings: BigInt(row.live_listings),
    latestId,
    listingStatus: latest.status,
  };
  if (enforceEligibility) checkSellerState(state);
  return { row, market, binding, state, latest, o, blockNumber, blockHash };
}
type SellerContext = Awaited<ReturnType<typeof loadSeller>>;
function checkSubmittedBinding(
  c: SellerContext,
  request: { marketplaceId: string; deploymentKey: Hex; nonce: string },
) {
  requireIntent(
    request.marketplaceId === c.market.id &&
      equalHex(request.deploymentKey, c.binding.deploymentKey) &&
      BigInt(request.nonce) === c.state.nonce,
    "Authorization belongs to another deployment or nonce",
  );
}
async function checkFresh(
  db: PoolClient,
  v: Registry,
  deadline: bigint,
  limit: bigint,
  purpose: ResaleIntentPurpose = "standard",
) {
  checkDeadline(deadline, await current(v), await dbClock(db), limit, purpose);
}
function response(
  c: SellerContext,
  data:
    | ReturnType<typeof listingTypedData>
    | ReturnType<typeof cancellationTypedData>,
) {
  return {
    marketplaceId: c.market.id,
    variant: c.market.variant,
    deploymentKey: c.binding.deploymentKey,
    verifiedBlock: c.blockNumber.toString(),
    verifiedBlockHash: c.blockHash,
    nonce: data.message.nonce.toString(),
    deadline: data.message.deadline.toString(),
    digest: intentDigest(data),
    typedData: walletTypedData(data),
  };
}

// A read-only preflight for the seller UI. Even a blocked result requires current native ownership.
export async function inspectListingEligibility(
  pool: Pool,
  a: ResaleActor,
  primaryOrderId: string,
) {
  return readOnly(pool, a, async (db, v) => {
    const c = await loadSeller(
      db,
      v,
      a,
      parseIntent(uuidSchema, primaryOrderId),
      false,
    );
    requireIntent(
      equalHex(c.state.holder, a.address),
      "Current ticket not found",
      404,
    );
    let reason: string | null = null;
    try {
      checkListingTerms(c.state, 0n, c.state.resaleEnds);
      deadlineFor(c.state.chainTime, c.state.dbTime, c.state.resaleEnds, "listing");
    } catch (e) {
      if (!(e instanceof ResaleIntentError)) throw e;
      reason = e.message;
    }
    return {
      eligible: reason === null,
      reason,
      primaryOrderId: c.row.id,
      tokenId: c.row.token_id,
      variant: c.market.variant,
      marketplaceId: c.market.id,
      marketplaceAddress: c.binding.marketplace,
      ticketAddress: c.binding.ticket,
      deploymentKey: c.binding.deploymentKey,
      nonce: c.state.nonce.toString(),
      maxResalePriceMinor: c.state.priceCap.toString(),
      resaleEndsAt: c.state.resaleEnds.toString(),
      serverTime: c.state.dbTime.toString(),
      verifiedBlock: c.blockNumber.toString(),
      verifiedBlockHash: c.blockHash,
    };
  });
}

// Authorization remains read-only. The protected listing service handles persistence.
export async function prepareListingAuthorization(
  pool: Pool,
  a: ResaleActor,
  raw: unknown,
) {
  const r = parseIntent(listRequestSchema, raw);
  return readOnly(pool, a, async (db, v) => {
    const c = await loadSeller(db, v, a, r.primaryOrderId);
    const price = BigInt(r.priceMinor),
      expiresAt = BigInt(r.expiresAt);
    checkListingTerms(c.state, price, expiresAt);
    const deadline = deadlineFor(c.state.chainTime, c.state.dbTime, expiresAt, "listing");
    const intent: ListIntent = {
      seller: a.address,
      tokenId: c.state.tokenId,
      priceMinor: price,
      expiresAt,
      nonce: c.state.nonce,
      deadline,
    };
    const data = listingTypedData(c.binding, intent);
    requireIntent(
      equalHex(
        await publicClient.readContract({
          ...c.o,
          functionName: "listingDigest",
          args: [intent],
        }),
        intentDigest(data),
      ),
      "Listing typed-data digest differs from deployed contract",
      503,
    );
    await checkFresh(db, v, deadline, expiresAt, "listing");
    return {
      ...response(c, data),
      primaryOrderId: r.primaryOrderId,
      priceMinor: r.priceMinor,
      expiresAt: r.expiresAt,
    };
  });
}
export async function verifyListingAuthorization(
  pool: Pool,
  a: ResaleActor,
  raw: unknown,
) {
  return verifyListing(pool, a, raw);
}

// Internal worker path only. The public verification path still requires zero live listings.
export async function verifyPendingListingAuthorization(
  pool: Pool,
  a: ResaleActor,
  raw: unknown,
  listingId: string,
  selected: Registry,
  trace?: (stage: string) => void,
) {
  // A worker must use its already verified, pinned registry. Rebuilding the
  // registry here would both repeat the RPC work and race Arbitrum's next block.
  requireIntent(selected, "Pending listing requires a verified worker registry", 503);
  return verifyListing(pool, a, raw, parseIntent(uuidSchema, listingId), selected, trace);
}

async function verifyListing(
  pool: Pool,
  a: ResaleActor,
  raw: unknown,
  pendingId?: string,
  selected?: Registry,
  trace?: (stage: string) => void,
) {
  trace?.("signed request validation and read-only authorization setup");
  const r = parseIntent(signedListSchema, raw);
  return readOnly(pool, a, async (db, v) => {
    const c = await loadSeller(db, v, a, r.primaryOrderId, true, trace);
    trace?.("listing terms and pending database evidence");
    checkSubmittedBinding(c, r);
    const intent: ListIntent = {
      seller: a.address,
      tokenId: c.state.tokenId,
      priceMinor: BigInt(r.priceMinor),
      expiresAt: BigInt(r.expiresAt),
      nonce: c.state.nonce,
      deadline: BigInt(r.deadline),
    };
    if (pendingId) {
      const row = await db.query(
        `SELECT 1 FROM resale_listings l WHERE l.id=$1 AND l.status='PENDING'
          AND l.primary_order_uuid=$2 AND l.marketplace_uuid=$3
          AND l.seller_user_id=$4 AND l.seller_wallet=$5 AND l.owner_generation=$6
          AND l.token_id=$7 AND l.intent_nonce=$8 AND l.price_minor=$9
          AND extract(epoch FROM l.expires_at)=$10::numeric
          AND extract(epoch FROM l.signature_deadline)=$11::numeric
          AND l.signature=$12 AND l.listing_hash=$13
          AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts t WHERE t.listing_uuid=l.id)`,
        [
          pendingId,
          c.row.id,
          c.market.id,
          a.userId,
          lower(a.address),
          c.row.owner_generation,
          c.row.token_id,
          intent.nonce.toString(),
          r.priceMinor,
          r.expiresAt,
          r.deadline,
          r.signature,
          intentDigest(listingTypedData(c.binding, intent)),
        ],
      );
      requireIntent(
        row.rowCount === 1 && c.state.liveListings === 1n,
        "Pending listing changed",
      );
      checkListingTerms(
        { ...c.state, liveListings: 0n },
        intent.priceMinor,
        intent.expiresAt,
      );
    } else {
      checkListingTerms(c.state, intent.priceMinor, intent.expiresAt);
    }
    checkDeadline(
      intent.deadline,
      c.state.chainTime,
      c.state.dbTime,
      intent.expiresAt,
      "listing",
    );
    trace?.("seller signature and deployed digest");
    const data = listingTypedData(c.binding, intent);
    const { signature, digest } = await verifySellerSignature(
      data,
      r.signature,
    );
    requireIntent(
      equalHex(
        await publicClient.readContract({
          ...c.o,
          functionName: "listingDigest",
          args: [intent],
        }),
        digest,
      ),
      "Listing typed-data digest differs from deployed contract",
      503,
    );
    // eth_call from the dedicated relayer, including Solidity's SignatureChecker.
    trace?.("registerListing contract simulation");
    const simulation = await publicClient.simulateContract({
      ...c.o,
      functionName: "registerListing",
      args: [intent, signature],
      account: RELAYER,
    });
    requireIntent(
      equalHex(simulation.result, digest),
      "Listing simulation digest mismatch",
      503,
    );
    trace?.("deadline and final read-only snapshot checks");
    await checkFresh(db, v, intent.deadline, intent.expiresAt, "listing");
    return {
      ...response(c, data),
      primaryOrderId: c.row.id,
      ownerGeneration: c.row.owner_generation,
      tokenId: c.row.token_id,
      sellerUserId: a.userId,
      sellerWallet: lower(a.address),
      priceMinor: r.priceMinor,
      expiresAt: r.expiresAt,
      signature,
      // Persist digest as resale_listings.listing_hash. This is the contract listing ID.
      call: listingCall(c.binding, intent, signature),
    };
  }, selected);
}

interface CancelRow {
  primary_order_uuid: string;
  marketplace_uuid: string;
  listing_uuid: string;
  listing_hash: Hex;
  token_id: string;
  owner_generation: string;
  intent_nonce: string;
  price_minor: string;
  listing_expires: string;
  quote_hash: Hex;
  actor_user_id: string;
  actor_wallet: Address;
  seller_user_id: string;
  seller_wallet: Address;
  reservation_status: string;
  listing_status: string;
  kind: string;
  quote_expires: string;
  hold_expires: string;
  total_minor: string;
  gas_fee_minor: string;
  currency: string;
  quote_block: string;
  quote_block_hash: Hex;
  consent_exists: boolean;
}
async function loadCancellation(
  db: PoolClient,
  v: Registry,
  a: ResaleActor,
  r: { reservationId: string; quoteId: string },
) {
  const {
    rows: [q],
  } = await db.query<CancelRow>(
    `SELECT l.primary_order_uuid,l.marketplace_uuid,l.id AS listing_uuid,l.listing_hash,l.token_id::text,
    l.owner_generation::text,l.intent_nonce::text,l.price_minor::text,extract(epoch FROM l.expires_at)::bigint::text AS listing_expires,
    l.seller_user_id,l.seller_wallet,h.actor_user_id,h.actor_wallet,h.status AS reservation_status,l.status AS listing_status,h.kind,
    floor(extract(epoch FROM h.expires_at))::bigint::text AS hold_expires,
    floor(extract(epoch FROM q.expires_at))::bigint::text AS quote_expires,q.quote_hash,q.total_minor::text,q.gas_fee_minor::text,
    q.currency,q.block_number::text AS quote_block,q.block_hash AS quote_block_hash,
    EXISTS(SELECT 1 FROM resale_cancellations WHERE reservation_uuid=h.id) AS consent_exists
    FROM resale_reservations h JOIN resale_listings l ON l.id=h.listing_uuid
    JOIN resale_fee_quotes q ON q.reservation_uuid=h.id
    WHERE h.id=$1 AND q.id=$2`,
    [r.reservationId, r.quoteId],
  );
  requireIntent(
    q &&
      q.actor_user_id === a.userId &&
      q.seller_user_id === a.userId &&
      equalHex(q.actor_wallet, a.address) &&
      equalHex(q.seller_wallet, a.address),
    "Cancellation quote not found",
    404,
  );
  requireIntent(
    q.kind === "CANCEL" &&
      q.reservation_status === "HELD" &&
      q.listing_status === "ACTIVE" &&
      !q.consent_exists &&
      q.currency === "EUR" &&
      BigInt(q.total_minor) > 0n &&
      q.total_minor === q.gas_fee_minor,
    "Cancellation quote is unavailable",
  );
  const c = await loadSeller(db, v, a, q.primary_order_uuid);
  requireIntent(
    q.marketplace_uuid === c.market.id &&
      q.token_id === c.row.token_id &&
      q.owner_generation === c.row.owner_generation &&
      equalHex(c.latest.seller, a.address) &&
      c.latest.tokenId === c.state.tokenId &&
      c.latest.priceMinor === BigInt(q.price_minor) &&
      c.latest.expiresAt === BigInt(q.listing_expires),
    "Active listing evidence differs",
    503,
  );
  requireIntent(
    BigInt(q.quote_block) <= c.blockNumber &&
      BigInt(q.quote_block) >= BigInt(c.market.deployment_block_number),
    "Cancellation quote is outside the verified snapshot",
    503,
  );
  const [used, block] = await Promise.all([
    publicClient.readContract({
      ...c.o,
      functionName: "usedCancellationQuotes",
      args: [q.quote_hash],
    }),
    publicClient.getBlock({ blockNumber: BigInt(q.quote_block) }),
  ]);
  requireIntent(
    equalHex(block.hash, q.quote_block_hash),
    "Cancellation quote block is not canonical",
    503,
  );
  checkCancellationTerms(c.state, q.listing_hash, used, BigInt(q.intent_nonce));
  const limit = min(
    BigInt(q.listing_expires),
    BigInt(q.hold_expires),
    BigInt(q.quote_expires),
    c.state.resaleEnds,
  );
  return { c, q, limit };
}
export async function prepareCancellationAuthorization(
  pool: Pool,
  a: ResaleActor,
  raw: unknown,
) {
  const r = parseIntent(cancelRequestSchema, raw);
  return readOnly(pool, a, async (db, v) => {
    const { c, q, limit } = await loadCancellation(db, v, a, r);
    const intent: CancelIntent = {
      listingId: q.listing_hash,
      quoteId: q.quote_hash,
      nonce: c.state.nonce,
      deadline: deadlineFor(c.state.chainTime, c.state.dbTime, limit),
    };
    const data = cancellationTypedData(c.binding, a.address, intent);
    requireIntent(
      equalHex(
        await publicClient.readContract({
          ...c.o,
          functionName: "cancellationDigest",
          args: [intent],
        }),
        intentDigest(data),
      ),
      "Cancellation typed-data digest differs from deployed contract",
      503,
    );
    await checkFresh(db, v, intent.deadline, limit);
    return {
      ...response(c, data),
      ...r,
      listingId: q.listing_uuid,
      quoteHash: q.quote_hash,
      totalMinor: q.total_minor,
      currency: q.currency,
    };
  });
}
export async function verifyCancellationAuthorization(
  pool: Pool,
  a: ResaleActor,
  raw: unknown,
  selected?: Registry,
) {
  const r = parseIntent(signedCancelSchema, raw);
  return readOnly(pool, a, async (db, v) => {
    const { c, q, limit } = await loadCancellation(db, v, a, r);
    checkSubmittedBinding(c, r);
    const intent: CancelIntent = {
      listingId: q.listing_hash,
      quoteId: q.quote_hash,
      nonce: c.state.nonce,
      deadline: BigInt(r.deadline),
    };
    checkDeadline(intent.deadline, c.state.chainTime, c.state.dbTime, limit);
    const data = cancellationTypedData(c.binding, a.address, intent);
    const { signature, digest } = await verifySellerSignature(
      data,
      r.signature,
    );
    requireIntent(
      equalHex(
        await publicClient.readContract({
          ...c.o,
          functionName: "cancellationDigest",
          args: [intent],
        }),
        digest,
      ),
      "Cancellation typed-data digest differs from deployed contract",
      503,
    );
    await publicClient.simulateContract({
      ...c.o,
      functionName: "cancelListing",
      args: [intent, signature],
      account: RELAYER,
    });
    await checkFresh(db, v, intent.deadline, limit);
    // Persist digest as resale_cancellations.intent_hash, before any mock payment.
    return {
      ...response(c, data),
      reservationId: r.reservationId,
      quoteId: r.quoteId,
      listingId: q.listing_uuid,
      quoteHash: q.quote_hash,
      totalMinor: q.total_minor,
      currency: q.currency,
      signature,
      call: cancellationCall(c.binding, a.address, intent, signature),
    };
  }, selected);
}
