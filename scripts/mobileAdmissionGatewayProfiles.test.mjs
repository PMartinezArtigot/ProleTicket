import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayProfile, startGateway } from "./mobileAdmissionGateway.mjs";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import https from "node:https";

test("Hardhat default gateway is unchanged", () => {
  assert.deepEqual(gatewayProfile({}), {mode:"local", apiPort:3001, localRpc:true, dist:"apps/web/dist"});
});
test("Arbitrum Sepolia uses fixed API port 3002 and has no local RPC", () => {
  assert.deepEqual(gatewayProfile({MOBILE_NETWORK:"arbitrum-sepolia", MOBILE_DIST:"/tmp/testnet-dist", MOBILE_API_PORT:"8545"}), {mode:"arbitrum-sepolia", apiPort:3002, localRpc:false, dist:"/tmp/testnet-dist"});
});
test("testnet requires explicit build; unexpected network fails closed", () => {
  assert.throws(() => gatewayProfile({MOBILE_NETWORK:"arbitrum-sepolia"}), /explicit/);
  assert.throws(() => gatewayProfile({MOBILE_NETWORK:"mainnet", MOBILE_DIST:"dist"}), /Unknown/);
});
async function freePort() {
  const s = net.createServer();
  await new Promise((ok, fail) => { s.once("error", fail); s.listen(0,"127.0.0.1",ok); });
  const port = s.address().port;
  await new Promise(ok => s.close(ok));
  return port;
}
function request(origin, ca, path, method="GET") {
  return new Promise((ok, fail) => {
    const r = https.request(origin + path, {ca, method, headers: method === "POST" ? {"Content-Type":"application/json",origin} : {}}, res => {
      let body="";
      res.setEncoding("utf8");
      res.on("data", part => {body+=part;});
      res.on("end", () => ok({status:res.statusCode,body}));
      res.on("error", fail);
    });
    r.on("error", fail);
    r.end(method === "POST" ? '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' : undefined);
  });
}
test("real testnet HTTPS gateway serves its static build and blocks local RPC before any upstream call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-mobile-gateway-"));
  let server;
  try {
    const key = join(dir,"key.pem"), cert = join(dir,"cert.pem");
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",cert,"-days","1","-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1"],{stdio:"ignore"});
    await writeFile(join(dir,"index.html"),"<!doctype html><title>Testnet build</title>");
    const ca = await readFile(cert), origin = "https://127.0.0.1:" + await freePort();
    server = await startGateway({MOBILE_NETWORK:"arbitrum-sepolia", MOBILE_DIST:dir, MOBILE_BIND:"127.0.0.1", MOBILE_ORIGIN:origin, MOBILE_TLS_CERT:cert, MOBILE_TLS_KEY:key});
    assert.match((await request(origin,ca,"/")).body, /Testnet build/);
    for (const [path, method] of [["/rpc","POST"],["/rpc/","GET"],["/rpc/nested","POST"]]) {
      const response = await request(origin,ca,path,method);
      assert.equal(response.status,404);
      assert.match(response.body,/Local RPC disabled/);
    }
  } finally {
    if (server) await new Promise(ok => server.close(ok));
    await rm(dir,{recursive:true,force:true});
  }
});
