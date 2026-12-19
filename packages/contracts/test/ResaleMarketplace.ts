import assert from "node:assert/strict";
import { describe, it } from "node:test";
import hre from "hardhat";
import { hashTypedData, keccak256, parseEventLogs, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";

const { viem, networkHelpers } = await hre.network.create();
const client = await viem.getPublicClient();
const [admin, organizer, minter, relay, settler, seller, buyer, third] = await viem.getWalletClients();
const hash = (label: string) => keccak256(toHex(label));
const same = (a: string, b: string) => assert.equal(a.toLowerCase(), b.toLowerCase());
const key = hash("disposable marketplace generation");
const seat = hash("NORTH/A/1");
const primaryOrder = hash("primary");
const resaleOrder = hash("resale");
const quote = hash("mock cancellation quote");
const status = { unknown: 0, active: 1, cancelled: 2, filled: 3, expired: 4, invalidated: 5, suspended: 6 };
const common = [
  { name: "deploymentKey", type: "bytes32" },
  { name: "ticket", type: "address" },
  { name: "seller", type: "address" },
] as const;
const replay = [
  { name: "nonce", type: "uint256" },
  { name: "deadline", type: "uint256" },
] as const;
const listingTypes = {
  ListTicket: [
    ...common,
    { name: "tokenId", type: "uint256" },
    { name: "priceMinor", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
    ...replay,
  ],
} as const;
const cancelTypes = {
  CancelListing: [
    ...common,
    { name: "listingId", type: "bytes32" },
    { name: "quoteId", type: "bytes32" },
    ...replay,
  ],
} as const;
type ListIntent = {
  seller: Address; tokenId: bigint; priceMinor: bigint; expiresAt: bigint; nonce: bigint; deadline: bigint;
};
type CancelIntent = { listingId: Hex; quoteId: Hex; nonce: bigint; deadline: bigint };

async function receipt(hash: Hex) {
  const result = await client.waitForTransactionReceipt({ hash });
  assert.equal(result.status, "success");
  return result;
}

for (const variant of ["Ticket721", "Ticket1155"] as const) {
  describe(`ResaleMarketplace / ${variant}`, { concurrency: false }, () => {
    async function fixture() {
      const manager = await viem.deployContract("EventManagerV2", [admin.account.address]);
      await manager.write.grantRole([await manager.read.ORGANIZER_ROLE(), organizer.account.address]);
      const owner = await viem.getContractAt("EventManagerV2", manager.address, { client: { wallet: organizer } });
      const now = (await client.getBlock()).timestamp;
      const config = {
        maxSupply: 2n, saleStartsAt: now + 100n, saleEndsAt: now + 500n,
        resaleEndsAt: now + 2000n, admissionStartsAt: now + 2000n, admissionEndsAt: now + 3000n,
      };
      await owner.write.createEvent([config]);
      await owner.write.createCategory([1n, {
        maxSupply: 1n, faceValueMinor: 4000n, maxResalePriceMinor: 3500n,
        assignedSeating: true, benefitsMask: 7n,
      }]);
      await owner.write.createCategory([1n, {
        maxSupply: 1n, faceValueMinor: 2000n, maxResalePriceMinor: 0n,
        assignedSeating: false, benefitsMask: 0n,
      }]);
      await owner.write.registerSeats([1n, 1n, [seat]]);
      await owner.write.publishEvent([1n]);
      const args = [admin.account.address, manager.address] as const;
      const pass = variant === "Ticket721"
        ? await viem.deployContract("Ticket721", args)
        : await viem.deployContract("Ticket1155", args);
      const ticket = await viem.getContractAt("TicketPassBase", pass.address);
      const market = await viem.deployContract("ResaleMarketplace", [admin.account.address, ticket.address, key]);
      await market.write.grantRole([await market.read.RELAYER_ROLE(), relay.account.address]);
      await market.write.grantRole([await market.read.SETTLER_ROLE(), settler.account.address]);
      await ticket.write.grantRole([await ticket.read.MINTER_ROLE(), minter.account.address]);
      await ticket.write.grantRole([await ticket.read.MARKETPLACE_ROLE(), market.address]);
      await networkHelpers.time.increaseTo(config.saleStartsAt);
      await ticket.write.fulfilPrimaryOrder(
        [primaryOrder, seller.account.address, 1n, 1n, seat], { account: minter.account.address },
      );
      await ticket.write.fulfilPrimaryOrder(
        [hash("general admission"), seller.account.address, 1n, 2n, zeroHash], { account: minter.account.address },
      );

      const domain = {
        name: "ProleTicket Resale", version: "1",
        chainId: await client.getChainId(), verifyingContract: market.address,
      } as const;
      const base: ListIntent = {
        seller: seller.account.address, tokenId: 1n, priceMinor: 3500n,
        expiresAt: config.resaleEndsAt, nonce: 0n, deadline: now + 350n,
      };
      function typed(intent: ListIntent) {
        return {
          domain, primaryType: "ListTicket", types: listingTypes,
          message: { deploymentKey: key, ticket: ticket.address, ...intent },
        } as const;
      }
      async function sign(intent = base, signer = seller) {
        return signer.signTypedData(typed(intent));
      }
      const relayed = { account: relay.account.address };
      const settled = { account: settler.account.address };
      async function list(intent = base, signer = seller) {
        const signature = await sign(intent, signer);
        const id = hashTypedData(typed(intent));
        assert.equal(await market.read.listingDigest([intent]), id);
        const tx = await receipt(await market.write.registerListing([intent, signature], relayed));
        const logs = parseEventLogs({ abi: market.abi, logs: tx.logs, eventName: "ListingCreated" });
        assert.equal(logs.length, 1);
        assert.equal(logs[0].args.listingId, id);
        assert.equal(logs[0].args.priceMinor, intent.priceMinor);
        return id;
      }
      async function cancellation(id: Hex, changes: Partial<CancelIntent> = {}, signer = seller) {
        const intent: CancelIntent = { listingId: id, quoteId: quote, nonce: 1n, deadline: now + 330n, ...changes };
        const data = {
          domain, primaryType: "CancelListing", types: cancelTypes,
          message: { deploymentKey: key, ticket: ticket.address, seller: seller.account.address, ...intent },
        } as const;
        assert.equal(await market.read.cancellationDigest([intent]), hashTypedData(data));
        return [intent, await signer.signTypedData(data)] as const;
      }
      const order = (id: Hex, who: Address = buyer.account.address, price = 3500n, ref = resaleOrder) =>
        [ref, id, who, price] as const;
      const state = async (id: Hex) => (await market.read.getListing([id])).status;
      const rejectList = async (intent: ListIntent, reason: RegExp) => {
        await assert.rejects(market.simulate.registerListing([intent, await sign(intent)], relayed), reason);
      };
      return { market, ticket, owner, config, domain, base, typed, sign, list, cancellation, order,
        relayed, settled, state, rejectList };
    }

    it("binds the correct pass, manager, deployment key and authorized senders", async () => {
      const f = await fixture();
      same(await f.market.read.ticket(), f.ticket.address);
      same(await f.market.read.manager(), f.owner.address);
      assert.equal(await f.market.read.deploymentKey(), key);
      assert.equal(await f.state(zeroHash), status.unknown);
      for (const account of [admin, seller, settler]) {
        await assert.rejects(f.market.simulate.registerListing(
          [f.base, await f.sign()], { account: account.account.address },
        ), /AccessControlUnauthorizedAccount/);
      }
      const id = await f.list();
      await assert.rejects(f.market.simulate.cancelListing(
        await f.cancellation(id), { account: seller.account.address },
      ), /AccessControlUnauthorizedAccount/);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id), f.relayed), /AccessControlUnauthorizedAccount/);
      await assert.rejects(f.ticket.simulate.marketplaceTransfer(
        [resaleOrder, 1n, seller.account.address, buyer.account.address, 3500n], f.settled,
      ), /AccessControlUnauthorizedAccount/);
    });

    it("checks the holder, pass permission, unknown IDs and category cap before listing", async () => {
      const f = await fixture();
      await f.rejectList({ ...f.base, seller: buyer.account.address }, /NotHolder/);
      await f.rejectList({ ...f.base, tokenId: 999n }, /TicketUnavailable/);
      await f.rejectList({ ...f.base, priceMinor: 3501n }, /InvalidPrice/);
      await f.ticket.write.revokeRole([await f.ticket.read.MARKETPLACE_ROLE(), f.market.address]);
      await f.rejectList(f.base, /TicketUnavailable/);
      assert.equal(await f.market.read.nonces([1n]), 0n);
    });

    it("rejects forged, altered, cross-chain, cross-market and old deployment signatures", async () => {
      const f = await fixture();
      const data = f.typed(f.base);
      const signatures = [
        await f.sign(f.base, buyer),
        await f.sign({ ...f.base, priceMinor: 3499n }),
        await f.sign({ ...f.base, expiresAt: f.base.expiresAt - 1n }),
        await seller.signTypedData({ ...data, domain: { ...data.domain, chainId: 1 } }),
        await seller.signTypedData({ ...data, domain: { ...data.domain, verifyingContract: f.ticket.address } }),
        await seller.signTypedData({ ...data, message: { ...data.message, deploymentKey: hash("old chain") } }),
        await seller.signTypedData({ ...data, message: { ...data.message, ticket: f.owner.address } }),
      ];
      for (const sig of signatures) {
        await assert.rejects(f.market.simulate.registerListing([f.base, sig], f.relayed), /InvalidSignature/);
      }
      assert.equal(await f.market.read.nonces([1n]), 0n);
    });

    it("checks exact authorization deadlines and the event resale cutoff", async () => {
      const f = await fixture();
      await f.rejectList({ ...f.base, expiresAt: f.base.expiresAt + 1n }, /InvalidTime/);
      await f.rejectList({ ...f.base, expiresAt: f.base.deadline - 1n }, /InvalidTime/);
      await networkHelpers.time.increaseTo(f.base.deadline);
      await f.rejectList(f.base, /InvalidTime/);
      await networkHelpers.time.increaseTo(f.config.resaleEndsAt);
      await f.rejectList(f.base, /TicketUnavailable/);
    });

    it("prevents replay and two concurrent active listings for the same ticket", async () => {
      const f = await fixture();
      const id = await f.list();
      assert.equal(await f.market.read.latestListingId([1n]), id);
      assert.equal(await f.state(id), status.active);
      await f.rejectList(f.base, /InvalidNonce/);
      await f.rejectList({ ...f.base, nonce: 1n, priceMinor: 3000n }, /AlreadyListed/);
      same(await f.ticket.read.holderOfTicket([1n]), seller.account.address);
    });

    it("enforces zero-price ceilings and keeps token nonces independent", async () => {
      const f = await fixture();
      await f.rejectList({ ...f.base, tokenId: 2n, priceMinor: 1n }, /InvalidPrice/);
      const id = await f.list({ ...f.base, tokenId: 2n, priceMinor: 0n });
      await receipt(await f.market.write.settleResaleOrder(f.order(id, buyer.account.address, 0n), f.settled));
      same(await f.ticket.read.holderOfTicket([2n]), buyer.account.address);
      assert.equal(await f.market.read.nonces([1n]), 0n);
      assert.equal(await f.market.read.nonces([2n]), 2n);
    });

    it("binds cancellation to seller, quote, nonce, deadline and listing", async () => {
      const f = await fixture();
      const id = await f.list();
      const [c, sig] = await f.cancellation(id);
      const other = await f.list({ ...f.base, tokenId: 2n, priceMinor: 0n });
      for (const change of [{ quoteId: hash("swapped quote") }, { listingId: other }, { deadline: c.deadline + 1n }]) {
        await assert.rejects(f.market.simulate.cancelListing([{ ...c, ...change }, sig], f.relayed), /InvalidSignature/);
      }
      await assert.rejects(f.market.simulate.cancelListing(await f.cancellation(id, {}, buyer), f.relayed), /InvalidSignature/);
      await assert.rejects(f.market.simulate.cancelListing([{ ...c, quoteId: zeroHash }, sig], f.relayed), /InvalidQuote/);
      await assert.rejects(f.market.simulate.cancelListing([{ ...c, nonce: 0n }, sig], f.relayed), /InvalidNonce/);
      await networkHelpers.time.increaseTo(c.deadline);
      await assert.rejects(f.market.simulate.cancelListing([c, sig], f.relayed), /InvalidTime/);
      assert.equal(await f.state(id), status.active);
      assert.equal(await f.market.read.usedCancellationQuotes([quote]), false);
    });

    it("cancellation wins, blocks purchase and replay, and permits fresh consent", async () => {
      const f = await fixture();
      const id = await f.list();
      const cancellation = await f.cancellation(id);
      const tx = await receipt(await f.market.write.cancelListing(cancellation, f.relayed));
      const logs = parseEventLogs({ abi: f.market.abi, logs: tx.logs, eventName: "ListingCancelled" });
      assert.equal(logs[0].args.quoteId, quote);
      assert.equal(await f.state(id), status.cancelled);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id), f.settled), /ListingInactive/);
      await assert.rejects(f.market.simulate.cancelListing(cancellation, f.relayed), /ListingInactive/);
      same(await f.ticket.read.holderOfTicket([1n]), seller.account.address);
      const next = await f.list({ ...f.base, nonce: 2n });
      assert.notEqual(next, id);
      await assert.rejects(f.market.simulate.cancelListing(await f.cancellation(next, { nonce: 3n }), f.relayed), /InvalidQuote/);
      assert.equal(await f.state(next), status.active);
    });

    it("rejects self-purchase, zero buyer, wrong asking price and used or empty orders", async () => {
      const f = await fixture();
      const id = await f.list();
      for (const address of [zeroAddress, seller.account.address]) {
        await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id, address), f.settled), /InvalidBuyer/);
      }
      for (const price of [0n, 3499n, 3501n]) {
        await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id, buyer.account.address, price), f.settled), /InvalidPrice/);
      }
      for (const ref of [zeroHash, primaryOrder]) {
        await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id, buyer.account.address, 3500n, ref), f.settled), /InvalidOrder/);
      }
      assert.equal(await f.state(id), status.active);
    });

    it("settlement wins, preserves seat and benefits, and allows only the new holder to relist", async () => {
      const f = await fixture();
      const id = await f.list();
      const cancel = await f.cancellation(id);
      const tx = await receipt(await f.market.write.settleResaleOrder(f.order(id), f.settled));
      const logs = parseEventLogs({ abi: f.market.abi, logs: tx.logs, eventName: "ListingFilled" });
      assert.equal(logs.length, 1);
      const sale = logs[0].args;
      assert.equal(sale.listingId, id);
      assert.equal(sale.orderHash, resaleOrder);
      assert.equal(sale.priceMinor, f.base.priceMinor);
      same(sale.buyer, buyer.account.address);
      same(sale.seller, seller.account.address);
      assert.equal(await f.state(id), status.filled);
      assert.equal(await f.ticket.read.fulfilledOrderToken([resaleOrder]), 1n);
      same(await f.ticket.read.holderOfTicket([1n]), buyer.account.address);
      const info = await f.ticket.read.ticketInfo([1n]);
      assert.equal(info.seatKey, seat);
      assert.equal(info.benefitsMask, 7n);
      if (variant === "Ticket721") {
        const nft = await viem.getContractAt("Ticket721", f.ticket.address);
        same(await nft.read.ownerOf([1n]), buyer.account.address);
      } else {
        const nft = await viem.getContractAt("Ticket1155", f.ticket.address);
        assert.equal(await nft.read.balanceOf([buyer.account.address, 1n]), 1n);
        assert.equal(await nft.read.balanceOf([seller.account.address, 1n]), 0n);
      }
      await assert.rejects(f.market.simulate.cancelListing(cancel, f.relayed), /ListingInactive/);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id), f.settled), /ListingInactive/);
      await f.rejectList({ ...f.base, nonce: 2n }, /NotHolder/);
      const next = await f.list({ ...f.base, seller: buyer.account.address, nonce: 2n }, buyer);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(next, third.account.address), f.settled), /InvalidOrder/);
      await receipt(await f.market.write.settleResaleOrder(f.order(next, seller.account.address, 3500n, hash("second sale")), f.settled));
      await f.rejectList(f.base, /InvalidNonce/);
      assert.equal(await f.market.read.nonces([1n]), 4n);
    });

    it("expires without cleanup and accepts a new listing after the primary sale ends", async () => {
      const f = await fixture();
      const first = await f.list({ ...f.base, expiresAt: f.config.saleEndsAt });
      await networkHelpers.time.increaseTo(f.config.saleEndsAt);
      assert.equal(await f.state(first), status.expired);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(first), f.settled), /ListingInactive/);
      const next = await f.list({ ...f.base, nonce: 1n, deadline: f.config.resaleEndsAt });
      assert.equal(await f.state(next), status.active);
      assert.equal(await f.state(first), status.expired);
      await networkHelpers.time.increaseTo(f.config.resaleEndsAt);
      assert.equal(await f.state(next), status.expired);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(next), f.settled), /ListingInactive/);
    });

    it("invalidates listings immediately when the organizer cancels the event", async () => {
      const f = await fixture();
      const id = await f.list();
      await f.owner.write.cancelEvent([1n]);
      assert.equal(await f.state(id), status.invalidated);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id), f.settled), /ListingInactive/);
      await assert.rejects(f.market.simulate.cancelListing(await f.cancellation(id), f.relayed), /ListingInactive/);
      await f.rejectList({ ...f.base, tokenId: 2n, priceMinor: 0n }, /TicketUnavailable/);
      assert.equal(await f.ticket.read.isFulfilledOrder([resaleOrder]), false);
    });

    it("suspends active listings while marketplace authority is revoked", async () => {
      const f = await fixture();
      const id = await f.list();
      const role = await f.ticket.read.MARKETPLACE_ROLE();
      await f.ticket.write.revokeRole([role, f.market.address]);
      assert.equal(await f.state(id), status.suspended);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id), f.settled), /ListingInactive/);
      await f.ticket.write.grantRole([role, f.market.address]);
      assert.equal(await f.state(id), status.active);
    });

    it("rechecks current ownership if a separate privileged transfer changed the holder", async () => {
      const f = await fixture();
      const id = await f.list();
      // Fault injection on disposable contracts only. Deployed passes must have one marketplace.
      await f.ticket.write.grantRole([await f.ticket.read.MARKETPLACE_ROLE(), admin.account.address]);
      await f.ticket.write.marketplaceTransfer([hash("unexpected transfer"), 1n, seller.account.address, third.account.address, 1n]);
      assert.equal(await f.state(id), status.invalidated);
      await assert.rejects(f.market.simulate.settleResaleOrder(f.order(id), f.settled), /ListingInactive/);
    });

    it("rolls back a rejected receiver transfer without losing the order or listing", async () => {
      const f = await fixture();
      const id = await f.list();
      const bad = await viem.deployContract("TicketRejectingReceiver", []);
      // Submit with explicit gas to exercise the EVM revert. Some node profiles return a failed receipt.
      await assert.rejects(async () => {
        const tx = await f.market.write.settleResaleOrder(f.order(id, bad.address), { ...f.settled, gas: 900000n });
        const r = await client.waitForTransactionReceipt({ hash: tx });
        if (r.status === "reverted") throw new Error("reverted receipt");
      }, /InvalidReceiver|reverted receipt/);
      assert.equal(await f.state(id), status.active);
      assert.equal(await f.market.read.nonces([1n]), 1n);
      assert.equal(await f.ticket.read.isFulfilledOrder([resaleOrder]), false);
      same(await f.ticket.read.holderOfTicket([1n]), seller.account.address);
      await receipt(await f.market.write.settleResaleOrder(f.order(id), f.settled));
      assert.equal(await f.state(id), status.filled);
    });
  });
}
