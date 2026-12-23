import type { Pool, PoolClient } from "pg";
import { getAddress } from "viem";
import type { Address, Hex } from "viem";
import type { AuthenticatedUser } from "../auth/session.js";
import { readSession } from "../auth/session.js";
import { publicClient } from "../blockchain/client.js";
import { assertVersionSnapshots } from "../blockchain/deploymentRegistry.js";
import {
  demand,
  equal,
  parse,
  uuidSchema,
  walletSchema,
  scannerData,
  matchesEvidence,
  assignmentStatus,
} from "../blockchain/venueStaffPolicy.js";
import type { Evidence, PermissionLog } from "../blockchain/venueStaffPolicy.js";
import {
  verifyStaffScope,
  scannerLogs,
  chainPermission,
  verifyScannerReceipt,
} from "../blockchain/venueStaffChain.js";
import type { EventRow, StaffScope } from "../blockchain/venueStaffChain.js";

type DB = Pool | PoolClient;
type Actor = Pick<AuthenticatedUser, "userId" | "address" | "chainId" | "roles">;
const lower = (s: string) => s.toLowerCase();
export function localStaffOnly() {
  demand(
    process.env.NODE_ENV === "development" && process.env.MOCK_PAYMENTS_ONLY === "true",
    "Venue staff setup requires the local development environment",
    503,
  );
}
export function checkActor(a: Actor, role: "ORGANIZER" | "VENUE_STAFF") {
  demand(
    a.chainId === 31337 && a.roles.includes(role),
    "Connect and sign in with the required local role",
    403,
  );
  parse(uuidSchema, a.userId);
  parse(walletSchema, a.address);
}
export async function loadEvent(db: DB, id: string, actor?: Actor, lock = false) {
  const values = actor ? [id, actor.userId, lower(actor.address)] : [id];
  const r = await db.query<EventRow>(
    `SELECT id,contract_version,deployment_uuid,event_id::text,organizer_user_id,
    organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,
    creation_data,creation_tx_hash,creation_block_number::text,creation_block_hash,title,venue,config
    FROM events WHERE id=$1 AND contract_version=2
    ${actor ? "AND organizer_user_id=$2 AND organizer_wallet=$3" : ""}${lock ? " FOR UPDATE" : ""}`,
    values,
  );
  demand(r.rows.length === 1, "Event not found", 404);
  return r.rows[0];
}
async function currentSession(db: DB, actor: Actor, token: unknown, role: "ORGANIZER" | "VENUE_STAFF") {
  const u = await readSession(db, token);
  demand(
    u && u.userId === actor.userId && equal(u.address, actor.address) && u.chainId === 31337,
    "Session changed; sign in again",
    401,
  );
  checkActor(u, role);
  return u;
}
export async function freshScope(scope: StaffScope) {
  await assertVersionSnapshots(scope.registry.parent.versions);
  const latest = await publicClient.getBlock({ blockTag: "latest" });
  demand(
    latest.number === scope.blockNumber && equal(latest.hash, scope.blockHash),
    "Blockchain advanced during verification; refresh and retry",
  );
}
async function scoped<T>(
  pool: Pool,
  actor: Actor,
  token: unknown,
  eventUuid: string,
  role: "ORGANIZER" | "VENUE_STAFF",
  action: (db: PoolClient, scope: StaffScope) => Promise<T>,
) {
  localStaffOnly();
  checkActor(actor, role);
  // Expensive registry verification happens before acquiring a pool connection/role lock.
  const owner = role === "ORGANIZER" ? actor : undefined;
  const row = await loadEvent(pool, eventUuid, owner);
  const scope = await verifyStaffScope(pool, row);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(604218,1)");
    await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [actor.userId]);
    await currentSession(db, actor, token, role);
    const current = await loadEvent(db, eventUuid, owner, true);
    demand(JSON.stringify(current) === JSON.stringify(row), "Event identity changed; refresh");
    await freshScope(scope);
    const result = await action(db, scope);
    await currentSession(db, actor, token, role);
    await freshScope(scope);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}

// Organizer-only read actions share the same identity, event and deployment proof.
export function withOrganizerEventScope<T>(
  pool: Pool, actor: Actor, token: unknown, eventUuid: string,
  action: (db: PoolClient, scope: StaffScope) => Promise<T>,
) {
  return scoped(pool, actor, token, eventUuid, "ORGANIZER", action);
}

export async function eligibleStaff(db: DB, wallet: Address): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT u.id FROM users u JOIN wallet_links w ON w.user_id=u.id
    WHERE w.address=$1 AND u.status='ACTIVE' AND EXISTS
    (SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role_name='VENUE_STAFF')`,
    [lower(wallet)],
  );
  demand(r.rows.length <= 1, "Ambiguous staff wallet", 503);
  return r.rows[0]?.id ?? null;
}
const currentEvidence = async (db: DB, eventUuid: string, scanner?: Address) =>
  (
    await db.query<Evidence>(
      `SELECT id,event_uuid,manager_deployment_uuid,event_id::text,staff_wallet,staff_user_id,
    approved,tx_hash,block_number::text,block_hash,log_index,tx_sender
    FROM event_venue_staff_assignments WHERE event_uuid=$1${scanner ? " AND staff_wallet=$2" : ""}`,
      scanner ? [eventUuid, lower(scanner)] : [eventUuid],
    )
  ).rows;

async function permission(scope: StaffScope, scanner: Address, log?: PermissionLog) {
  const live = await chainPermission(scope, scanner);
  demand(live === (log?.approved ?? false), "Scanner logs and chain membership differ", 503);
  return live;
}
const identity = (scope: StaffScope) => ({
  eventUuid: scope.eventUuid,
  managerDeploymentUuid: scope.managerDeploymentUuid,
  eventId: String(scope.eventId),
  manager: scope.manager,
  chainId: 31337,
  title: scope.row.title,
  status: ["DRAFT", "PUBLISHED", "CANCELLED", "COMPLETED"][scope.status],
  admissionOpen: scope.admissionOpen,
  canGrant: scope.eventAllowsPermission && scope.organizerHasRole,
  canRevoke: scope.organizerHasRole,
  verifiedBlock: String(scope.blockNumber),
  verifiedBlockHash: scope.blockHash,
});
async function describe(
  db: DB,
  scope: StaffScope,
  scanner: Address,
  log: PermissionLog | undefined,
  e: Evidence | undefined,
) {
  const [live, userId] = await Promise.all([permission(scope, scanner, log), eligibleStaff(db, scanner)]);
  return {
    scanner,
    chainApproved: live,
    eligible: userId !== null,
    status: assignmentStatus(scope, log, e, live, userId, scope.eventAllowsPermission),
    recorded: matchesEvidence(e, log, scope),
    assignmentId: e?.id ?? null,
    latestTxHash: log?.txHash ?? null,
    latestApproved: log?.approved ?? null,
  };
}
export async function listVenueStaff(
  pool: Pool,
  actor: Actor,
  token: unknown,
  eventUuid: string,
  offset: number,
) {
  return scoped(pool, actor, token, eventUuid, "ORGANIZER", async (db, scope) => {
    const [logs, rows] = await Promise.all([scannerLogs(scope), currentEvidence(db, eventUuid)]);
    const byWallet = new Map(rows.map((e) => [lower(e.staff_wallet), e]));
    const all = [...new Set([...logs.keys(), ...byWallet.keys()])].sort();
    const page = all.slice(offset, offset + 25);
    const assignments = [];
    for (const wallet of page)
      assignments.push(await describe(db, scope, getAddress(wallet), logs.get(wallet), byWallet.get(wallet)));
    return { ...identity(scope), assignments, nextOffset: offset + 25 < all.length ? offset + 25 : null };
  });
}
export async function prepareVenueStaff(
  pool: Pool,
  actor: Actor,
  token: unknown,
  eventUuid: string,
  change: { scanner: Address; approved: boolean },
) {
  return scoped(pool, actor, token, eventUuid, "ORGANIZER", async (db, scope) => {
    demand(scope.organizerHasRole, "Organizer no longer has the on-chain role", 403);
    if (change.approved) {
      demand(scope.eventAllowsPermission, "Event admission permissions are closed");
      demand(
        await eligibleStaff(db, change.scanner),
        "Wallet must belong to an active VENUE_STAFF account",
        403,
      );
    }
    const current = (await scannerLogs(scope, change.scanner)).get(lower(change.scanner));
    demand(
      (await permission(scope, change.scanner, current)) !== change.approved,
      "Permission already has this state; verify the latest transaction instead",
    );
    const data = scannerData(scope.eventId, change.scanner, change.approved);
    try {
      await publicClient.call({
        account: scope.organizer,
        to: scope.manager,
        data,
        value: 0n,
        blockNumber: scope.blockNumber,
      });
    } catch {
      demand(false, "Permission transaction simulation failed");
    }
    return { ...identity(scope), account: scope.organizer, to: scope.manager, data, value: "0", ...change };
  });
}

export async function reconcileVenueStaff(
  pool: Pool,
  actor: Actor,
  token: unknown,
  eventUuid: string,
  change: { scanner: Address; approved: boolean; txHash?: Hex },
) {
  return scoped(pool, actor, token, eventUuid, "ORGANIZER", async (db, scope) => {
    const log = (await scannerLogs(scope, change.scanner)).get(lower(change.scanner));
    demand(
      log && log.approved === change.approved && (!change.txHash || equal(log.txHash, change.txHash)),
      "No matching latest confirmed permission transaction; inspect the wallet and refresh",
    );
    const sender = await verifyScannerReceipt(scope, log);
    const prior = (await currentEvidence(db, eventUuid, change.scanner))[0];
    const userId = await eligibleStaff(db, change.scanner);
    if (change.approved) demand(userId, "Wallet must belong to an active VENUE_STAFF account", 403);
    const staffUserId = change.approved ? userId : (prior?.staff_user_id ?? userId);
    await db.query(
      `INSERT INTO venue_staff_permission_evidence
      (event_uuid,manager_deployment_uuid,event_id,staff_wallet,staff_user_id,approved,tx_hash,
       block_number,block_hash,log_index,tx_sender,recorded_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [
        eventUuid,
        scope.managerDeploymentUuid,
        String(scope.eventId),
        lower(change.scanner),
        staffUserId,
        log.approved,
        log.txHash,
        String(log.blockNumber),
        log.blockHash,
        log.logIndex,
        lower(sender),
        actor.userId,
      ],
    );
    const e = (await currentEvidence(db, eventUuid, change.scanner))[0];
    demand(
      matchesEvidence(e, log, scope) &&
        equal(e.tx_sender, sender) &&
        (!change.approved || e.staff_user_id === userId),
      "Permission evidence conflicts with existing history; revoke and reassign if the staff identity changed",
    );
    return { ...identity(scope), assignment: await describe(db, scope, change.scanner, log, e) };
  });
}

// Reuse the same event-specific proof when a holder prepares a credential for a named scanner.
export async function verifyStaffAssignmentAtScope(
  db: DB,
  scope: StaffScope,
  userId: string,
  scanner: Address,
  expectedAssignmentId?: string,
  requireOpen = true,
) {
  const log = (await scannerLogs(scope, scanner)).get(lower(scanner));
  const e = (await currentEvidence(db, scope.eventUuid, scanner))[0];
  const assignment = await describe(db, scope, scanner, log, e);
  demand(
    assignment.status === "ACTIVE" &&
      e?.staff_user_id === userId &&
      (!expectedAssignmentId || e.id === expectedAssignmentId),
    "No active event-specific staff assignment",
    403,
  );
  demand(!requireOpen || scope.admissionOpen, "Event admission is not open", 403);
  return e.id;
}

// S4-04 and later must call this at the point of credential use. A SQL row by
// itself never authorizes a scan, and the admission window is checked separately.
export async function requireEventStaff(
  pool: Pool,
  actor: Actor,
  token: unknown,
  eventUuid: string,
  requireOpen = true,
) {
  return scoped(pool, actor, token, eventUuid, "VENUE_STAFF", async (db, scope) => {
    const scanner = getAddress(actor.address.toLowerCase());
    const assignmentId = await verifyStaffAssignmentAtScope(
      db,
      scope,
      actor.userId,
      scanner,
      undefined,
      requireOpen,
    );
    return { scope, assignmentId, scanner, userId: actor.userId };
  });
}
