import { CHAIN_ID } from "../blockchain/network.js";
import type { Pool, PoolClient } from "pg";
import type { Address, Hex } from "viem";
import { getAddress, keccak256 } from "viem";
import { readSession } from "../auth/session.js";
import type { AuthenticatedUser } from "../auth/session.js";
import { publicClient } from "../blockchain/client.js";
import { verifyStaffScope } from "../blockchain/venueStaffChain.js";
import type { StaffScope } from "../blockchain/venueStaffChain.js";
import { demand, equal } from "../blockchain/venueStaffPolicy.js";
import { loadEvent, freshScope, localStaffOnly, verifyStaffAssignmentAtScope } from "./venueStaff.js";
import { verifyAdmissionOwner, readVerifiedEntryAssistance } from "./myTickets.js";
import { recordAdmissionIntent } from "./admissionReceiptEvidence.js";
import { resaleProofRegistry } from "./myTicketOwnership.js";
import {
  admissionAbi,
  assertOperation,
  isBenefitBit,
  assertAlive,
  challengeKey,
  deadlineFor,
  digestOf,
  entryCall,
  newChallenge,
  wireCredential,
} from "../blockchain/admissionCredentialPolicy.js";
import type { Credential, CredentialBinding } from "../blockchain/admissionCredentialPolicy.js";

type Role = "CUSTOMER" | "VENUE_STAFF";
type ProofRegistry = ReturnType<typeof resaleProofRegistry>;
const lower = (v: string) => v.toLowerCase();
interface ChallengeRow {
  challenge: Hex;
  event_uuid: string;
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
  alive: boolean;
  benefit_bit: number;
}
interface ClaimRow {
  challenge: Hex;
  primary_order_uuid: string;
  owner_user_id: string;
  owner_wallet: Address;
  owner_generation: string;
  token_id: string;
  credential_digest: Hex;
}
function controllerFor(scope: StaffScope) {
  const t = scope.registry.parent.tickets.filter(
    (t) => t.manager_deployment_uuid === scope.managerDeploymentUuid,
  );
  demand(t.length === 1, "No unique ticket deployment", 503);
  const matches = scope.registry.controllers.filter((c) => c.ticket_deployment_uuid === t[0].id);
  demand(matches.length === 1, "No unique admission controller", 503);
  const c = matches[0];
  return {
    controllerUuid: c.id,
    ticketDeploymentUuid: t[0].id,
    variant: t[0].variant,
    binding: {
      controller: getAddress(c.contract_address),
      ticket: getAddress(c.ticket_address),
      deploymentKey: c.deployment_key,
    } satisfies CredentialBinding,
  };
}
async function session(db: PoolClient, actor: AuthenticatedUser, token: unknown, role: Role) {
  const u = await readSession(db, token);
  demand(
    u && u.userId === actor.userId && equal(u.address, actor.address) && u.chainId === CHAIN_ID,
    "Session changed; sign in again",
    401,
  );
  demand(u.roles.includes(role), "Insufficient permissions", 403);
}
async function lookupChallenge(db: Pool | PoolClient, challenge: Hex, lock = false) {
  const r = await db.query<ChallengeRow>(
    `SELECT *,expires_at>clock_timestamp() AS alive FROM admission_challenges WHERE challenge=$1${lock ? " FOR UPDATE" : ""}`,
    [challenge],
  );
  demand(r.rows.length === 1, "Admission challenge not found or unavailable", 404);
  return r.rows[0];
}
async function currentTime(scope: StaffScope) {
  const b = await publicClient.getBlock({ blockNumber: scope.blockNumber });
  demand(equal(b.hash, scope.blockHash), "Admission verification block changed", 503);
  return b.timestamp;
}
async function checkChallenge(db: PoolClient, scope: StaffScope, c: ChallengeRow, time: bigint) {
  const binding = controllerFor(scope);
  demand(
    c.event_uuid === scope.eventUuid &&
      c.manager_deployment_uuid === scope.managerDeploymentUuid &&
      c.event_id === String(scope.eventId) &&
      c.controller_uuid === binding.controllerUuid &&
      c.ticket_deployment_uuid === binding.ticketDeploymentUuid,
    "Admission challenge belongs to a stale or different deployment",
  );
  demand(scope.admissionOpen, "Event admission is not open", 409);
  assertAlive(BigInt(c.issued_at_chain), BigInt(c.deadline_chain), time, scope.admissionEndsAt, c.alive);
  const created = BigInt(c.created_block_number);
  demand(
    created >= scope.creationBlock &&
      created <= scope.blockNumber &&
      equal((await publicClient.getBlock({ blockNumber: created })).hash, c.created_block_hash),
    "Admission challenge block is no longer canonical",
  );
  await verifyStaffAssignmentAtScope(
    db,
    scope,
    c.scanner_user_id,
    getAddress(c.scanner_wallet),
    c.assignment_uuid,
  );
  return binding;
}
// Lock shared RBAC changes and the exact event/challenge; take the same order lock as resale confirmation.
async function scoped<T>(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  role: Role,
  eventUuid: string,
  needTicketProof: boolean,
  action: (db: PoolClient, scope: StaffScope, time: bigint, registry: ProofRegistry) => Promise<T>,
  finalCheck?: (db: PoolClient) => Promise<void>,
) {
  localStaffOnly();
  demand(
    actor.chainId === CHAIN_ID && actor.roles.includes(role),
    "Connect and sign in with the required local role",
    403,
  );
  const row = await loadEvent(pool, eventUuid);
  const scope = await verifyStaffScope(pool, row);
  const registry = resaleProofRegistry(pool, scope.registry.parent);
  // Prefetch before holding a connection: resale proof may need several pool queries.
  if (needTicketProof) await registry();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SELECT pg_advisory_xact_lock(604218,1)");
    await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [actor.userId]);
    await session(db, actor, token, role);
    const current = await loadEvent(db, eventUuid, undefined, true);
    demand(JSON.stringify(current) === JSON.stringify(row), "Event identity changed; refresh");
    await freshScope(scope);
    demand(scope.admissionOpen, "Event admission is not open", 409);
    const time = await currentTime(scope);
    const result = await action(db, scope, time, registry);
    await session(db, actor, token, role);
    await freshScope(scope);
    if (finalCheck) await finalCheck(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
async function ensureWallAlive(db: PoolClient, challenge: Hex) {
  demand(
    (await lookupChallenge(db, challenge)).alive,
    "Admission challenge expired; request a new challenge",
    409,
  );
}
export async function createAdmissionChallenge(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  eventUuid: string,
  benefitBit = 0,
) {
  demand(isBenefitBit(benefitBit), "Invalid admission operation", 400);
  return scoped(pool, actor, token, "VENUE_STAFF", eventUuid, false, async (db, scope, time) => {
    const scanner = getAddress(actor.address.toLowerCase());
    const assignmentId = await verifyStaffAssignmentAtScope(db, scope, actor.userId, scanner);
    const b = controllerFor(scope),
      challenge = newChallenge(),
      deadline = deadlineFor(time, scope.admissionEndsAt);
    const r = await db.query<{ expires_at: Date }>(
      `WITH now AS (SELECT clock_timestamp() AS t)
   INSERT INTO admission_challenges(challenge,event_uuid,manager_deployment_uuid,event_id,controller_uuid,ticket_deployment_uuid,
     scanner_user_id,scanner_wallet,assignment_uuid,issued_at_chain,deadline_chain,created_block_number,created_block_hash,created_at,expires_at,benefit_bit)
   SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,t,t+($14::int*interval '1 second'),$15 FROM now RETURNING expires_at`,
      [
        challenge,
        eventUuid,
        scope.managerDeploymentUuid,
        String(scope.eventId),
        b.controllerUuid,
        b.ticketDeploymentUuid,
        actor.userId,
        lower(scanner),
        assignmentId,
        String(time),
        String(deadline),
        String(scope.blockNumber),
        scope.blockHash,
        Number(deadline - time),
        benefitBit,
      ],
    );
    await ensureWallAlive(db, challenge);
    return {
      version: 1,
      challenge,
      eventUuid,
      scanner,
      deadline: String(deadline),
      expiresAt: r.rows[0].expires_at.toISOString(),
      ...(benefitBit ? { benefitBit } : {}),
    };
  });
}

async function claimFor(db: PoolClient, challenge: Hex) {
  return (
    await db.query<ClaimRow>("SELECT * FROM admission_credential_claims WHERE challenge=$1", [challenge])
  ).rows[0];
}
async function activeHolder(db: PoolClient, userId: string, wallet: Address) {
  const r = await db.query(
    `SELECT 1 FROM users u JOIN wallet_links w ON w.user_id=u.id
   WHERE u.id=$1 AND w.address=$2 AND u.status='ACTIVE' AND EXISTS
   (SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role_name='CUSTOMER')`,
    [userId, lower(wallet)],
  );
  demand(r.rowCount === 1, "Current ticket holder is not eligible", 403);
}
async function provedCredential(
  db: PoolClient,
  scope: StaffScope,
  registry: ProofRegistry,
  c: ChallengeRow,
  userId: string,
  wallet: Address,
  orderId: string,
  generation: string,
) {
  const b = controllerFor(scope);
  await activeHolder(db, userId, wallet);
  const p = await verifyAdmissionOwner(
    db,
    scope.registry.parent,
    registry,
    { userId, address: wallet },
    orderId,
    generation,
  );
  demand(
    p.eventUuid === scope.eventUuid &&
      p.managerUuid === scope.managerDeploymentUuid &&
      p.ticketDeploymentUuid === b.ticketDeploymentUuid &&
      p.eventId === scope.eventId &&
      equal(p.holder, wallet),
    "Ticket is not for this admission challenge",
    404,
  );
  assertOperation(BigInt(c.benefit_bit), p.state, p.benefitsMask, p.consumedBenefitsMask);
  const credential: Credential = {
    eventId: scope.eventId,
    tokenId: p.tokenId,
    holder: getAddress(wallet),
    scanner: getAddress(c.scanner_wallet),
    challenge: c.challenge,
    benefitBit: BigInt(c.benefit_bit),
    issuedAt: BigInt(c.issued_at_chain),
    deadline: BigInt(c.deadline_chain),
  };
  const digest = digestOf(b.binding, credential);
  const o = { address: b.binding.controller, abi: admissionAbi, blockNumber: scope.blockNumber } as const;
  const [onchain, used] = await Promise.all([
    publicClient.readContract({ ...o, functionName: "credentialDigest", args: [credential] }),
    publicClient.readContract({ ...o, functionName: "usedChallenges", args: [challengeKey(credential)] }),
  ]);
  demand(equal(onchain, digest), "Controller credential digest mismatch", 503);
  demand(!used, "Admission challenge has already been consumed", 409);
  return { ...b, credential, digest };
}
function matchClaim(
  old: ClaimRow | undefined,
  owner: { userId: string; address: string },
  orderId: string,
  generation: string,
  tokenId: bigint,
  digest: Hex,
) {
  demand(
    old &&
      old.primary_order_uuid === orderId &&
      old.owner_user_id === owner.userId &&
      equal(old.owner_wallet, owner.address) &&
      old.owner_generation === generation &&
      old.token_id === String(tokenId) &&
      equal(old.credential_digest, digest),
    "Challenge is already bound to another ticket or ownership generation",
  );
}
async function withChallenge<T>(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  role: Role,
  challenge: Hex,
  action: (db: PoolClient, scope: StaffScope, registry: ProofRegistry, c: ChallengeRow) => Promise<T>,
) {
  localStaffOnly();
  demand(
    actor.chainId === CHAIN_ID && actor.roles.includes(role),
    "Connect and sign in with the required local role",
    403,
  );
  const initial = await lookupChallenge(pool, challenge);
  if (role === "VENUE_STAFF")
    demand(
      initial.scanner_user_id === actor.userId && equal(initial.scanner_wallet, actor.address),
      "Admission challenge not found or unavailable",
      404,
    );
  return scoped(
    pool,
    actor,
    token,
    role,
    initial.event_uuid,
    true,
    async (db, scope, time, registry) => {
      const c = await lookupChallenge(db, challenge, true);
      await checkChallenge(db, scope, c, time);
      if (role === "VENUE_STAFF")
        demand(
          c.scanner_user_id === actor.userId && equal(c.scanner_wallet, actor.address),
          "Admission challenge not found or unavailable",
          404,
        );
      const value = await action(db, scope, registry, c);
      return value;
    },
    (db) => ensureWallAlive(db, challenge),
  );
}
export async function prepareAdmissionCredential(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  request: { challenge: Hex; orderId: string; ownerGeneration: string },
) {
  return withChallenge(pool, actor, token, "CUSTOMER", request.challenge, async (db, scope, registry, c) => {
    const p = await provedCredential(
      db,
      scope,
      registry,
      c,
      actor.userId,
      getAddress(actor.address.toLowerCase()),
      request.orderId,
      request.ownerGeneration,
    );
    await db.query(
      `INSERT INTO admission_credential_claims(challenge,primary_order_uuid,owner_user_id,owner_wallet,owner_generation,token_id,credential_digest)
   VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [
        c.challenge,
        request.orderId,
        actor.userId,
        lower(actor.address),
        request.ownerGeneration,
        String(p.credential.tokenId),
        p.digest,
      ],
    );
    matchClaim(
      await claimFor(db, c.challenge),
      actor,
      request.orderId,
      request.ownerGeneration,
      p.credential.tokenId,
      p.digest,
    );
    return {
      version: 1,
      eventUuid: scope.eventUuid,
      orderId: request.orderId,
      ownerGeneration: request.ownerGeneration,
      variant: p.variant,
      challenge: c.challenge,
      expiresAt: c.expires_at.toISOString(),
      digest: p.digest,
      typedData: wireCredential(p.binding, p.credential),
    };
  });
}
async function checkSigned(
  db: PoolClient,
  scope: StaffScope,
  registry: ProofRegistry,
  c: ChallengeRow,
  claim: ClaimRow,
  signature: Hex,
) {
  const p = await provedCredential(
    db,
    scope,
    registry,
    c,
    claim.owner_user_id,
    claim.owner_wallet,
    claim.primary_order_uuid,
    claim.owner_generation,
  );
  matchClaim(
    claim,
    { userId: claim.owner_user_id, address: claim.owner_wallet },
    claim.primary_order_uuid,
    claim.owner_generation,
    p.credential.tokenId,
    p.digest,
  );
  const call = entryCall(p.binding, p.credential, signature);
  // Exact controller simulation checks EOA/ERC-1271 signature, window, current scanner,
  // unused challenge and ticket state. It does NOT send a transaction or redeem the ticket.
  try {
    await publicClient.call({
      account: call.account,
      to: call.to,
      data: call.data,
      value: 0n,
      blockNumber: scope.blockNumber,
    });
  } catch {
    demand(false, "Credential signature or admission state is invalid", 409);
  }
  return { p, call, signatureHash: keccak256(signature) };
}
export async function authorizeAdmissionCredential(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  request: { challenge: Hex; signature: Hex },
) {
  return withChallenge(pool, actor, token, "CUSTOMER", request.challenge, async (db, scope, registry, c) => {
    const claim = await claimFor(db, c.challenge);
    demand(
      claim && claim.owner_user_id === actor.userId && equal(claim.owner_wallet, actor.address),
      "Prepared credential not found",
      404,
    );
    const signed = await checkSigned(db, scope, registry, c, claim, request.signature);
    await db.query(
      "INSERT INTO admission_credential_authorizations(challenge,signature_hash) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [c.challenge, signed.signatureHash],
    );
    const row = (
      await db.query<{ signature_hash: Hex }>(
        "SELECT signature_hash FROM admission_credential_authorizations WHERE challenge=$1",
        [c.challenge],
      )
    ).rows[0];
    demand(
      row && equal(row.signature_hash, signed.signatureHash),
      "Challenge already authorized with another signature",
    );
    return {
      status: "SIGNED",
      packet: { version: 1, challenge: c.challenge, signature: request.signature },
      digest: signed.p.digest,
      expiresAt: c.expires_at.toISOString(),
    };
  });
}
export async function verifyAdmissionCredential(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  request: { challenge: Hex; signature: Hex },
) {
  return withChallenge(
    pool,
    actor,
    token,
    "VENUE_STAFF",
    request.challenge,
    async (db, scope, registry, c) => {
      const claim = await claimFor(db, c.challenge);
      const auth = (
        await db.query<{ signature_hash: Hex }>(
          "SELECT signature_hash FROM admission_credential_authorizations WHERE challenge=$1",
          [c.challenge],
        )
      ).rows[0];
      demand(
        claim && auth && equal(auth.signature_hash, keccak256(request.signature)),
        "Signed credential not found or invalid",
        404,
      );
      const { p, call } = await checkSigned(db, scope, registry, c, claim, request.signature);
      const intent = await recordAdmissionIntent(
        db,
        c.challenge,
        p.controllerUuid,
        p.ticketDeploymentUuid,
        p.credential.tokenId,
        call.data,
        scope.blockNumber,
        scope.blockHash,
      );
      // No preference is read for holder preparation, signing, public events,
      // reconciliation or VIP consumption. Only the exact scanner of a verified
      // signed entry can see current-generation, explicitly selected support.
      const support = c.benefit_bit === 0
        ? await readVerifiedEntryAssistance(db, claim.primary_order_uuid,
          { userId: claim.owner_user_id, address: claim.owner_wallet }, claim.owner_generation)
        : undefined;
      return {
        ...intent,
        ...(support !== undefined ? { assistanceSelections: support } : {}),
        status: "VERIFIED_NOT_SUBMITTED",
        eventUuid: scope.eventUuid,
        variant: p.variant,
        challenge: c.challenge,
        credentialDigest: p.digest,
        expiresAt: c.expires_at.toISOString(),
        transaction: call,
        verifiedBlock: String(scope.blockNumber),
        verifiedBlockHash: scope.blockHash,
      };
    },
  );
}
