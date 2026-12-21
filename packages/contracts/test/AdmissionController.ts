import assert from "node:assert/strict";
import { describe, it } from "node:test";
import hre from "hardhat";
import { hashTypedData, keccak256, parseEventLogs, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";

const { viem, networkHelpers, provider } = await hre.network.create();
const client = await viem.getPublicClient();
const [admin, organizer, minter, scanner, gate2, holder, buyer, outsider] = await viem.getWalletClients();
const hash = (label: string) => keccak256(toHex(label));
const same = (a: string, b: string) => assert.equal(a.toLowerCase(), b.toLowerCase());
const key = hash("disposable admission generation");
const types = {
  AdmissionCredential: [
    { name: "deploymentKey", type: "bytes32" },
    { name: "ticket", type: "address" },
    { name: "eventId", type: "uint256" },
    { name: "tokenId", type: "uint256" },
    { name: "holder", type: "address" },
    { name: "scanner", type: "address" },
    { name: "challenge", type: "bytes32" },
    { name: "benefitBit", type: "uint256" },
    { name: "issuedAt", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
type Credential = {
  eventId: bigint;
  tokenId: bigint;
  holder: Address;
  scanner: Address;
  challenge: Hex;
  benefitBit: bigint;
  issuedAt: bigint;
  deadline: bigint;
};
async function receipt(tx: Hex) {
  const result = await client.waitForTransactionReceipt({ hash: tx });
  assert.equal(result.status, "success");
  return result;
}
for (const variant of ["Ticket721", "Ticket1155"] as const) {
  describe(`AdmissionController / ${variant}`, { concurrency: false }, () => {
    async function fixture() {
      const manager = await viem.deployContract("EventManagerV2", [admin.account.address]);
      await manager.write.grantRole([await manager.read.ORGANIZER_ROLE(), organizer.account.address]);
      const owner = await viem.getContractAt("EventManagerV2", manager.address, {
        client: { wallet: organizer },
      });
      const now = (await client.getBlock()).timestamp;
      const config = {
        maxSupply: 4n,
        saleStartsAt: now + 100n,
        saleEndsAt: now + 500n,
        resaleEndsAt: now + 1000n,
        admissionStartsAt: now + 1000n,
        admissionEndsAt: now + 2000n,
      };
      for (let i = 1n; i <= 2n; i++) {
        await owner.write.createEvent([config]);
        await owner.write.createCategory([
          i,
          {
            maxSupply: 2n,
            faceValueMinor: 4000n,
            maxResalePriceMinor: 3500n,
            assignedSeating: true,
            benefitsMask: 7n,
          },
        ]);
        await owner.write.registerSeats([i, 1n, [hash("seatA"), hash("seatB")]]);
        await owner.write.createCategory([
          i,
          {
            maxSupply: 2n,
            faceValueMinor: 2000n,
            maxResalePriceMinor: 1500n,
            assignedSeating: false,
            benefitsMask: 0n,
          },
        ]);
        await owner.write.publishEvent([i]);
      }
      await owner.write.setScannerRole([1n, scanner.account.address, true]);
      await owner.write.setScannerRole([1n, gate2.account.address, true]);
      await owner.write.setScannerRole([2n, outsider.account.address, true]);
      const ticket = await viem.deployContract(variant, [admin.account.address, manager.address]);
      const pass = await viem.getContractAt("TicketPassBase", ticket.address);
      const controller = await viem.deployContract("AdmissionController", [pass.address, key]);
      const role = await pass.read.ADMISSION_ROLE();
      assert.equal(await pass.read.hasRole([role, controller.address]), false);
      await pass.write.grantRole([role, controller.address]);
      await pass.write.grantRole([await pass.read.MINTER_ROLE(), minter.account.address]);
      // Used only by the fixture to model a legitimate pre-admission resale.
      await pass.write.grantRole([await pass.read.MARKETPLACE_ROLE(), admin.account.address]);
      await networkHelpers.time.increaseTo(config.saleStartsAt);
      const smart = await viem.deployContract("AdmissionSignatureWallet", [holder.account.address]);
      const mint = async (
        label: string,
        recipient: Address,
        eventId: bigint,
        categoryId: bigint,
        seat: Hex,
      ) =>
        pass.write.fulfilPrimaryOrder([hash(label), recipient, eventId, categoryId, seat], {
          account: minter.account.address,
        });
      await mint("VIP", holder.account.address, 1n, 1n, hash("seatA"));
      await mint("GA", holder.account.address, 1n, 2n, zeroHash);
      await mint("other event", holder.account.address, 2n, 1n, hash("seatA"));
      await mint("smart wallet", smart.address, 1n, 1n, hash("seatB"));
      const domain = {
        name: "ProleTicket Admission",
        version: "1",
        chainId: await client.getChainId(),
        verifyingContract: controller.address,
      } as const;
      function typed(c: Credential) {
        return {
          domain,
          primaryType: "AdmissionCredential",
          types,
          message: { deploymentKey: key, ticket: pass.address, ...c },
        } as const;
      }
      async function credential(overrides: Partial<Credential> = {}): Promise<Credential> {
        const issuedAt = (await client.getBlock()).timestamp;
        return {
          eventId: 1n,
          tokenId: 1n,
          holder: holder.account.address,
          scanner: scanner.account.address,
          challenge: hash("challenge"),
          benefitBit: 0n,
          issuedAt,
          deadline: issuedAt + 60n,
          ...overrides,
        };
      }
      const sign = (c: Credential, who = holder) => who.signTypedData(typed(c));
      const gate = { account: scanner.account.address };
      async function admit(c: Credential, signature?: Hex) {
        return receipt(
          await controller.write.admit([c, signature ?? (await sign(c))], { account: c.scanner }),
        );
      }
      async function open() {
        await networkHelpers.time.increaseTo(config.admissionStartsAt);
      }
      async function reject(c: Credential, reason: RegExp, signature?: Hex, who: Address = c.scanner) {
        await assert.rejects(
          controller.simulate.admit([c, signature ?? (await sign(c))], { account: who }),
          reason,
        );
      }
      return {
        pass,
        owner,
        manager,
        controller,
        config,
        credential,
        typed,
        sign,
        admit,
        open,
        reject,
        gate,
        role,
        smart,
      };
    }

    it("binds the correct ticket, manager and deployment identity; rejects invalid deployments", async () => {
      const f = await fixture();
      same(await f.controller.read.ticket(), f.pass.address);
      same(await f.controller.read.manager(), f.manager.address);
      assert.equal(await f.controller.read.deploymentKey(), key);
      assert.equal(await f.controller.read.MAX_CREDENTIAL_LIFETIME(), 120n);
      await assert.rejects(
        viem.deployContract("AdmissionController", [zeroAddress, key]),
        /InvalidDeployment/,
      );
      await assert.rejects(
        viem.deployContract("AdmissionController", [f.pass.address, zeroHash]),
        /InvalidDeployment/,
      );
      await assert.rejects(viem.deployContract("AdmissionController", [f.manager.address, key]));
    });

    it("admits a valid holder and emits both matching receipt events without moving the ticket", async () => {
      const f = await fixture();
      await f.open();
      const c = await f.credential();
      const digest = hashTypedData(f.typed(c));
      assert.equal(await f.controller.read.credentialDigest([c]), digest);
      const r = await f.admit(c);
      const accepted = parseEventLogs({
        abi: f.controller.abi,
        eventName: "AdmissionAccepted",
        logs: r.logs,
      });
      assert.equal(accepted.length, 1);
      assert.equal(accepted[0].args.credentialDigest, digest);
      assert.equal(accepted[0].args.eventId, 1n);
      assert.equal(accepted[0].args.tokenId, 1n);
      same(accepted[0].args.scanner, scanner.account.address);
      same(accepted[0].args.holder, holder.account.address);
      assert.equal(accepted[0].args.benefitBit, 0n);
      const redeemed = parseEventLogs({ abi: f.pass.abi, eventName: "TicketRedeemed", logs: r.logs });
      assert.equal(redeemed.length, 1);
      assert.equal(redeemed[0].args.credentialDigest, digest);
      assert.equal(redeemed[0].args.tokenId, 1n);
      same(redeemed[0].args.holder, holder.account.address);
      assert.ok(redeemed[0].logIndex! < accepted[0].logIndex!);
      assert.equal(await f.pass.read.ticketState([1n]), 2);
      same(await f.pass.read.holderOfTicket([1n]), holder.account.address);
      assert.equal(
        await f.controller.read.usedChallenges([
          await f.controller.read.challengeKey([c.eventId, c.scanner, c.challenge]),
        ]),
        true,
      );
    });

    it("blocks replay, multiple gates and challenge reuse for another ticket", async () => {
      const f = await fixture();
      await f.open();
      const c = await f.credential();
      await f.admit(c);
      await f.reject(c, /ChallengeUsed/);
      await f.reject({ ...c, challenge: hash("second challenge") }, /TicketUnavailable/);
      await f.reject(
        { ...c, scanner: gate2.account.address, challenge: hash("other gate") },
        /TicketUnavailable/,
      );
      await f.reject({ ...c, tokenId: 2n }, /ChallengeUsed/);
      await f.admit(await f.credential({ tokenId: 2n, scanner: gate2.account.address }));
      assert.equal(await f.pass.read.ticketState([2n]), 2);
    });

    it("serializes simultaneous scans from separate gates to exactly one successful redemption", async () => {
      const f = await fixture();
      await f.open();
      const first = await f.credential({ challenge: hash("gate one pending") });
      const second = await f.credential({
        scanner: gate2.account.address,
        challenge: hash("gate two pending"),
      });
      const firstSig = await f.sign(first),
        secondSig = await f.sign(second);
      await provider.request({ method: "evm_setAutomine", params: [false] });
      try {
        const one = await f.controller.write.admit([first, firstSig], {
          account: scanner.account.address,
          gas: 300000n,
        });
        const two = await f.controller.write.admit([second, secondSig], {
          account: gate2.account.address,
          gas: 300000n,
        });
        await provider.request({ method: "evm_mine", params: [] });
        const receipts = await Promise.all([
          client.getTransactionReceipt({ hash: one }),
          client.getTransactionReceipt({ hash: two }),
        ]);
        assert.equal(receipts.filter((r) => r.status === "success").length, 1);
        assert.equal(receipts.filter((r) => r.status === "reverted").length, 1);
        assert.equal(receipts[0].blockHash, receipts[1].blockHash);
        assert.equal(
          receipts.flatMap((r) =>
            parseEventLogs({ abi: f.pass.abi, eventName: "TicketRedeemed", logs: r.logs }),
          ).length,
          1,
        );
        assert.equal(await f.pass.read.ticketState([1n]), 2);
        const used = await Promise.all(
          [first, second].map(async (c) =>
            f.controller.read.usedChallenges([
              await f.controller.read.challengeKey([c.eventId, c.scanner, c.challenge]),
            ]),
          ),
        );
        assert.equal(used.filter(Boolean).length, 1);
      } finally {
        await provider.request({ method: "evm_setAutomine", params: [true] });
      }
    });

    it("does not grant benefits after the event is cancelled", async () => {
      const f = await fixture();
      await f.open();
      await f.admit(await f.credential());
      await f.owner.write.cancelEvent([1n]);
      await f.reject(
        await f.credential({ benefitBit: 1n, challenge: hash("benefit after cancellation") }),
        /AdmissionClosed/,
      );
      assert.equal((await f.pass.read.ticketInfo([1n])).consumedBenefitsMask, 0n);
    });

    it("rejects forged, modified, wrong-domain and prior deployment signatures", async () => {
      const f = await fixture();
      await f.open();
      const c = await f.credential();
      const t = f.typed(c);
      const signatures = [
        await f.sign(c, buyer),
        await f.sign({ ...c, challenge: hash("different challenge") }),
        await f.sign({ ...c, tokenId: 2n }),
        await f.sign({ ...c, scanner: gate2.account.address }),
        await f.sign({ ...c, benefitBit: 1n }),
        await f.sign({ ...c, deadline: c.deadline - 1n }),
        await holder.signTypedData({ ...t, domain: { ...t.domain, chainId: 1 } }),
        await holder.signTypedData({ ...t, domain: { ...t.domain, verifyingContract: f.pass.address } }),
        await holder.signTypedData({
          ...t,
          message: { ...t.message, deploymentKey: hash("old generation") },
        }),
        await holder.signTypedData({ ...t, message: { ...t.message, ticket: f.manager.address } }),
        "0x1234" as Hex,
      ];
      for (const sig of signatures) await f.reject(c, /InvalidSignature/, sig);
      await f.admit(c);
    });

    it("requires event-authorized scanner and does not allow direct ticket calls", async () => {
      const f = await fixture();
      await f.open();
      const c = await f.credential();
      for (const who of [holder, buyer, admin, gate2, outsider]) {
        await f.reject(c, /UnauthorizedScanner/, undefined, who.account.address);
      }
      await f.reject({ ...c, scanner: outsider.account.address }, /UnauthorizedScanner/);
      await assert.rejects(
        f.pass.simulate.markRedeemed([1n, holder.account.address, hash("forged")], f.gate),
        /AccessControlUnauthorizedAccount/,
      );
      await assert.rejects(
        f.pass.simulate.consumeBenefit([1n, holder.account.address, 1n], f.gate),
        /AccessControlUnauthorizedAccount/,
      );
      await f.owner.write.setScannerRole([1n, scanner.account.address, false]);
      await f.reject(c, /UnauthorizedScanner/);
      await f.owner.write.setScannerRole([1n, scanner.account.address, true]);
      await f.pass.write.revokeRole([f.role, f.controller.address]);
      await f.reject(c, /AccessControlUnauthorizedAccount/);
      assert.equal(
        await f.controller.read.usedChallenges([
          await f.controller.read.challengeKey([c.eventId, c.scanner, c.challenge]),
        ]),
        false,
      );
      await f.pass.write.grantRole([f.role, f.controller.address]);
      await f.admit(c);
    });

    it("enforces event membership and current ownership after a resale", async () => {
      const f = await fixture();
      await f.pass.write.marketplaceTransfer([
        hash("settlement"),
        1n,
        holder.account.address,
        buyer.account.address,
        3500n,
      ]);
      await f.open();
      const c = await f.credential();
      await f.reject(c, /HolderMismatch/);
      await f.reject({ ...c, tokenId: 3n }, /WrongEvent/);
      await f.reject({ ...c, eventId: 99n }, /WrongEvent/);
      await f.reject({ ...c, tokenId: 999n }, /TicketUnavailable/);
      await f.reject({ ...c, tokenId: 0n }, /InvalidCredential/);
      const newHolder = { ...c, holder: buyer.account.address };
      await f.reject(newHolder, /InvalidSignature/);
      await f.admit(newHolder, await f.sign(newHolder, buyer));
      same(await f.pass.read.holderOfTicket([1n]), buyer.account.address);
    });

    it("enforces precise admission window and credential timestamps", async () => {
      const f = await fixture();
      const early = await f.credential();
      await f.reject(early, /AdmissionClosed/);
      await f.open();
      const c = await f.credential();
      for (const overrides of [
        { issuedAt: c.issuedAt - 1n },
        { issuedAt: c.issuedAt + 50n },
        { deadline: c.issuedAt },
        { deadline: c.issuedAt + 121n },
        { deadline: f.config.admissionEndsAt + 1n },
      ])
        await f.reject({ ...c, ...overrides }, /InvalidTime/);
      await f.reject({ ...c, challenge: zeroHash }, /InvalidCredential/);
      await networkHelpers.time.increaseTo(c.deadline);
      await f.reject(c, /InvalidTime/);
      await networkHelpers.time.increaseTo(f.config.admissionEndsAt - 60n);
      const late = await f.credential({ deadline: f.config.admissionEndsAt });
      await networkHelpers.time.increaseTo(f.config.admissionEndsAt);
      await f.reject(late, /AdmissionClosed/);
    });

    it("blocks cancelled and finalized events even with valid signatures", async () => {
      const f = await fixture();
      await f.open();
      const c = await f.credential();
      await f.owner.write.cancelEvent([1n]);
      await f.reject(c, /AdmissionClosed/);
      const other = await f.credential({ eventId: 2n, tokenId: 3n, scanner: outsider.account.address });
      await networkHelpers.time.increaseTo(f.config.admissionEndsAt);
      await f.owner.write.finalizeEvent([2n]);
      await f.reject(other, /AdmissionClosed/);
    });

    it("consumes only purchased individual benefits after entry and rejects duplicates", async () => {
      const f = await fixture();
      await f.open();
      const c = await f.credential();
      await f.reject({ ...c, benefitBit: 1n }, /TicketUnavailable/);
      await f.admit(c);
      const benefit = await f.credential({ challenge: hash("VIP lounge"), benefitBit: 2n });
      for (const bit of [3n, 8n, 1n << 255n])
        await f.reject({ ...benefit, benefitBit: bit }, /InvalidBenefit/);
      const receipt = await f.admit(benefit);
      const accepted = parseEventLogs({
        abi: f.controller.abi,
        eventName: "AdmissionAccepted",
        logs: receipt.logs,
      });
      const consumed = parseEventLogs({ abi: f.pass.abi, eventName: "BenefitConsumed", logs: receipt.logs });
      assert.equal(accepted.length, 1);
      assert.equal(consumed.length, 1);
      assert.equal(accepted[0].args.benefitBit, 2n);
      assert.equal(consumed[0].args.benefitBit, 2n);
      assert.equal((await f.pass.read.ticketInfo([1n])).consumedBenefitsMask, 2n);
      await f.reject({ ...benefit, challenge: hash("duplicate benefit") }, /InvalidBenefit/);
      await f.admit(
        await f.credential({
          benefitBit: 4n,
          challenge: hash("merchandise"),
          scanner: gate2.account.address,
        }),
      );
      assert.equal((await f.pass.read.ticketInfo([1n])).consumedBenefitsMask, 6n);
      await f.admit(await f.credential({ tokenId: 2n, challenge: hash("GA") }));
      await f.reject(
        await f.credential({ tokenId: 2n, benefitBit: 1n, challenge: hash("no VIP") }),
        /InvalidBenefit/,
      );
    });

    it("supports contract wallet holder signatures under ERC-1271", async () => {
      const f = await fixture();
      await f.open();
      const c = await f.credential({ tokenId: 4n, holder: f.smart.address });
      await f.reject(c, /InvalidSignature/, await f.sign(c, buyer));
      await f.admit(c);
      same(await f.pass.read.holderOfTicket([4n]), f.smart.address);
      assert.equal(await f.pass.read.ticketState([4n]), 2);
    });

    it("rejects signatures from a different controller even when pass and challenge match", async () => {
      const f = await fixture();
      const another = await viem.deployContract("AdmissionController", [
        f.pass.address,
        hash("new controller"),
      ]);
      await f.pass.write.grantRole([f.role, another.address]);
      await f.open();
      const c = await f.credential();
      await assert.rejects(another.simulate.admit([c, await f.sign(c)], f.gate), /InvalidSignature/);
      await f.admit(c);
      const otherSig = await holder.signTypedData({
        ...f.typed(c),
        domain: { ...f.typed(c).domain, verifyingContract: another.address },
        message: { ...f.typed(c).message, deploymentKey: hash("new controller") },
      });
      await assert.rejects(another.simulate.admit([c, otherSig], f.gate), /TicketUnavailable/);
    });
  });
}
