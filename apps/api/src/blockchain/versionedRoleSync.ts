import { safeNetworkError } from "./network.js";
import { assertRuntimeDatabase, isWorkerEnvironment, requireBroadcast, network } from "./network.js";
import "dotenv/config";
import pg from "pg";
import type { PoolClient } from "pg";
import { getAddress } from "viem";
import type { Hex } from "viem";
import { WorkerPacing, pauseWorker } from "./workerPacing.js";
import { pathToFileURL } from "node:url";
import { verifyVersions, readRegistered, assertVersionSnapshots } from "./deploymentRegistry.js";
import type { RegisteredDeployment, VerifiedVersions } from "./deploymentRegistry.js";
import { assertLocalSignerReady } from "./signer.js";
import { assertObservation, discoverVersionedOrganizerWallets, observeOrganizerRole, prepareOrganizerChange, verifyOrganizerReceipt } from "./versionedOrganizerRoles.js";
import type { RoleObservation } from "./versionedOrganizerRoles.js";

const { Pool } = pg;
const POLL_MS = 3000;
const BATCH_SIZE = 20;
interface Job { wallet_address: string; deployment_uuid: string; version: string; desired_authorized: boolean }
interface Attempt { id: string; wallet_address: string; deployment_uuid: string; desired_authorized: boolean; transaction_hash: Hex | null }
interface CurrentRegistry { verified: VerifiedVersions; rows: RegisteredDeployment[] }
export function sameDecision(a: Job, b: Job | undefined): boolean {
  return !!b && a.wallet_address === b.wallet_address && a.deployment_uuid === b.deployment_uuid && a.version === b.version && a.desired_authorized === b.desired_authorized;
}
export function errorDetail(error: unknown): string {
  return safeNetworkError(error);
}
async function registry(db: PoolClient): Promise<CurrentRegistry> {
  const verified = await verifyVersions();
  const rows = await readRegistered(db, verified.identities);
  await assertVersionSnapshots(verified);
  return { verified, rows };
}
function target(current: CurrentRegistry, id: string): RegisteredDeployment {
  const row = current.rows.find(d => d.id === id);
  if (!row) throw new Error("Deployment is outside the verified current registry");
  return row;
}
const key = (job: Job) => [job.wallet_address, job.deployment_uuid, job.version];
async function currentJob(db: PoolClient, job: Job): Promise<boolean> {
  const r = await db.query<Job>(`SELECT wallet_address, deployment_uuid, version::text, desired_authorized
    FROM versioned_organizer_role_sync_desired WHERE wallet_address=$1 AND deployment_uuid=$2`, key(job).slice(0,2));
  return sameDecision(job,r.rows[0]);
}
async function retryJob(db: PoolClient, job: Job, error: unknown): Promise<void> {
  await db.query(`UPDATE versioned_organizer_role_sync SET status='RETRY', last_error=$4,
    next_attempt_at=clock_timestamp()+interval '10 seconds'
    WHERE wallet_address=$1 AND deployment_uuid=$2 AND version=$3`, [...key(job),errorDetail(error)]);
}
async function markSynced(db: PoolClient, job: Job, observation: RoleObservation): Promise<void> {
  if (observation.authorized !== job.desired_authorized) throw new Error("Observed role differs from desired state");
  await assertObservation(observation);
  // Compare-and-set against current decision, not just against a stale RPC read.
  await db.query(`UPDATE versioned_organizer_role_sync j SET status='SYNCED', observed_authorized=$4,
    observed_block_number=$5, observed_block_hash=$6, checked_at=clock_timestamp(),
    next_attempt_at=clock_timestamp()+interval '30 seconds', last_error=NULL
    FROM versioned_organizer_role_sync_desired d
    WHERE j.wallet_address=$1 AND j.deployment_uuid=$2 AND j.version=$3
      AND d.wallet_address=j.wallet_address AND d.deployment_uuid=j.deployment_uuid
      AND d.version=j.version AND d.desired_authorized=$4`, [...key(job),observation.authorized,observation.blockNumber.toString(),observation.blockHash.toLowerCase()]);
}
async function recordUnknown(db: PoolClient, attemptId: string, error: unknown): Promise<void> {
  await db.query(`UPDATE versioned_organizer_role_sync_attempts SET status='UNKNOWN', error=$2,
    finished_at=clock_timestamp() WHERE id=$1 AND status IN ('STARTED','SUBMITTED','UNKNOWN')`, [attemptId,errorDetail(error)]);
}
async function finishAttempt(db: PoolClient, current: CurrentRegistry, attempt: Attempt): Promise<"CONFIRMED" | "REVERTED"> {
  if (!attempt.transaction_hash) throw new Error(`Attempt ${attempt.id} has no transaction hash; operator investigation required`);
  const deployment = target(current,attempt.deployment_uuid);
  const evidence = await verifyOrganizerReceipt(deployment,current.verified,getAddress(attempt.wallet_address),attempt.desired_authorized,attempt.transaction_hash);
  await db.query(`UPDATE versioned_organizer_role_sync_attempts SET status=$2, receipt_block_number=$3,
    receipt_block_hash=$4, error=$5, finished_at=clock_timestamp()
    WHERE id=$1 AND status IN ('STARTED','SUBMITTED','UNKNOWN')`, [attempt.id,evidence.status,evidence.blockNumber.toString(),evidence.blockHash.toLowerCase(),evidence.status === 'REVERTED' ? 'Transaction reverted' : null]);
  return evidence.status;
}
// Resolve all uncertain attempts for current deployments BEFORE any new write.
// A hashless attempt is deliberately not auto-dismissed, even with no pending nonce.
async function recoverAttempts(db: PoolClient, current: CurrentRegistry): Promise<void> {
  const pending = await db.query<Attempt>(`SELECT id::text, wallet_address, deployment_uuid, desired_authorized, transaction_hash
    FROM versioned_organizer_role_sync_attempts WHERE deployment_uuid=ANY($1::uuid[])
      AND status IN ('STARTED','SUBMITTED','UNKNOWN') ORDER BY id`, [current.rows.map(d => d.id)]);
  let blocked = false;
  for (const attempt of pending.rows) {
    try {
      const status = await finishAttempt(db,current,attempt);
      console.log(`[Versioned role sync] Recovered attempt ${attempt.id}: ${status}`);
      // A newer decision may have arrived: do not modify its version or status here.
      // Make the job due now so the current desired state is observed again.
      await db.query(`UPDATE versioned_organizer_role_sync SET next_attempt_at=clock_timestamp()
        WHERE wallet_address=$1 AND deployment_uuid=$2`, [attempt.wallet_address,attempt.deployment_uuid]);
    } catch (error) {
      await recordUnknown(db,attempt.id,error);
      console.error(`[Versioned role sync] Unresolved attempt ${attempt.id}: ${errorDetail(error)}`);
      blocked = true;
      if (network.testnet) throw error; // Avoid further RPC requests; unresolved evidence still blocks writes.
    }
  }
  if (blocked) throw new Error("Unresolved role transaction evidence; new submissions blocked");
}
async function processJob(db: PoolClient, current: CurrentRegistry, job: Job): Promise<void> {
  let attemptId: string | undefined;
  let unresolved = false;
  let submittedHash: Hex | undefined;
  try {
    const wallet = getAddress(job.wallet_address);
    let deployment = target(current,job.deployment_uuid);
    let observation = await observeOrganizerRole(deployment,current.verified,wallet);
    if (!await currentJob(db,job)) return;
    if (observation.authorized === job.desired_authorized) {
      await markSynced(db,job,observation);
      return;
    }
    // Re-validate manifests and database registry before every transaction.
    const fresh = await registry(db);
    deployment = target(fresh,job.deployment_uuid);
    observation = await observeOrganizerRole(deployment,fresh.verified,wallet);
    if (!await currentJob(db,job)) return;
    if (observation.authorized === job.desired_authorized) {
      await markSynced(db,job,observation);
      return;
    }
    const submit = await prepareOrganizerChange(deployment,fresh.verified,wallet,job.desired_authorized);
    // Atomically check the decision while creating the attempt. No database lock
    // is held across RPC submission; a later SQL change is reconciled next cycle.
    const started = await db.query<{id:string}>(`INSERT INTO versioned_organizer_role_sync_attempts
      (wallet_address,deployment_uuid,job_version,desired_authorized)
      SELECT wallet_address,deployment_uuid,version,desired_authorized
      FROM versioned_organizer_role_sync_desired
      WHERE wallet_address=$1 AND deployment_uuid=$2 AND version=$3 AND desired_authorized=$4
      RETURNING id::text`, [...key(job),job.desired_authorized]);
    if (!started.rows[0]) return;
    attemptId = started.rows[0].id;
    unresolved = true;
    const hash = await submit();
    submittedHash = hash;
    // Log before SQL update so recovery is possible if PostgreSQL disconnects.
    console.log(`[Versioned role sync] Attempt ${attemptId} v${deployment.contract_version}/${deployment.variant} ${wallet} tx=${hash}`);
    await db.query(`UPDATE versioned_organizer_role_sync_attempts SET status='SUBMITTED', transaction_hash=$2
      WHERE id=$1 AND status='STARTED'`, [attemptId,hash.toLowerCase()]);
    // Local automining normally makes the receipt available immediately. If not,
    // the next cycle reconciles the original hash; no replacement is submitted.
    const outcome = await finishAttempt(db,fresh,{id:attemptId,wallet_address:job.wallet_address,deployment_uuid:job.deployment_uuid,desired_authorized:job.desired_authorized,transaction_hash:hash});
    unresolved = false;
    if (outcome === "REVERTED") throw new Error("Organizer role transaction reverted");
    observation = await observeOrganizerRole(deployment,fresh.verified,wallet);
    await markSynced(db,job,observation);
  } catch (error) {
    if (attemptId && unresolved) {
      if (submittedHash) {
        await db.query(`UPDATE versioned_organizer_role_sync_attempts SET transaction_hash=$2, status='SUBMITTED'
          WHERE id=$1 AND status='STARTED'`, [attemptId,submittedHash.toLowerCase()]);
      }
      await recordUnknown(db,attemptId,error);
    }
    await retryJob(db,job,error);
    console.error(`[Versioned role sync] ${job.wallet_address}/${job.deployment_uuid}: ${errorDetail(error)}`);
    if (unresolved || (network.testnet && /rate limit|timed out/.test(errorDetail(error)))) throw error; // Stop new writes until recovery or cooldown.
  }
}
async function cycle(db: PoolClient, stopping: () => boolean): Promise<void> {
  const current = await registry(db);
  await recoverAttempts(db,current);
  await assertLocalSignerReady();
  for (const deployment of current.rows) {
    if (stopping()) return;
    await db.query("SELECT seed_versioned_organizer_jobs($1)",[deployment.id]);
    const discovered = await discoverVersionedOrganizerWallets(deployment,current.verified);
    await db.query(`INSERT INTO versioned_organizer_role_sync(wallet_address,deployment_uuid)
      SELECT wallet,$2 FROM unnest($1::text[]) AS t(wallet) ON CONFLICT DO NOTHING`,[discovered,deployment.id]);
  }
  const jobs = await db.query<Job>(`SELECT wallet_address,deployment_uuid,version::text,desired_authorized
    FROM versioned_organizer_role_sync_desired
    WHERE deployment_uuid=ANY($1::uuid[]) AND next_attempt_at<=clock_timestamp()
    ORDER BY CASE WHEN NOT desired_authorized AND (status<>'SYNCED' OR observed_authorized IS DISTINCT FROM false) THEN 0
      WHEN status<>'SYNCED' THEN 1 ELSE 2 END,
      next_attempt_at,wallet_address,deployment_uuid LIMIT $2`, [current.rows.map(d=>d.id),BATCH_SIZE]);
  for (const job of jobs.rows) {
    if (stopping()) break;
    await processJob(db,current,job);
  }
}
async function main(): Promise<void> {
  requireBroadcast();
  if (!isWorkerEnvironment() || process.env.ROLE_SYNC_ENABLED !== "true" || process.env.VERSIONED_ROLE_SYNC_ENABLED !== "true") throw new Error("Versioned role sync requires explicit local development opt-in");
  const pool = new Pool({max:2});
  pool.on("error", error => console.error("[Versioned role sync] Idle database connection:",error.message));
  let stopping = false;
  const shutdown = new AbortController();
  const pacing = new WorkerPacing(network.testnet, POLL_MS, 30_000);
  const stop = () => { stopping = true; shutdown.abort(); };
  process.on("SIGINT",stop); process.on("SIGTERM",stop);
  let db: PoolClient | undefined;
  let locked = false;
  let discard = false;
  try {
    db = await pool.connect();
    await assertRuntimeDatabase(db);
    // A lifetime lock (same key as legacy worker) prevents alternating workers.
    // Do not run both; the legacy worker otherwise loops waiting for this lock.
    const result = await db.query<{database:string;locked:boolean}>("SELECT current_database() AS database, pg_try_advisory_lock(604218,2) AS locked");
    locked = result.rows[0].locked;
    if (result.rows[0].database !== network.database || !locked) throw new Error("Wrong database or another role synchronization worker is active");
    const connectionLost = () => { discard = true; stop(); };
    db.on("error",connectionLost);
    console.log("[Versioned role sync] Selected-network deployment-specific worker started");
    try {
      while (!stopping) {
        let failed = false;
        try { await cycle(db,()=>stopping); }
        catch (error) { failed = true; console.error(`[Versioned role sync] Cycle deferred: ${errorDetail(error)}`); }
        if (!stopping) {
          const delay = pacing.nextDelay(failed);
          if (failed && network.testnet) console.log(`[Versioned role sync] Cooldown: ${Math.ceil(delay/1000)} seconds`);
          await pauseWorker(delay, shutdown.signal);
        }
      }
    } finally { db.removeListener("error",connectionLost); }
  } finally {
    if (db) {
      if (locked && !discard) {
        try { await db.query("SELECT pg_advisory_unlock(604218,2)"); } catch { discard = true; }
      }
      db.release(discard);
    }
    process.removeListener("SIGINT",stop); process.removeListener("SIGTERM",stop);
    await pool.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch (error) { console.error(errorDetail(error)); process.exitCode = 1; }
}
