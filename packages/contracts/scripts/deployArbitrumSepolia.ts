import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve, sep } from "node:path";
import hre from "hardhat";
import { createPublicClient, createWalletClient, http, formatEther, parseEther } from "viem";
import type { Abi, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia } from "viem/chains";
import {
  CHAIN_ID,
  NETWORK,
  RPC_URL,
  CONTRACTS,
  normalizeAddress,
  makePlan,
  assertDedicatedAccounts,
} from "./arbitrum/deploymentPlan.js";
import type { Artifacts } from "./arbitrum/deploymentPlan.js";
import {
  assertChain,
  createJournal,
  executeDeployment,
  resumeDeployment,
  exportManifests,
  verifySavedDeployment,
} from "./arbitrum/deploymentRunner.js";

const dir = fileURLToPath(new URL("../../../deployments/arbitrum-sepolia/", import.meta.url));
const journalPath = join(dir, "deployment-journal.json");
async function artifacts(): Promise<Artifacts> {
  const pairs = await Promise.all(
    CONTRACTS.map(async (name) => {
      const artifactPath = await hre.artifacts.getArtifactPath(name);
      const testnetArtifacts =
        resolve(fileURLToPath(new URL("../.arbitrum/artifacts/", import.meta.url))) + sep;
      assert(
        resolve(artifactPath).startsWith(testnetArtifacts),
        "Use hardhat.arbitrum.config.ts; local artifacts must not be used",
      );
      const a = await hre.artifacts.readArtifact(name);
      const id = await hre.artifacts.getBuildInfoId(name);
      assert(id, "Missing compiler build evidence");
      const path = await hre.artifacts.getBuildInfoPath(id);
      assert(path, "Missing compiler build-info");
      const build = JSON.parse(await readFile(path, "utf8"));
      assert.equal(build.solcVersion, "0.8.34");
      assert.equal(build.input.settings.evmVersion, "cancun", "Use the arbitrumSepolia build profile");
      assert.equal(build.input.settings.optimizer.enabled, true);
      assert.equal(build.input.settings.optimizer.runs, 200);
      return [name, { abi: a.abi as Abi, bytecode: a.bytecode as Hex }] as const;
    }),
  );
  return Object.fromEntries(pairs) as Artifacts;
}
async function main() {
  assert.equal(
    hre.globalOptions.network,
    NETWORK,
    "Use --network arbitrumSepolia with hardhat.arbitrum.config.ts",
  );
  const action = process.env.PT_DEPLOY_ACTION ?? "preflight";
  assert(["preflight", "deploy", "resume", "verify"].includes(action), "Unknown PT_DEPLOY_ACTION");
  const rpc = process.env.ARBITRUM_SEPOLIA_RPC_URL ?? RPC_URL;
  const url = new URL(rpc);
  assert(
    url.protocol === "https:" && !url.username && !url.password,
    "Use an HTTPS RPC URL without embedded credentials",
  );
  const transport = http(rpc, { timeout: 30_000, retryCount: 0 });
  const client = createPublicClient({ chain: arbitrumSepolia, transport, cacheTime: 0 });
  assert.equal(await client.getChainId(), CHAIN_ID, "Only Arbitrum Sepolia (421614) is allowed");
  const genesis = await client.getBlock({ blockNumber: 0n });
  assert(genesis.hash, "Missing testnet genesis");
  const compiled = await artifacts();
  if (action === "verify") {
    const ready = await verifySavedDeployment(client, dir, CHAIN_ID, NETWORK, compiled);
    await exportManifests(ready, compiled, dir);
    console.log("Verified complete deployment and exported manifests:", dir);
    console.table(
      ready.plan.steps
        .filter((s) => s.type === "CREATE")
        .map((s) => ({ contract: s.contract, variant: s.variant, address: s.address })),
    );
    return;
  }
  // No key needed for read-only preflight.
  const administrator = normalizeAddress(process.env.PT_DEPLOY_ADMIN_ADDRESS, "PT_DEPLOY_ADMIN_ADDRESS");
  const organizer = normalizeAddress(process.env.PT_DEPLOY_ORGANIZER_ADDRESS, "PT_DEPLOY_ORGANIZER_ADDRESS");
  assertDedicatedAccounts(administrator, organizer);
  const budgetText = process.env.PT_DEPLOY_BUDGET_ETH;
  assert(
    budgetText && /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(budgetText),
    "Set an explicit positive PT_DEPLOY_BUDGET_ETH (test ETH)",
  );
  const budget = parseEther(budgetText);
  assert(budget > 0n, "Positive fee budget required");
  function authorizedSigner() {
    assert.equal(
      process.env.PT_TESTNET_DEPLOY,
      "YES",
      "Set PT_TESTNET_DEPLOY=YES to explicitly authorize broadcasting",
    );
    const secret = process.env.ARBITRUM_SEPOLIA_DEPLOYER_KEY;
    assert(secret && /^0x[0-9a-fA-F]{64}$/.test(secret), "Dedicated deployer private key missing");
    const account = privateKeyToAccount(secret as Hex);
    assert.equal(
      account.address.toLowerCase(),
      administrator.toLowerCase(),
      "Private key does not match expected deployer address",
    );
    const wallet = createWalletClient({ account, chain: arbitrumSepolia, transport });
    return {
      client,
      sign: (tx: import("viem").TransactionSerializableLegacy) => account.signTransaction(tx),
      broadcast: (serializedTransaction: Hex) => wallet.sendRawTransaction({ serializedTransaction }),
    };
  }
  if (action === "resume") {
    const ready = await resumeDeployment(
      authorizedSigner(),
      dir,
      CHAIN_ID,
      NETWORK,
      compiled,
      administrator,
      organizer,
      budget,
      2,
    );
    await exportManifests(ready, compiled, dir);
    console.log("READY: resumed verified deployment and exported manifests:", dir);
    return;
  }
  const [balance, latest, pending] = await Promise.all([
    client.getBalance({ address: administrator }),
    client.getTransactionCount({ address: administrator, blockTag: "latest" }),
    client.getTransactionCount({ address: administrator, blockTag: "pending" }),
  ]);
  assert.equal(latest, pending, "Administrator has pending transactions");
  const plan = makePlan(compiled, administrator, organizer, latest);
  assert(budget > 0n && balance >= budget, "Administrator balance must cover the selected max fee budget");
  // A pre-existing journal is never overwritten, even if it is unfinished.
  try {
    await access(journalPath);
    assert.fail("Deployment journal exists; use verify or resume after reconciling pending transaction");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const first = plan.steps[0];
  const gas = await client.estimateGas({ account: administrator, data: first.data, value: 0n });
  const gasPrice = await client.getGasPrice();
  const firstMax = ((gas * 120n + 99n) / 100n) * ((gasPrice * 115n + 99n) / 100n);
  assert(firstMax <= budget, "First deployment estimate exceeds budget");
  console.log("Arbitrum Sepolia preflight passed. Chain ID:", CHAIN_ID, "Genesis:", genesis.hash);
  console.log("Administrator:", administrator, "Legacy bootstrap organizer:", organizer);
  console.log("Test ETH balance:", formatEther(balance), "Maximum deployment budget:", formatEther(budget));
  console.log(
    "First transaction estimated maximum:",
    formatEther(firstMax),
    "test ETH (not an estimate for the complete stack)",
  );
  console.table(plan.steps.map(({ id, nonce, address }) => ({ id, nonce, address })));
  if (action === "preflight") {
    console.log("No transactions sent. Fund the dedicated test wallets and review the plan.");
    return;
  }
  await assertChain(client, CHAIN_ID, genesis.hash);
  const journal = createJournal(plan, NETWORK, CHAIN_ID, genesis.hash, budget);
  await executeDeployment(authorizedSigner(), journal, dir, 2);
  await exportManifests(journal, compiled, dir);
  console.log(
    "READY: all ten contracts verified; only the two legacy organizer grants were made. Registry import and operational roles are S5-02.",
  );
  console.log("Manifest directory:", dir);
}
main().catch((error) => {
  // RPC exceptions can include endpoints, credentials and raw signed bytes.
  console.error(
    "Arbitrum deployment stopped:",
    error instanceof assert.AssertionError
      ? error.message
      : "RPC, configuration, file or transaction operation failed",
  );
  console.error(
    "Do not delete or replay an unfinished journal. Inspect its inFlight transaction hash, nonce, address and the block explorer.",
  );
  process.exitCode = 1;
});
