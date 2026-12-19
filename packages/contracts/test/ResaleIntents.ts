import assert from "node:assert/strict";
import { describe, it } from "node:test";
import hre from "hardhat";
import { keccak256, toHex, zeroHash } from "viem";
import type { Address, Hex } from "viem";
// This uses the actual API encoder instead of duplicating its EIP-712 schema in the test.
import {
  listingTypedData,
  cancellationTypedData,
  intentDigest,
  verifySellerSignature,
  listingCall,
  cancellationCall,
  walletTypedData,
} from "../../../apps/api/src/blockchain/resaleIntents.js";
import type {
  MarketBinding,
  ListIntent,
  CancelIntent,
} from "../../../apps/api/src/blockchain/resaleIntents.js";

const { viem, networkHelpers } = await hre.network.create();
const client = await viem.getPublicClient();
const [admin, organizer, minter, relay, settler, seller, buyer] = await viem.getWalletClients();
const hash = (s: string) => keccak256(toHex(s));
const send = async (sender: typeof seller, call: { to: Address; data: Hex; value: 0n }) => {
  const tx = await sender.sendTransaction({ to: call.to, data: call.data, value: call.value });
  assert.equal((await client.waitForTransactionReceipt({ hash: tx })).status, "success");
};

for (const variant of ["Ticket721", "Ticket1155"] as const) {
  describe("S3-04 API authorization / " + variant, { concurrency: false }, () => {
    async function fixture() {
      const manager = await viem.deployContract("EventManagerV2", [admin.account.address]);
      await manager.write.grantRole([await manager.read.ORGANIZER_ROLE(), organizer.account.address]);
      const start = (await client.getBlock()).timestamp + 100n;
      const config = {
        maxSupply: 1n,
        saleStartsAt: start,
        saleEndsAt: start + 300n,
        resaleEndsAt: start + 1000n,
        admissionStartsAt: start + 1000n,
        admissionEndsAt: start + 2000n,
      };
      const org = { account: organizer.account.address };
      await manager.write.createEvent([config], org);
      await manager.write.createCategory(
        [
          1n,
          {
            maxSupply: 1n,
            faceValueMinor: 4000n,
            maxResalePriceMinor: 3500n,
            assignedSeating: false,
            benefitsMask: 0n,
          },
        ],
        org,
      );
      await manager.write.publishEvent([1n], org);
      const pass =
        variant === "Ticket721"
          ? await viem.deployContract("Ticket721", [admin.account.address, manager.address])
          : await viem.deployContract("Ticket1155", [admin.account.address, manager.address]);
      const ticket = await viem.getContractAt("TicketPassBase", pass.address);
      const key = hash("authorization:" + variant);
      const market = await viem.deployContract("ResaleMarketplace", [
        admin.account.address,
        ticket.address,
        key,
      ]);
      await ticket.write.grantRole([await ticket.read.MINTER_ROLE(), minter.account.address]);
      await ticket.write.grantRole([await ticket.read.MARKETPLACE_ROLE(), market.address]);
      await market.write.grantRole([await market.read.RELAYER_ROLE(), relay.account.address]);
      await market.write.grantRole([await market.read.SETTLER_ROLE(), settler.account.address]);
      await networkHelpers.time.increaseTo(start);
      await ticket.write.fulfilPrimaryOrder([hash("issue"), seller.account.address, 1n, 1n, zeroHash], {
        account: minter.account.address,
      });
      const binding: MarketBinding = {
        chainId: 31337,
        marketplace: market.address,
        ticket: ticket.address,
        deploymentKey: key,
      };
      assert.equal(await client.getChainId(), 31337);
      const base: ListIntent = {
        seller: seller.account.address,
        tokenId: 1n,
        priceMinor: 3500n,
        expiresAt: config.resaleEndsAt,
        nonce: 0n,
        deadline: start + 100n,
      };
      const listing = async (intent = base) => {
        const data = listingTypedData(binding, intent);
        assert.equal(intentDigest(data), await market.read.listingDigest([intent]));
        // Serialize the same payload returned to the browser. The test wallet signs via EIP-712 RPC.
        const wire = JSON.parse(JSON.stringify(walletTypedData(data)));
        const signature = await seller.signTypedData(wire);
        const proof = await verifySellerSignature(data, signature);
        await send(relay, listingCall(binding, intent, proof.signature));
        assert.equal(await market.read.latestListingId([intent.tokenId]), proof.digest);
        return { proof, signature };
      };
      return { manager, ticket, market, binding, base, listing, start };
    }
    it("registers and cancels using the backend encoder, then rejects both replays", async () => {
      const f = await fixture(),
        { proof, signature } = await f.listing();
      const relayed = { account: relay.account.address };
      assert.equal(await f.market.read.nonces([1n]), 1n);
      await assert.rejects(f.market.simulate.registerListing([f.base, signature], relayed), /InvalidNonce/);
      const cancel: CancelIntent = {
        listingId: proof.digest,
        quoteId: hash("quote"),
        nonce: 1n,
        deadline: f.start + 90n,
      };
      const data = cancellationTypedData(f.binding, seller.account.address, cancel);
      assert.equal(intentDigest(data), await f.market.read.cancellationDigest([cancel]));
      const sig = await seller.signTypedData(data);
      await verifySellerSignature(data, sig);
      await assert.rejects(
        f.market.simulate.cancelListing([{ ...cancel, quoteId: hash("swapped quote") }, sig], relayed),
        /InvalidSignature/,
      );
      await send(relay, cancellationCall(f.binding, seller.account.address, cancel, sig));
      assert.equal(await f.market.read.usedCancellationQuotes([cancel.quoteId]), true);
      assert.equal((await f.market.read.getListing([proof.digest])).status, 2);
      assert.equal(await f.market.read.nonces([1n]), 2n);
      await assert.rejects(f.market.simulate.cancelListing([cancel, sig], relayed), /ListingInactive/);
      const next = await f.listing({ ...f.base, nonce: 2n });
      assert.notEqual(next.proof.digest, proof.digest);
      assert.equal(await f.market.read.nonces([1n]), 3n);
    });
    it("rejects foreign domain, deployment key, expiry and changed ownership", async () => {
      const f = await fixture(),
        relayed = { account: relay.account.address };
      for (const binding of [
        { ...f.binding, marketplace: buyer.account.address },
        { ...f.binding, ticket: buyer.account.address },
        { ...f.binding, deploymentKey: hash("another deployment") },
      ]) {
        const sig = await seller.signTypedData(listingTypedData(binding, f.base));
        await assert.rejects(f.market.simulate.registerListing([f.base, sig], relayed), /InvalidSignature/);
      }
      const expired = { ...f.base, deadline: f.start };
      await assert.rejects(
        f.market.simulate.registerListing(
          [expired, await seller.signTypedData(listingTypedData(f.binding, expired))],
          relayed,
        ),
        /InvalidTime/,
      );
      const { proof } = await f.listing();
      await f.market.write.settleResaleOrder([hash("resale"), proof.digest, buyer.account.address, 3500n], {
        account: settler.account.address,
      });
      const stale = { ...f.base, nonce: 2n };
      await assert.rejects(
        f.market.simulate.registerListing(
          [stale, await seller.signTypedData(listingTypedData(f.binding, stale))],
          relayed,
        ),
        /NotHolder/,
      );
      const next = { ...stale, seller: buyer.account.address };
      const data = listingTypedData(f.binding, next),
        sig = await buyer.signTypedData(data);
      await verifySellerSignature(data, sig);
      await send(relay, listingCall(f.binding, next, sig));
      assert.equal(
        (await f.market.read.getListing([intentDigest(data)])).seller.toLowerCase(),
        buyer.account.address.toLowerCase(),
      );
    });
  });
}
