import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bufferedTestnetGasPrice, TESTNET_GAS_PRICE_CAP, validEffectiveGasPrice } from "../src/blockchain/gasPricing.js";
import { fileURLToPath } from "node:url";

test("fee cap exceeds the reported failing base fee with a 25% upward margin", () => {
  assert.equal(bufferedTestnetGasPrice(20382000n, 20398000n), 25497500n);
  assert.equal(bufferedTestnetGasPrice(20728000n, 20398000n), 25910000n);
  assert.equal(bufferedTestnetGasPrice(1n, 1n), 2n);
});

test("rejects unavailable or excessive pricing without capping below the required fee", () => {
  for (const [price, base] of [[0n, 1n], [1n, null], [1n, 0n], [TESTNET_GAS_PRICE_CAP, 1n]] as const) {
    assert.throws(() => bufferedTestnetGasPrice(price, base));
  }
});

test("canonical receipts can charge less than the signed ceiling on Arbitrum, not more", () => {
  assert.equal(validEffectiveGasPrice(true, 100n, 90n), true);
  assert.equal(validEffectiveGasPrice(true, 100n, 100n), true);
  assert.equal(validEffectiveGasPrice(true, 100n, 101n), false);
  assert.equal(validEffectiveGasPrice(true, 100n, 0n), false);
  assert.equal(validEffectiveGasPrice(false, 100n, 90n), false);
  assert.equal(validEffectiveGasPrice(false, 100n, 100n), true);
});

test("testnet fee and gas estimates use only the selected broadcast provider", () => {
  const keys = Array.from({ length: 4 }, () => privateKeyToAccount(generatePrivateKey()).address);
  const code = `
    import assert from "node:assert/strict";
    import { publicClient,broadcastClient } from "./src/blockchain/client.ts";
    import { getOperationalGasPrice,estimateOperationalGas } from "./src/blockchain/gasPricing.ts";
    publicClient.getGasPrice=async()=>{throw Error("wrong provider")};
    publicClient.estimateGas=async()=>{throw Error("wrong provider")};
    broadcastClient.getGasPrice=async()=>20382000n;
    broadcastClient.getBlock=async(arg)=>{assert.equal(arg.blockTag,"latest");return {baseFeePerGas:20398000n}};
    broadcastClient.estimateGas=async()=>12345n;
    assert.equal(await getOperationalGasPrice(),25497500n);
    assert.equal(await estimateOperationalGas({}),12345n);
    broadcastClient.getBlock=async()=>({baseFeePerGas:null});
    await assert.rejects(getOperationalGasPrice(),/unavailable/);
  `;
  const result = spawnSync(process.execPath, ["--import","tsx","--input-type=module","-e",code], {
    env:{PATH: process.env.PATH,HOME:process.env.HOME,DOTENV_CONFIG_PATH:"/dev/null",DOTENV_CONFIG_QUIET:"true",
      PT_NETWORK:"arbitrum-sepolia",PT_TESTNET_ENABLED:"YES",NODE_ENV:"development",MOCK_PAYMENTS_ONLY:"true",PGHOST:"127.0.0.1",PGDATABASE:"proleticket_arbitrum_sepolia",
      PT_DEPLOY_ADMIN_ADDRESS:keys[0],PT_MINTER_ADDRESS:keys[1],PT_RESALE_RELAYER_ADDRESS:keys[2],PT_RESALE_SETTLER_ADDRESS:keys[3],
      ARBITRUM_SEPOLIA_RPC_URL:"https://archive.example",ARBITRUM_SEPOLIA_WRITE_RPC_URL:"https://write.example"},
    cwd:fileURLToPath(new URL("../",import.meta.url)),encoding:"utf8",timeout:30000,
  });
  assert.equal(result.status,0,result.stderr);
});

test("local fee pricing and estimation preserve the exact provider values", () => {
  const code = `
    import assert from "node:assert/strict";
    import { publicClient } from "./src/blockchain/client.ts";
    import { getOperationalGasPrice,estimateOperationalGas } from "./src/blockchain/gasPricing.ts";
    publicClient.getGasPrice=async()=>20n;
    publicClient.getBlock=async()=>{throw Error("unexpected block lookup")};
    publicClient.estimateGas=async()=>12345n;
    assert.equal(await getOperationalGasPrice(),20n);
    assert.equal(await estimateOperationalGas({}),12345n);
  `;
  const result=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",code],{
    env:{PATH:process.env.PATH,HOME:process.env.HOME,DOTENV_CONFIG_PATH:"/dev/null",DOTENV_CONFIG_QUIET:"true",PT_NETWORK:"local"},
    cwd:fileURLToPath(new URL("../",import.meta.url)),encoding:"utf8",timeout:30000
  });
  assert.equal(result.status,0,result.stderr);
});
