import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readNetwork } from "../src/blockchain/network.js";
import { snapshotAcceptable } from "../src/blockchain/client.js";
import { logRanges } from "../src/blockchain/logRanges.js";
import type { Hex } from "viem";

const keys = Array.from({ length: 4 }, () => generatePrivateKey());
const wallets = keys.map(privateKeyToAccount);
const testnetEnv = {
  PT_NETWORK: "arbitrum-sepolia",
  PT_TESTNET_ENABLED: "YES",
  NODE_ENV: "development",
  MOCK_PAYMENTS_ONLY: "true",
  PGHOST: "127.0.0.1",
  PGDATABASE: "proleticket_arbitrum_sepolia",
  PT_DEPLOY_ADMIN_ADDRESS: wallets[0].address,
  PT_MINTER_ADDRESS: wallets[1].address,
  PT_RESALE_RELAYER_ADDRESS: wallets[2].address,
  PT_RESALE_SETTLER_ADDRESS: wallets[3].address,
};

test("local default is unchanged and isolated from the testnet database", () => {
  const local = readNetwork({});
  assert.equal(local.chainId, 31337);
  assert.equal(local.rpc, "http://127.0.0.1:8545");
  assert.equal(local.artifactDir, "artifacts");
  assert.equal(local.logRpc, local.rpc);
  assert.equal(
    readNetwork({ ARBITRUM_SEPOLIA_LOG_RPC_URL: "https://logs.example" })
      .logRpc,
    local.rpc,
  );
  assert.throws(() => readNetwork({ PGDATABASE: testnetEnv.PGDATABASE }));
  assert.throws(() => readNetwork({ PT_NETWORK: "mainnet" }));
  assert.throws(() => readNetwork({ LOCAL_RPC_URL: "https://example.com" }));
});

test("testnet requires opt-in, dedicated database and public-only configuration", () => {
  const p = readNetwork(testnetEnv);
  assert.equal(p.chainId, 421614);
  assert.equal(p.artifactDir, ".arbitrum/artifacts");
  assert.equal(p.logRpc, p.rpc);
  for (const delta of [
    { PT_TESTNET_ENABLED: "NO" },
    { NODE_ENV: "production" },
    { MOCK_PAYMENTS_ONLY: "false" },
    { PGHOST: "localhost" },
    { PGDATABASE: "proleticket" },
    { PGSERVICE: "other" },
    { PGPORT: "5433" },
    { EVENT_MANAGER_MANIFEST_PATH: "local.json" },
    { EVENT_MANAGER_V2_MANIFEST_PATH: "local.json" },
    { TICKET_PASSES_MANIFEST_PATH: "local.json" },
    { ARBITRUM_SEPOLIA_RPC_URL: "http://example.com" },
    { ARBITRUM_SEPOLIA_RPC_URL: "https://user:pass@example.com" },
    { ARBITRUM_SEPOLIA_LOG_RPC_URL: "http://example.com" },
    { ARBITRUM_SEPOLIA_LOG_RPC_URL: "https://user:pass@example.com" },
    { ARBITRUM_SEPOLIA_LOG_RPC_URL: "https://example.com/rpc#fragment" },
    { PT_RESALE_RELAYER_ADDRESS: wallets[0].address },
    { PT_MINTER_ADDRESS: "0x0000000000000000000000000000000000000000" },
    { PT_DEPLOY_ADMIN_ADDRESS: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266" },
    { PT_RESALE_SETTLER_ADDRESS: "" },
  ])
    assert.throws(() => readNetwork({ ...testnetEnv, ...delta }));
  assert.equal(
    readNetwork({
      ...testnetEnv,
      ARBITRUM_SEPOLIA_RPC_URL: "https://example.com/rpc",
    }).rpc,
    "https://example.com/rpc",
  );
});

test("snapshot policy keeps local exact head and testnet canonical bounded age", () => {
  const hash = ("0x" + "ab".repeat(32)) as Hex,
    other = ("0x" + "cd".repeat(32)) as Hex;
  const snapshot = { number: 100n, hash, timestamp: 1000n };
  const moved = { number: 120n, hash: other, timestamp: 1060n };
  assert.equal(snapshotAcceptable(false, snapshot, snapshot, hash), true);
  assert.equal(snapshotAcceptable(false, snapshot, moved, hash), false);
  assert.equal(snapshotAcceptable(true, snapshot, moved, hash), true);
  assert.equal(
    snapshotAcceptable(true, snapshot, { ...moved, timestamp: 1061n }, hash),
    false,
  );
  assert.equal(
    snapshotAcceptable(true, { ...snapshot, hash: other }, moved, hash),
    false,
  );
  assert.equal(
    snapshotAcceptable(true, snapshot, { ...moved, number: 99n }, hash),
    false,
  );
  assert.equal(
    snapshotAcceptable(true, snapshot, { ...moved, number: 100n }, hash),
    false,
  );
});

test("bounded log ranges include every block exactly once", () => {
  assert.deepEqual(logRanges(2n, 12n, 5n), [
    [2n, 6n],
    [7n, 11n],
    [12n, 12n],
  ]);
  assert.deepEqual(logRanges(7n, 7n), [[7n, 7n]]);
  assert.throws(() => logRanges(0n, 2_000_000n));
  assert.throws(() => logRanges(5n, 4n));
});

test("testnet process isolates chain signatures, keys, cookies, database and broadcasts", () => {
  const code = `
    import assert from "node:assert/strict";
    import { generatePrivateKey,privateKeyToAccount } from "viem/accounts";
    import { recoverTypedDataAddress } from "viem";
    import { CHAIN_ID,network,requireBroadcast,signerAccount,assertRuntimeDatabase,safeNetworkError } from "./src/blockchain/network.ts";
    import { listingTypedData,verifySellerSignature } from "./src/blockchain/resaleIntents.ts";
    import { typedCredential } from "./src/blockchain/admissionCredentialPolicy.ts";
    import { publicClient,currentSnapshot } from "./src/blockchain/client.ts";
    assert.equal(CHAIN_ID,421614);
    assert.equal(publicClient.chain.id,421614);
    const {SESSION_COOKIE,CHALLENGE_COOKIE}=await import("./src/auth/session.ts");
    assert.equal(SESSION_COOKIE,"pt_testnet_session"); assert.equal(CHALLENGE_COOKIE,"pt_testnet_challenge");
    assert.throws(requireBroadcast);
    process.env.PT_TESTNET_BROADCAST="YES"; requireBroadcast();
    assert.equal(signerAccount("admin",process.env.EPHEMERAL_ADMIN_TEST_KEY,"test").address,network.accounts.admin);
    assert.throws(()=>signerAccount("minter",process.env.EPHEMERAL_ADMIN_TEST_KEY,"test"));
    const db = {query:async(sql)=>({rows:sql.includes("current_database")?[{name:network.database,host:"127.0.0.1"}]:[{chain_id:421614}]})};
    await assertRuntimeDatabase(db);
    await assert.rejects(assertRuntimeDatabase({query:async()=>({rows:[{name:"proleticket",host:"127.0.0.1"}]})}));
    assert.equal(safeNetworkError(new Error("https://secret.example/rpc")),"Testnet operation failed; inspect public transaction evidence");
    const account=privateKeyToAccount(generatePrivateKey());
    const key="0x"+"ab".repeat(32);
    const binding={chainId:421614,marketplace:network.accounts.admin,ticket:network.accounts.minter,deploymentKey:key};
    const intent={seller:account.address,tokenId:1n,priceMinor:100n,expiresAt:200n,nonce:0n,deadline:150n};
    const data=listingTypedData(binding,intent);
    assert.equal(data.domain.chainId,421614);
    await verifySellerSignature(data,await account.signTypedData(data));
    await assert.rejects(verifySellerSignature(data,await account.signTypedData({...data,domain:{...data.domain,chainId:31337}})));
    assert.throws(()=>listingTypedData({...binding,chainId:31337},intent));
    const admission=typedCredential({controller:network.accounts.admin,ticket:network.accounts.minter,deploymentKey:key},
      {eventId:1n,tokenId:1n,holder:account.address,scanner:network.accounts.settler,challenge:key,issuedAt:100n,deadline:150n,benefitBit:0n});
    assert.equal(admission.domain.chainId,421614);
    const sig=await account.signTypedData(admission);
    assert.equal(await recoverTypedDataAddress({...admission,signature:sig}),account.address);
    assert.notEqual(await recoverTypedDataAddress({...admission,domain:{...admission.domain,chainId:31337},signature:sig}),account.address);
    const now=BigInt(Math.floor(Date.now()/1000));
    const original={number:1n,hash:key,timestamp:now};
    const latest={number:2n,hash:"0x"+"cd".repeat(32),timestamp:now};
    publicClient.getBlock=async(arg)=>arg.blockTag==="latest"?latest:original;
    assert.equal((await currentSnapshot(1n,key)).number,2n);
    await assert.rejects(currentSnapshot(1n,latest.hash));
  `;
  const env = {
    ...testnetEnv,
    PT_TESTNET_BROADCAST: "NO",
    EPHEMERAL_ADMIN_TEST_KEY: keys[0],
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DOTENV_CONFIG_PATH: "/dev/null",
    DOTENV_CONFIG_QUIET: "true",
  };
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", code],
    {
      env,
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("split RPC log scan verifies chain, canonical boundaries, cache and complete pages", () => {
  const code = `
    import assert from "node:assert/strict";
    import { publicClient,logClient } from "./src/blockchain/client.ts";
    import { network,safeNetworkError } from "./src/blockchain/network.ts";
    import { scanLogs } from "./src/blockchain/logRanges.ts";
    assert.notEqual(publicClient,logClient);
    assert.equal(network.rpc,"https://archive.example/rpc");
    assert.equal(network.logRpc,"https://logs.example/rpc");
    const hash=n=>"0x"+n.toString(16).padStart(64,"0");
    const block=async({blockNumber})=>({number:blockNumber,hash:hash(blockNumber)});
    publicClient.getChainId=async()=>421614;
    logClient.getChainId=async()=>421614;
    publicClient.getBlock=block;
    logClient.getBlock=block;
    const ranges=[];
    const query=async(a,b,client)=>{
      assert.equal(client,logClient);
      ranges.push([a,b]);
      return [a];
    };
    assert.deepEqual(await scanLogs("normal",1n,5003n,query),[1n,5001n]);
    assert.deepEqual(ranges,[[1n,5000n],[5001n,5003n]]);
    ranges.length=0;
    assert.deepEqual(await scanLogs("normal",1n,5007n,query),[1n,5001n,5004n]);
    assert.deepEqual(ranges,[[5004n,5007n]]);
    ranges.length=0;
    logClient.getChainId=async()=>42161;
    await assert.rejects(scanLogs("mainnet",1n,2n,query),/chain or genesis mismatch/);
    assert.equal(ranges.length,0);
    logClient.getChainId=async()=>421614;
    logClient.getBlock=async(arg)=>arg.blockNumber===0n?{number:0n,hash:hash(100n)}:block(arg);
    await assert.rejects(scanLogs("foreign",1n,2n,query),/chain or genesis mismatch/);
    assert.equal(ranges.length,0);
    logClient.getBlock=async(arg)=>arg.blockNumber===2n?{number:2n,hash:hash(100n)}:block(arg);
    await assert.rejects(scanLogs("divergent",1n,2n,query),/pinned block mismatch/);
    assert.equal(ranges.length,0);
    logClient.getBlock=block;
    await assert.rejects(scanLogs("reorg",1n,2n,async(a,b,c)=>{
      logClient.getBlock=async(arg)=>arg.blockNumber===2n?{number:2n,hash:hash(100n)}:block(arg);
      return query(a,b,c);
    }),/scan block changed/);
    logClient.getBlock=block;
    ranges.length=0;
    await assert.rejects(scanLogs("partial",1n,5003n,async(a,b,c)=>{
      if(a>5000n) throw new Error("RPC failed");
      return query(a,b,c);
    }),/RPC failed/);
    ranges.length=0;
    assert.deepEqual(await scanLogs("partial",1n,5003n,query),[1n,5001n]);
    assert.deepEqual(ranges,[[1n,5000n],[5001n,5003n]]);
    const secret="https://secret.example/API_KEY";
    assert.equal(safeNetworkError(new Error("RPC failure",{cause:new Error("Block range limit exceeded "+secret)})),
      "Testnet RPC log block-range limit exceeded; check ARBITRUM_SEPOLIA_LOG_RPC_URL");
    assert.equal(safeNetworkError(new Error("Provider error",{cause:new Error("Historical state unavailable "+secret)})),
      "Testnet RPC historical state unavailable; check archive RPC");
    assert.equal(safeNetworkError(new Error("Too many requests "+secret)),
      "Testnet RPC rate limit exceeded; retry after a short pause");
    assert.equal(safeNetworkError(Object.assign(new Error("password "+secret),{code:"28P01"})),
      "Testnet PostgreSQL authentication failed (28P01)");
    console.log("split RPC tests passed");
  `;
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", code],
    {
      env: {
        ...testnetEnv,
        ARBITRUM_SEPOLIA_RPC_URL: "https://archive.example/rpc",
        ARBITRUM_SEPOLIA_LOG_RPC_URL: "https://logs.example/rpc",
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DOTENV_CONFIG_PATH: "/dev/null",
        DOTENV_CONFIG_QUIET: "true",
      },
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("write RPC is optional, HTTPS-only and isolated from local Hardhat", () => {
  const local = readNetwork({
    ARBITRUM_SEPOLIA_WRITE_RPC_URL: "https://writes.example",
  });
  assert.equal(local.writeRpc, local.rpc);
  const defaults = readNetwork(testnetEnv);
  assert.equal(defaults.writeRpc, defaults.rpc);
  const p = readNetwork({
    ...testnetEnv,
    ARBITRUM_SEPOLIA_RPC_URL: "https://archive.example",
    ARBITRUM_SEPOLIA_LOG_RPC_URL: "https://logs.example",
    ARBITRUM_SEPOLIA_WRITE_RPC_URL: "https://writes.example",
  });
  assert.equal(p.writeRpc, "https://writes.example");
  assert.equal(p.rpc, "https://archive.example");
  for (const endpoint of [
    "http://writes.example",
    "https://user:pass@writes.example",
    "https://writes.example/#fragment",
    "not-a-url",
  ])
    assert.throws(() =>
      readNetwork({ ...testnetEnv, ARBITRUM_SEPOLIA_WRITE_RPC_URL: endpoint }),
    );
});

test("split broadcast verifies intent, chain, genesis, nonce, hash and canonical receipt; no writes on failure", () => {
  const code = `
    import assert from "node:assert/strict";
    import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
    import { keccak256 } from "viem";
    import { publicClient, logClient, broadcastClient } from "./src/blockchain/client.ts";
    import { sendSignedTransaction, waitForOperationalReceipt, assertBroadcastNonce } from "./src/blockchain/broadcast.ts";
    import { network } from "./src/blockchain/network.ts";
    assert.notEqual(publicClient,broadcastClient);
    assert.equal(broadcastClient,logClient);
    const acct=privateKeyToAccount(process.env.EPHEMERAL_ADMIN_TEST_KEY);
    const tx={type:"legacy",chainId:421614,nonce:16,gas:21000n,gasPrice:1n,to:network.accounts.minter,value:0n};
    const raw=await acct.signTransaction(tx);
    const send=(serializedTransaction=raw)=>sendSignedTransaction({serializedTransaction});
    const genesis="0x77194da4010e549a7028a9c3c51c3e277823be6ac7d138d0bb8a70197b5c004c";
    const hash=n=>"0x"+n.toString(16).padStart(64,"0");
    const now=BigInt(Math.floor(Date.now()/1000));
    const block=async({blockNumber})=>({number:blockNumber??100n,hash:blockNumber===0n?genesis:hash(blockNumber??100n),timestamp:now});
    const nonce=async()=>16;
    for(const c of [publicClient,broadcastClient]){
      c.getChainId=async()=>421614;c.getBlock=block;c.getTransactionCount=nonce;
    }
    let sends=0;
    publicClient.sendRawTransaction=async()=>{throw Error("must not send via archive");};
    broadcastClient.sendRawTransaction=async({serializedTransaction})=>{sends++;return keccak256(serializedTransaction);};
    await assert.rejects(send(),/opt-in/);
    process.env.PT_TESTNET_BROADCAST="YES";
    await assert.rejects(send(await acct.signTransaction({...tx,chainId:31337})),/chain or nonce mismatch/);
    await assert.rejects(send(await privateKeyToAccount(generatePrivateKey()).signTransaction(tx)),/sender/);
    broadcastClient.getChainId=async()=>42161;
    await assert.rejects(send(),/chain mismatch/);
    broadcastClient.getChainId=async()=>421614;
    broadcastClient.getBlock=async(arg)=>arg.blockNumber===0n?{number:0n,hash:hash(1n),timestamp:now}:block(arg);
    await assert.rejects(send(),/genesis mismatch/);
    broadcastClient.getBlock=async(arg)=>arg.blockTag==="latest"?{number:100n,hash:hash(2n),timestamp:now}:block(arg);
    await assert.rejects(send(),/canonical block mismatch/);
    broadcastClient.getBlock=block;
    broadcastClient.getTransactionCount=async({blockTag})=>blockTag==="pending"?17:16;
    await assert.rejects(send(),/nonce disagreement/);
    broadcastClient.getTransactionCount=nonce;
    await assert.rejects(send(await acct.signTransaction({...tx,nonce:15})),/nonce changed/);
    assert.equal(sends,0);
    assert.equal(await assertBroadcastNonce(acct.address),16);
    const expected=keccak256(raw);
    assert.equal(await send(),expected); assert.equal(sends,1);
    broadcastClient.sendRawTransaction=async()=>{sends++;return hash(2n);};
    await assert.rejects(send(),/unexpected transaction hash/);
    const receipt={transactionHash:expected,blockHash:hash(100n),blockNumber:100n,status:"success"};
    broadcastClient.waitForTransactionReceipt=async(args)=>{assert.equal(args.timeout,180000);assert.equal(args.checkReplacement,false);return receipt;};
    publicClient.waitForTransactionReceipt=async()=>receipt;
    assert.deepEqual(await waitForOperationalReceipt({hash:expected,timeout:60000}),receipt);
    publicClient.waitForTransactionReceipt=async()=>({...receipt,status:"reverted"});
    await assert.rejects(waitForOperationalReceipt({hash:expected,timeout:60000}),/does not match/);
    publicClient.waitForTransactionReceipt=async()=>receipt;
    broadcastClient.waitForTransactionReceipt=async()=>({...receipt,transactionHash:hash(8n)});
    await assert.rejects(waitForOperationalReceipt({hash:expected,timeout:60000}),/hash mismatch/);
    assert.equal(sends,2);
  `;
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", code],
    {
      env: {
        ...testnetEnv,
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DOTENV_CONFIG_PATH: "/dev/null",
        DOTENV_CONFIG_QUIET: "true",
        PT_TESTNET_BROADCAST: "NO",
        EPHEMERAL_ADMIN_TEST_KEY: keys[0],
        ARBITRUM_SEPOLIA_RPC_URL: "https://archive.example",
        ARBITRUM_SEPOLIA_LOG_RPC_URL: "https://writes.example",
        ARBITRUM_SEPOLIA_WRITE_RPC_URL: "https://writes.example",
      },
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
});
