import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import hre from "hardhat";
import { parseEther, keccak256, getAddress } from "viem";
import type { Abi, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  CONTRACTS,
  CHAIN_ID,
  makePlan,
  assertPlan,
  assertDedicatedAccounts,
  ORGANIZER_ROLE,
} from "../scripts/arbitrum/deploymentPlan.js";
import type { Artifacts } from "../scripts/arbitrum/deploymentPlan.js";
import {
  assertChain,
  createJournal,
  executeDeployment,
  resumeDeployment,
  exportManifests,
  verifySavedDeployment,
  verifyStep,
} from "../scripts/arbitrum/deploymentRunner.js";
import type { Ports } from "../scripts/arbitrum/deploymentRunner.js";

describe("S5-01 deployment orchestration on an isolated simulated chain", async () => {
  const artifactPairs = await Promise.all(
    CONTRACTS.map(async (name) => {
      const a = await hre.artifacts.readArtifact(name);
      return [name, { abi: a.abi as Abi, bytecode: a.bytecode as Hex }] as const;
    }),
  );
  const artifacts = Object.fromEntries(artifactPairs) as Artifacts;
  const admin = privateKeyToAccount(generatePrivateKey()),
    org = privateKeyToAccount(generatePrivateKey());
  async function setup() {
    const { viem, networkHelpers } = await hre.network.create();
    const client = await viem.getPublicClient();
    const [wallet] = await viem.getWalletClients();
    await networkHelpers.setBalance(admin.address, parseEther("100"));
    const chainId = await client.getChainId(),
      genesis = (await client.getBlock({ blockNumber: 0n })).hash!;
    const ports: Ports = {
      client,
      sign: (tx) => admin.signTransaction(tx),
      broadcast: (serializedTransaction) => wallet.sendRawTransaction({ serializedTransaction }),
    };
    const plan = makePlan(artifacts, admin.address, org.address, 0);
    const dir = await mkdtemp(join(tmpdir(), "pt-s501-"));
    return { client, ports, plan, dir, chainId, genesis };
  }
  it("plans ten creation transactions and two legacy grants with unambiguous dependency addresses", () => {
    const plan = makePlan(artifacts, admin.address, org.address, 9);
    assert.deepEqual(
      plan.steps.map((s) => s.nonce),
      Array.from({ length: 12 }, (_, i) => 9 + i),
    );
    assert.equal(plan.steps.filter((s) => s.type === "CREATE").length, 10);
    assert.equal(plan.steps.filter((s) => s.type === "GRANT").length, 2);
    assertPlan(plan, artifacts);
    const changed = structuredClone(plan);
    changed.steps[4].data = "0x12";
    assert.throws(() => assertPlan(changed, artifacts));
    assert.throws(() =>
      assertDedicatedAccounts(getAddress("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"), org.address),
    );
    assert.throws(() => assertDedicatedAccounts(admin.address, admin.address));
  });
  it("wrong chain and changed genesis fail before submission", async () => {
    const s = await setup();
    try {
      await assert.rejects(assertChain(s.client, CHAIN_ID, s.genesis), /Wrong RPC chain ID/);
      await assert.rejects(
        assertChain(s.client, s.chainId, ("0x" + "ab".repeat(32)) as Hex),
        /Genesis changed/,
      );
      assert.equal(await s.client.getTransactionCount({ address: admin.address }), 0);
    } finally {
      await rm(s.dir, { recursive: true, force: true });
    }
  });
  it("deploys and verifies all ten real contracts and exports both variants without operational grants", async () => {
    const s = await setup();
    try {
      const journal = createJournal(s.plan, "simulated", s.chainId, s.genesis, parseEther("2"));
      await executeDeployment(s.ports, journal, s.dir, 1);
      assert.equal(journal.status, "READY");
      assert.equal(journal.records.length, 12);
      assert.equal(journal.inFlight, null);
      await exportManifests(journal, artifacts, s.dir);
      const ready = await verifySavedDeployment(s.client, s.dir, s.chainId, "simulated", artifacts);
      await exportManifests(ready, artifacts, s.dir); // read-only re-verification / idempotent export
      const names = [
        "event-managers.json",
        "event-managers-v2.json",
        "ticket-passes.json",
        "resale-marketplaces.json",
        "admission-controllers.json",
      ];
      const manifests = await Promise.all(
        names.map(async (n) => JSON.parse(await readFile(join(s.dir, n), "utf8"))),
      );
      assert.equal(
        new Set(
          manifests.flatMap((m) => m.deployments.map((d: { address: string }) => d.address.toLowerCase())),
        ).size,
        10,
      );
      assert(
        manifests.every(
          (m) => m.chainId === s.chainId && m.genesisBlockHash === s.genesis && m.status === "READY",
        ),
      );
      assert.deepEqual(
        manifests[0].deployments.map((d: { organizerRole: Hex }) => d.organizerRole),
        [ORGANIZER_ROLE, ORGANIZER_ROLE],
      );
      assert.equal(manifests[1].deploymentId, manifests[2].eventManagerDeploymentId);
      assert.equal(manifests[2].deploymentId, manifests[3].ticketDeploymentId);
      assert.equal(manifests[2].deploymentId, manifests[4].ticketDeploymentId);
      const modified = { ...s.plan.steps[0], data: "0x00" as Hex };
      await assert.rejects(
        verifyStep(s.client, s.plan, modified, journal.records[0].hash),
        /calldata mismatch/,
      );
      await assert.rejects(
        executeDeployment(
          s.ports,
          createJournal(s.plan, "simulated", s.chainId, s.genesis, parseEther("2")),
          s.dir,
          1,
        ),
        /EEXIST/,
      );
    } finally {
      await rm(s.dir, { recursive: true, force: true });
    }
  });
  it("records the signed hash before an uncertain broadcast and forbids automatic retries", async () => {
    const s = await setup();
    try {
      const journal = createJournal(s.plan, "simulated", s.chainId, s.genesis, parseEther("2"));
      let calls = 0;
      const ports: Ports = {
        ...s.ports,
        broadcast: async (raw) => {
          calls++;
          const onDisk = JSON.parse(await readFile(join(s.dir, "deployment-journal.json"), "utf8"));
          assert.equal(onDisk.inFlight.transactionHash, keccak256(raw));
          assert.equal(onDisk.inFlight.nonce, 0);
          assert(!JSON.stringify(onDisk).includes(raw), "Raw signed bytes must not be persisted");
          throw new Error("uncertain RPC");
        },
      };
      await assert.rejects(executeDeployment(ports, journal, s.dir, 1), /uncertain RPC/);
      assert.equal(calls, 1);
      await assert.rejects(
        executeDeployment(
          ports,
          createJournal(s.plan, "simulated", s.chainId, s.genesis, parseEther("2")),
          s.dir,
          1,
        ),
        /EEXIST/,
      );
      assert.equal(calls, 1);
      await assert.rejects(
        resumeDeployment(
          ports,
          s.dir,
          s.chainId,
          "simulated",
          artifacts,
          admin.address,
          org.address,
          parseEther("2"),
          1,
        ),
      );
      assert.equal(calls, 1, "Unknown hash must never be resubmitted");
      await assert.rejects(
        verifySavedDeployment(s.client, s.dir, s.chainId, "simulated", artifacts),
        /No complete/,
      );
    } finally {
      await rm(s.dir, { recursive: true, force: true });
    }
  });
  it("resumes a mined but uncertain broadcast without resending the first transaction", async () => {
    const s = await setup();
    try {
      const journal = createJournal(s.plan, "simulated", s.chainId, s.genesis, parseEther("2"));
      const ports: Ports = {
        ...s.ports,
        broadcast: async (raw) => {
          await s.ports.broadcast(raw);
          throw new Error("RPC response lost after sending");
        },
      };
      await assert.rejects(executeDeployment(ports, journal, s.dir, 1), /RPC response lost/);
      assert.equal(await s.client.getTransactionCount({ address: admin.address }), 1);
      const resumed = await resumeDeployment(
        s.ports,
        s.dir,
        s.chainId,
        "simulated",
        artifacts,
        admin.address,
        org.address,
        parseEther("2"),
        1,
      );
      assert.equal(resumed.records.length, 12);
      assert.equal(resumed.status, "READY");
      assert.equal(resumed.records[0].hash, journal.inFlight!.transactionHash);
      assert.equal(await s.client.getTransactionCount({ address: admin.address }), 12);
    } finally {
      await rm(s.dir, { recursive: true, force: true });
    }
  });
  it("rejects a signature from a different account before broadcasting", async () => {
    const s = await setup();
    try {
      const journal = createJournal(s.plan, "simulated", s.chainId, s.genesis, parseEther("2"));
      let calls = 0;
      const ports: Ports = {
        ...s.ports,
        sign: (tx) => org.signTransaction(tx),
        broadcast: async () => {
          calls++;
          throw new Error("unexpected broadcast");
        },
      };
      await assert.rejects(executeDeployment(ports, journal, s.dir, 1), /Signed transaction differs/);
      assert.equal(calls, 0);
      assert.equal(await s.client.getTransactionCount({ address: admin.address }), 0);
    } finally {
      await rm(s.dir, { recursive: true, force: true });
    }
  });
  it("a fee budget too small stops before signing or broadcasting", async () => {
    const s = await setup();
    try {
      const journal = createJournal(s.plan, "simulated", s.chainId, s.genesis, 1n);
      let calls = 0;
      await assert.rejects(
        executeDeployment(
          {
            ...s.ports,
            sign: async () => {
              calls++;
              throw new Error("unexpected signing");
            },
          },
          journal,
          s.dir,
          1,
        ),
        /fee budget/,
      );
      assert.equal(calls, 0);
      assert.equal(await s.client.getTransactionCount({ address: admin.address }), 0);
    } finally {
      await rm(s.dir, { recursive: true, force: true });
    }
  });
});
