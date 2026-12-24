import { safeNetworkError } from "../blockchain/network.js";
import { CHAIN_ID } from "../blockchain/network.js";
import { Router } from "express";
import type { ErrorRequestHandler, Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { requireSession, requireRole } from "../middleware/authorize.js";
import { verifiedRegistry, assertVersionSnapshots } from "../blockchain/deploymentRegistry.js";
import type { RegisteredDeployment } from "../blockchain/deploymentRegistry.js";
import { publicClient } from "../blockchain/client.js";

export const STALE_AFTER_MS = 60_000;
type StoredStatus = "PENDING" | "SYNCED" | "RETRY";
export type DisplayStatus = StoredStatus | "STALE" | "UNAVAILABLE";
export type Observation = {
  storedStatus: StoredStatus | null;
  desiredAuthorized: boolean;
  observedAuthorized: boolean | null;
  checkedAt: Date | null;
  observedBlockNumber: string | null;
  observedBlockHash: string | null;
  hasUnresolvedAttempt: boolean;
};
export function classifyStatus(o: Observation, asOf: Date): DisplayStatus {
  if (o.storedStatus === null) return "UNAVAILABLE";
  if (o.storedStatus === "RETRY") return "RETRY";
  if (o.storedStatus === "PENDING" || o.hasUnresolvedAttempt) return "PENDING";
  if (o.observedAuthorized === null || !o.checkedAt ||
      o.observedBlockNumber === null || !o.observedBlockHash) return "STALE";
  if (o.observedAuthorized !== o.desiredAuthorized) return "PENDING";
  const age = asOf.getTime() - o.checkedAt.getTime();
  return !Number.isFinite(age) || age < 0 || age > STALE_AFTER_MS ? "STALE" : "SYNCED";
}

type Deployment = Pick<RegisteredDeployment, "id" | "deployment_id" | "contract_version" |
  "variant" | "chain_id" | "contract_address" | "deployment_block_hash" | "deployment_block_number">;
export interface RegistrySnapshot {
  rows: Deployment[];
  assertCurrent(): Promise<void>;
}
export interface StatusDependencies {
  loadRegistry(pool: Pool): Promise<RegistrySnapshot>;
  canonicalBlock(number: bigint): Promise<string | null>;
}
const defaults: StatusDependencies = {
  async loadRegistry(pool) {
    const v = await verifiedRegistry(pool);
    return { rows: v.rows, assertCurrent: () => assertVersionSnapshots(v) };
  },
  async canonicalBlock(blockNumber) {
    return (await publicClient.getBlock({ blockNumber })).hash;
  },
};
interface StatusRow extends Observation {
  walletAddress: string | null;
  deploymentUuid: string | null;
  hasError: boolean;
  asOf: Date;
}

// One SQL statement reads wallet links, desired authorization, and jobs from
// the same PostgreSQL snapshot. The cross product includes missing jobs.
// UUIDs originate only from the verified current registry, not request input.
const statusSql = `SELECT w.address AS "walletAddress", dep.id AS "deploymentUuid",
  (u.status = 'ACTIVE' AND EXISTS (
    SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role_name='ORGANIZER'
  )) AS "desiredAuthorized",
  j.status AS "storedStatus", j.observed_authorized AS "observedAuthorized",
  j.checked_at AS "checkedAt", j.observed_block_number::text AS "observedBlockNumber",
  j.observed_block_hash AS "observedBlockHash", (j.last_error IS NOT NULL) AS "hasError",
  EXISTS (SELECT 1 FROM versioned_organizer_role_sync_attempts a
    WHERE a.wallet_address=w.address AND a.deployment_uuid=dep.id
      AND a.status IN ('STARTED','SUBMITTED','UNKNOWN')) AS "hasUnresolvedAttempt",
  statement_timestamp() AS "asOf"
FROM users u
LEFT JOIN wallet_links w ON w.user_id=u.id
LEFT JOIN unnest($2::uuid[]) AS dep(id) ON w.address IS NOT NULL
LEFT JOIN versioned_organizer_role_sync j ON j.wallet_address=w.address AND j.deployment_uuid=dep.id
WHERE u.id=$1
ORDER BY w.address, dep.id`;

export async function readRoleSyncStatus(pool: Pool, userId: string, deps: StatusDependencies = defaults) {
  const registry = await deps.loadRegistry(pool);
  const byId = new Map(registry.rows.map(d => [d.id,d]));
  const pairs = new Set(registry.rows.map(d => `${d.contract_version}:${d.variant}`));
  if (registry.rows.length !== 4 || byId.size !== 4 || pairs.size !== 4 ||
      !["1:ERC721","1:ERC1155","2:ERC721","2:ERC1155"].every(p => pairs.has(p)) ||
      registry.rows.some(d => d.chain_id !== CHAIN_ID) ||
      new Set(registry.rows.map(d => d.contract_address.toLowerCase())).size !== 4) {
    throw new Error("Incomplete current deployment registry");
  }
  const result = await pool.query<StatusRow>(statusSql,[userId,[...byId.keys()]]);
  if (result.rows.length === 0) return null;
  const asOf = result.rows[0].asOf;
  // Coalesce block reads for observations at the same height. A failed block
  // lookup is not evidence that the observation is still canonical.
  const blocks = new Map<string,Promise<string | null>>();
  async function canonical(o: Observation, d: Deployment) {
    const n = o.observedBlockNumber!;
    if (BigInt(n) < BigInt(d.deployment_block_number)) return false;
    let pending = blocks.get(n);
    if (!pending) {
      pending = deps.canonicalBlock(BigInt(n)).catch(() => null);
      blocks.set(n,pending);
    }
    return (await pending)?.toLowerCase() === o.observedBlockHash?.toLowerCase();
  }
  const jobs = await Promise.all(result.rows.filter(r => r.walletAddress !== null).map(async r => {
    const d = byId.get(r.deploymentUuid ?? "");
    if (!d) throw new Error("Unexpected deployment in synchronization status");
    let status = classifyStatus(r,asOf);
    if (status === "SYNCED" && !(await canonical(r,d))) status = "STALE";
    return {
      walletAddress: r.walletAddress!, deploymentUuid: d.id, deploymentId: d.deployment_id,
      contractVersion: d.contract_version, variant: d.variant, chainId: d.chain_id,
      contractAddress: d.contract_address, deploymentBlockHash: d.deployment_block_hash,
      desiredAuthorized: r.desiredAuthorized, observedAuthorized: r.observedAuthorized,
      observedBlockNumber: r.observedBlockNumber, observedBlockHash: r.observedBlockHash,
      checkedAt: r.checkedAt?.toISOString() ?? null, status,
      hasError: r.hasError, hasUnresolvedAttempt: r.hasUnresolvedAttempt,
    };
  }));
  const wallets = new Set(jobs.map(j => j.walletAddress));
  if (jobs.length !== wallets.size * 4 || new Set(jobs.map(j => `${j.walletAddress}:${j.deploymentUuid}`)).size !== jobs.length) {
    throw new Error("Incomplete synchronization status result");
  }
  await registry.assertCurrent();
  jobs.sort((a,b) => a.walletAddress.localeCompare(b.walletAddress) || a.contractVersion-b.contractVersion || a.variant.localeCompare(b.variant));
  return { userId: userId.toLowerCase(), asOf: asOf.toISOString(), deploymentCount: 4, staleAfterSeconds: STALE_AFTER_MS/1000, jobs };
}

function unavailable(res: Response, error: unknown) {
  console.error("[Role sync status]", safeNetworkError(error));
  res.status(503).json({status:"UNAVAILABLE",error:"Current deployment or synchronization status unavailable"});
}

export function createRoleSyncStatusRouter(pool: Pool, deps: StatusDependencies = defaults) {
  const router = Router();
  router.use((_req,res,next) => { res.set("Cache-Control","no-store"); next(); });
  router.use(requireSession(pool), requireRole("ADMINISTRATOR"));
  router.get("/users/:userId", async (req,res) => {
    const parsed = z.string().uuid().safeParse(req.params.userId);
    if (!parsed.success) { res.status(400).json({error:"Invalid user identifier"}); return; }
    try {
      const status = await readRoleSyncStatus(pool,parsed.data,deps);
      if (!status) { res.status(404).json({error:"User not found"}); return; }
      res.json(status);
    } catch (error) {
      unavailable(res,error);
    }
  });
  // Also sanitize database failures raised by the asynchronous auth middleware.
  const handleError: ErrorRequestHandler = (error,_req,res,next) => {
    if (res.headersSent) { next(error); return; }
    unavailable(res,error);
  };
  router.use(handleError);
  return router;
}
