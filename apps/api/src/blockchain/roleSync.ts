import { network } from "./network.js";
import "dotenv/config";
import pg from "pg";
import type { PoolClient } from "pg";
import { getAddress } from "viem";
import { setTimeout as sleep } from "node:timers/promises";
import { publicClient } from "./client.js";
import { assertSnapshot, getDeployment, verifyDeployments } from "./deployments.js";
import type { Variant, VerifiedDeployments } from "./deployments.js";
import { discoverOrganizerWallets, hasOrganizerRole, submitOrganizerRole } from "./organizerRoles.js";
import { assertLocalSignerReady } from "./signer.js";

const { Pool } = pg;
const pool = new Pool({ max: 2 });
pool.on("error", error => console.error("[Role sync] Idle database connection:", error.message));
const POLL_MS = 3000;
const BATCH_SIZE = 20;
let stopping = false;

interface Job {
  wallet_address: string;
  variant: Variant;
  version: string;
  desired_authorized: boolean;
}
function message(error: unknown): string {
  return (error instanceof Error ? error.message : "Unknown error").slice(0, 1000);
}

async function processJob(db: PoolClient, job: Job, verified: VerifiedDeployments) {
  const key = [job.wallet_address, job.variant, job.version];
  const deployment = getDeployment(verified.manifest, job.variant);
  const wallet = getAddress(job.wallet_address);
  let attemptId: string | undefined;
  let reverted = false;
  let observed: boolean | null = null;

  try {
    observed = await hasOrganizerRole(deployment, wallet);
    // Re-read desired state after the RPC read. If a newer SQL change was
    // queued, leave it pending for a subsequent pass.
    const current = await db.query<Job>(
      `SELECT wallet_address, variant, version::text, desired_authorized
       FROM organizer_role_sync_desired WHERE wallet_address = $1 AND variant = $2`,
      key.slice(0, 2),
    );
    if (current.rows[0]?.version !== job.version ||
        current.rows[0].desired_authorized !== job.desired_authorized) return;

    if (observed !== job.desired_authorized) {
      const attempt = await db.query<{ id: string }>(
        `INSERT INTO organizer_role_sync_attempts
           (wallet_address, variant, job_version, desired_authorized, contract_address, deployment_block_hash)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
        [...key, job.desired_authorized, deployment.address, deployment.deploymentBlockHash],
      );
      attemptId = attempt.rows[0].id;
      const hash = await submitOrganizerRole(deployment, verified, wallet, job.desired_authorized);
      console.log(`[Role sync] ${job.variant} ${wallet} transaction ${hash}`);
      await db.query(
        `UPDATE organizer_role_sync_attempts SET status = 'SUBMITTED', transaction_hash = $2 WHERE id = $1`,
        [attemptId, hash],
      );
      const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 15000 });
      if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
        throw new Error("Unexpected replacement transaction");
      }
      if (receipt.status !== "success") {
        reverted = true;
        throw new Error("Organizer role transaction reverted");
      }
      await assertSnapshot(verified);
      observed = await hasOrganizerRole(deployment, wallet);
      if (observed !== job.desired_authorized) throw new Error("Confirmed transaction but role state differs");
      await db.query(
        `UPDATE organizer_role_sync_attempts SET status = 'CONFIRMED', finished_at = clock_timestamp() WHERE id = $1`,
        [attemptId],
      );
    }

    await assertSnapshot(verified);
    // Compare-and-set: never mark a newer administrative decision synced.
    await db.query(
      `UPDATE organizer_role_sync SET status = 'SYNCED', observed_authorized = $4,
          contract_address = $5, deployment_block_hash = $6,
          checked_at = clock_timestamp(), next_attempt_at = clock_timestamp() + INTERVAL '30 seconds',
          last_error = NULL
       WHERE wallet_address = $1 AND variant = $2 AND version = $3`,
      [...key, observed, deployment.address, deployment.deploymentBlockHash],
    );
  } catch (error) {
    const detail = message(error);
    if (attemptId) {
      await db.query(
        `UPDATE organizer_role_sync_attempts SET status = $2, error = $3, finished_at = clock_timestamp()
         WHERE id = $1 AND status <> 'CONFIRMED'`,
        [attemptId, reverted ? "REVERTED" : "UNKNOWN", detail],
      );
    }
    await db.query(
      `UPDATE organizer_role_sync SET status = 'RETRY', last_error = $4,
          next_attempt_at = clock_timestamp() + INTERVAL '10 seconds'
       WHERE wallet_address = $1 AND variant = $2 AND version = $3`,
      [...key, detail],
    );
    console.error(`[Role sync] ${job.variant} ${wallet}: ${detail}`);
    // Stop this batch on uncertainty. The next cycle checks current state
    // and pending nonce before submitting anything else.
    throw error;
  }
}

async function cycle() {
  const db = await pool.connect();
  let locked = false;
  let discard = false;
  try {
    const lock = await db.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(604218, 2) AS locked",
    );
    locked = lock.rows[0].locked;
    if (!locked) return; // Another worker owns this cycle.

    await assertLocalSignerReady();
    const verified = await verifyDeployments();
    for (const deployment of verified.manifest.deployments) {
      const wallets = await discoverOrganizerWallets(deployment, verified);
      await assertSnapshot(verified);
      // Include holders granted manually (including the initial deployment grant).
      await db.query(
        `INSERT INTO organizer_role_sync (wallet_address, variant)
         SELECT wallet, $2 FROM unnest($1::text[]) AS t(wallet)
         ON CONFLICT DO NOTHING`,
        [wallets, deployment.variant],
      );
      // An intentionally redeployed contract must be checked immediately.
      await db.query(
        `UPDATE organizer_role_sync SET status = 'PENDING', next_attempt_at = clock_timestamp(),
            version = version + 1, observed_authorized = NULL, checked_at = NULL,
            contract_address = $2, deployment_block_hash = $3, last_error = NULL
         WHERE variant = $1 AND (contract_address IS DISTINCT FROM $2 OR deployment_block_hash IS DISTINCT FROM $3)`,
        [deployment.variant, deployment.address, deployment.deploymentBlockHash],
      );
    }
    const result = await db.query<Job>(
      `SELECT wallet_address, variant, version::text, desired_authorized
       FROM organizer_role_sync_desired
       WHERE next_attempt_at <= clock_timestamp()
       ORDER BY CASE WHEN status <> 'SYNCED' AND NOT desired_authorized THEN 0
                     WHEN status <> 'SYNCED' THEN 1 ELSE 2 END,
                next_attempt_at, wallet_address, variant LIMIT $1`,
      [BATCH_SIZE],
    );
    for (const job of result.rows) {
      if (stopping) break;
      await processJob(db, job, verified);
    }
  } finally {
    if (locked) {
      try { await db.query("SELECT pg_advisory_unlock(604218, 2)"); }
      catch { discard = true; }
    }
    db.release(discard);
  }
}

async function main() {
  // Never run this worker against the isolated API test databases.
  if (network.testnet || process.env.PGDATABASE !== "proleticket" ||
      process.env.PGHOST !== "127.0.0.1" || process.env.ROLE_SYNC_ENABLED !== "true" ||
      process.env.NODE_ENV !== "development") {
    throw new Error("Enable role sync only for the local proleticket development database");
  }
  const check = await pool.query<{ database: string }>("SELECT current_database() AS database");
  if (check.rows[0].database !== "proleticket") throw new Error("Unexpected database");
  process.on("SIGINT", () => { stopping = true; });
  process.on("SIGTERM", () => { stopping = true; });
  console.log("[Role sync] Local organizer reconciliation worker started");
  while (!stopping) {
    try { await cycle(); }
    catch (error) { console.error(`[Role sync] Cycle deferred: ${message(error)}`); }
    if (!stopping) await sleep(POLL_MS);
  }
}

try { await main(); }
catch (error) { console.error(message(error)); process.exitCode = 1; }
finally { await pool.end(); }
