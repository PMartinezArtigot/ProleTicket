import { safeNetworkError } from "../blockchain/network.js";
import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { getAddress } from "viem";
import type { Hex } from "viem";
import { requireSession, requireRole, requireTrustedOrigin } from "../middleware/authorize.js";
import { readSession, SESSION_COOKIE } from "../auth/session.js";
import type { AuthenticatedUser } from "../auth/session.js";
import { CHAIN_ID, publicClient } from "../blockchain/client.js";
import { VARIANTS, getDeployment, verifyDeployments, assertSnapshot } from "../blockchain/deployments.js";
import { configSchema, createData, actionData, assertDeployment, assertOrganizer,
  currentPolicy, verifyEventTransaction, EventError } from "../blockchain/eventTransactions.js";
import type { EventRecord, Action } from "../blockchain/eventTransactions.js";

const identity = { expectedUserId: z.string().uuid(), expectedWallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/) };
const createSchema = z.object({ ...identity, variant: z.enum(VARIANTS),
  title: z.string().trim().min(1).max(120), venue: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000), config: configSchema }).strict();
const prepareSchema = z.object({ ...identity, action: z.enum(["CREATE", "PUBLISH"]) }).strict();
const confirmSchema = prepareSchema.extend({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).strict();
const listSchema = z.object({ offset: z.coerce.number().int().min(0).max(100000).default(0) }).strict();
function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new EventError(400, "Invalid event request or ticketing configuration");
  return result.data;
}
function actor(res: Response): AuthenticatedUser {
  const user = res.locals.auth as AuthenticatedUser;
  if (user.chainId !== CHAIN_ID) throw new EventError(409, "Authenticate on the configured network");
  return user;
}
function expectIdentity(user: AuthenticatedUser, body: { expectedUserId: string; expectedWallet: string }) {
  if (user.userId !== body.expectedUserId || user.address.toLowerCase() !== body.expectedWallet.toLowerCase()) {
    throw new EventError(409, "Authenticated wallet or account changed; sign in again");
  }
}
async function owned(db: Pool | PoolClient, user: AuthenticatedUser, id: string, lock = false): Promise<EventRecord> {
  const result = await db.query<EventRecord>(`SELECT * FROM events WHERE contract_version=1 AND id=$1 AND organizer_user_id=$2 AND organizer_wallet=$3${lock ? " FOR UPDATE" : ""}`,
    [id, user.userId, user.address.toLowerCase()]);
  if (!result.rows[0]) throw new EventError(404, "Event not found");
  return result.rows[0];
}
// Do not hold database locks during network calls. Recheck session and role before committing writes.
async function write<T>(pool: Pool, req: Request, user: AuthenticatedUser, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    // Same lock as existing admin mutations; always acquire before user-row lock.
    await client.query("SELECT pg_advisory_xact_lock(604218, 1)");
    await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.userId]);
    const current = await readSession(client, req.cookies?.[SESSION_COOKIE]);
    if (!current || current.userId !== user.userId || current.address.toLowerCase() !== user.address.toLowerCase() || current.chainId !== CHAIN_ID) {
      throw new EventError(401, "Session no longer available");
    }
    if (!current.roles.includes("ORGANIZER")) throw new EventError(403, "Organizer role no longer assigned");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}
const route = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => async (req, res) => {
  try { await fn(req, res); }
  catch (error) {
    if (error instanceof EventError) { res.status(error.status).json({ error: error.message }); return; }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      res.status(409).json({ error: "Transaction or on-chain event is already linked to another event record" }); return;
    }
    console.error("[Events]", safeNetworkError(error));
    res.status(503).json({ error: "Event service unavailable; preserve any transaction hash and retry verification" });
  }
};
function confirmedHash(row: EventRecord, action: Action) { return action === "CREATE" ? row.creation_tx_hash : row.publication_tx_hash; }

export function createEventsRouter(pool: Pool) {
  const router = Router();
  router.use(requireSession(pool), requireRole("ORGANIZER"), requireTrustedOrigin(new URL(process.env.APP_ORIGIN ?? "http://localhost:5173")));

  router.get("/mine", route(async (req, res) => {
    const user = actor(res);
    const { offset } = parse(listSchema, req.query);
    const result = await pool.query<EventRecord>(`SELECT * FROM events WHERE contract_version=1 AND organizer_user_id=$1 AND organizer_wallet=$2
      ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET $3`, [user.userId,user.address.toLowerCase(),offset]);
    const rows = result.rows.slice(0,20);
    const attempts = await pool.query(`SELECT event_uuid,action,tx_hash,status,detail,created_at,checked_at
      FROM event_transaction_attempts WHERE event_uuid=ANY($1::uuid[]) ORDER BY created_at DESC`, [rows.map(r=>r.id)]);
    let verified: Awaited<ReturnType<typeof verifyDeployments>> | null = null;
    try { verified = await verifyDeployments(); } catch { /* Still display saved records for recovery. */ }
    const snapshot = verified;
    const events = await Promise.all(rows.map(async row => {
      let chainStatus = "UNAVAILABLE";
      if (snapshot) {
        try {
          assertDeployment(row,snapshot);
          chainStatus = (await currentPolicy(row,snapshot)) ?? "PENDING_CREATE";
        } catch (error) { chainStatus = error instanceof EventError ? "STALE" : "UNAVAILABLE"; }
      }
      return { ...row, chainStatus, attempts: attempts.rows.filter(a => a.event_uuid === row.id) };
    }));
    // A chain change during enumeration invalidates the displayed snapshot.
    if (snapshot) {
      try { await assertSnapshot(snapshot); } catch { for (const e of events) e.chainStatus = "UNAVAILABLE"; }
    }
    res.json({ userId:user.userId, address:user.address, chainId:user.chainId, events, hasMore:result.rows.length>20 });
  }));

  // Save metadata before presenting a transaction for signature.
  router.post("/", route(async (req, res) => {
    const user = actor(res), body = parse(createSchema, req.body);
    expectIdentity(user,body);
    const verified = await verifyDeployments();
    await assertOrganizer(verified,body.variant,getAddress(user.address));
    const d = getDeployment(verified.manifest,body.variant);
    const data = createData(body.config);
    // Simulate exactly what the wallet will submit, with no ether value.
    try { await publicClient.call({ account:getAddress(user.address), to:d.address, data, blockNumber:verified.blockNumber }); }
    catch { throw new EventError(409,"Creation simulation failed: check dates, policy and current permissions"); }
    await assertSnapshot(verified);
    const row = await write(pool,req,user,async client => {
      const result = await client.query<EventRecord>(`INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,
        genesis_block_hash,deployment_block_hash,title,venue,description,config,creation_data)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12) RETURNING *`,
        [user.userId,user.address.toLowerCase(),body.variant,CHAIN_ID,d.address.toLowerCase(),verified.manifest.genesisBlockHash,
          d.deploymentBlockHash,body.title,body.venue,body.description,JSON.stringify(body.config),data]);
      return result.rows[0];
    });
    res.status(201).json({ event:row });
  }));

  router.post("/:id/prepare", route(async (req,res) => {
    const user=actor(res), body=parse(prepareSchema,req.body), id=parse(z.string().uuid(),req.params.id);
    expectIdentity(user,body);
    const row=await owned(pool,user,id);
    if (confirmedHash(row,body.action)) throw new EventError(409,"Operation already confirmed");
    const pending=await pool.query("SELECT 1 FROM event_transaction_attempts WHERE event_uuid=$1 AND action=$2 AND status='PENDING' LIMIT 1",[id,body.action]);
    if (pending.rowCount) throw new EventError(409,"Unresolved transaction; verify its hash before sending again");
    const verified=await verifyDeployments();
    const d=assertDeployment(row,verified);
    await assertOrganizer(verified,row.variant,getAddress(user.address));
    const status=await currentPolicy(row,verified);
    if (body.action==="PUBLISH" && status!=="DRAFT") throw new EventError(409,"Only a verified on-chain draft can be published");
    const data=actionData(row,body.action);
    if (body.action==="CREATE" && data!==row.creation_data) throw new EventError(409,"Stored creation calldata differs");
    try { await publicClient.call({account:getAddress(user.address),to:d.address,data,blockNumber:verified.blockNumber}); }
    catch { throw new EventError(409,"Transaction simulation failed: check current policy, times and permissions"); }
    await assertSnapshot(verified);
    res.json({ eventId:id,action:body.action,chainId:CHAIN_ID,account:getAddress(user.address),to:d.address,data,value:"0" });
  }));

  router.post("/:id/confirm", route(async (req,res) => {
    const user=actor(res), body=parse(confirmSchema,req.body), id=parse(z.string().uuid(),req.params.id);
    expectIdentity(user,body);
    const action:Action=body.action, hash=body.txHash.toLowerCase() as Hex;
    // Persist the candidate even if the RPC node is offline. It is not authoritative yet.
    const row=await write(pool,req,user,async client=>{
      const event=await owned(client,user,id,true);
      if (action==="PUBLISH" && !event.event_id) throw new EventError(409,"Confirm creation first");
      const existing=confirmedHash(event,action);
      if (existing && existing!==hash) throw new EventError(409,"A different transaction is already confirmed");
      await client.query(`INSERT INTO event_transaction_attempts(event_uuid,action,tx_hash) VALUES($1,$2,$3)
        ON CONFLICT(event_uuid,action,tx_hash) DO NOTHING`,[id,action,hash]);
      return event;
    });
    const verified=await verifyDeployments();
    const evidence=await verifyEventTransaction(row,action,hash,verified);
    await assertSnapshot(verified);
    await write(pool,req,user,async client=>{
      const locked=await owned(client,user,id,true);
      const existing=confirmedHash(locked,action);
      if (existing && existing!==hash) throw new EventError(409,"A different transaction is already confirmed");
      if (existing && evidence.status!=="CONFIRMED") throw new EventError(409,"Previously confirmed evidence is no longer verifiable; investigate deployment history");
      if (evidence.status==="CONFIRMED") {
        if (action==="CREATE") await client.query(`UPDATE events SET event_id=$2,creation_tx_hash=$3,creation_block_number=$4,creation_block_hash=$5 WHERE id=$1`,
          [id,evidence.eventId,hash,evidence.blockNumber,evidence.blockHash]);
        else await client.query(`UPDATE events SET publication_tx_hash=$2,publication_block_number=$3,publication_block_hash=$4 WHERE id=$1`,
          [id,hash,evidence.blockNumber,evidence.blockHash]);
      }
      await client.query(`UPDATE event_transaction_attempts SET status=$4,detail=$5,checked_at=clock_timestamp()
        WHERE event_uuid=$1 AND action=$2 AND tx_hash=$3`,[id,action,hash,evidence.status,"detail" in evidence?evidence.detail:null]);
    });
    res.status(evidence.status==="PENDING"?202:200).json({ ...evidence, txHash:hash });
  }));
  return router;
}
