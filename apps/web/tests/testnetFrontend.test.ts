import test from "node:test";
import assert from "node:assert/strict";
import { createServer, resolveConfig } from "vite";
import { SiweMessage } from "siwe";
import {
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  profileFor,
  profiles,
  matchesBackend,
} from "../src/config/networkProfile";
import { bufferedWalletGasPrice } from "../src/config/walletSafety";

const a = (x: number) => getAddress("0x" + x.toString(16).padStart(40, "0"));
const h = (s: string) => keccak256(toHex(s));
const uid = (n: number) =>
  "22222222-2222-4222-8222-" + String(n).padStart(12, "0");
const CHAIN = 421614;
const hexChain = "0x" + CHAIN.toString(16);

test("profiles fix the network, ports, API target and output directory; reject unknown modes", async () => {
  assert.equal(profileFor(undefined), profiles.local);
  assert.throws(() => profileFor("mainnet"));
  for (const [mode, profile] of [
    ["development", profiles.local],
    ["arbitrum-sepolia", profiles["arbitrum-sepolia"]],
  ] as const) {
    const config = await resolveConfig({ mode }, "serve");
    assert.equal(config.server.port, profile.port);
    assert.equal(config.server.strictPort, true);
    assert.equal(
      config.server.proxy?.["/api"] &&
        typeof config.server.proxy["/api"] === "object"
        ? config.server.proxy["/api"].target
        : null,
      "http://127.0.0.1:" + profile.apiPort,
    );
    assert.equal(config.build.outDir, profile.outDir);
  }
  assert.notEqual(profiles.local.outDir, profiles["arbitrum-sepolia"].outDir);
});

test("backend handshake fails closed for wrong network, chain, disconnected DB or malformed response", () => {
  const health = {
    application: "ProleTicket",
    api: "online",
    database: "connected",
    environment: "development",
    network: "local",
    chainId: 31337,
  };
  assert.equal(matchesBackend(profiles.local, health), true);
  assert.equal(matchesBackend(profiles["arbitrum-sepolia"], health), false);
  const remote = { ...health, network: "arbitrum-sepolia", chainId: CHAIN };
  assert.equal(matchesBackend(profiles["arbitrum-sepolia"], remote), true);
  assert.equal(matchesBackend(profiles.local, remote), false);
  for (const invalid of [
    null,
    {},
    { ...remote, chainId: 1 },
    { ...remote, database: "unavailable" },
    { ...remote, api: "offline" },
  ])
    assert.equal(matchesBackend(profiles["arbitrum-sepolia"], invalid), false);
});

test("wallet gas policy addresses observed rejection and retains bounded spending", () => {
  assert.equal(
    bufferedWalletGasPrice(20382000n, 20398000n, 300000n),
    25497500n,
  );
  assert.equal(
    bufferedWalletGasPrice(20728000n, 20398000n, 300000n),
    25910000n,
  );
  assert.throws(() => bufferedWalletGasPrice(1n, 0n, 100000n));
  assert.throws(() =>
    bufferedWalletGasPrice(100_000_000_000_000n, 1n, 300000n),
  );
  assert.throws(() =>
    bufferedWalletGasPrice(10_000_000_000_000n, 1n, 16_000_000n),
  );
});

test("actual Arbitrum Vite mode guards SIWE, resale, scanner and admission operations", async (t) => {
  // Load the actual source via Vite's transform, not a mutable runtime network flag.
  const server = await createServer({
    root: process.cwd(),
    configFile: false,
    mode: "arbitrum-sepolia",
    server: {
      middlewareMode: true,
      hmr: false,
      watch: null,
      preTransformRequests: false,
    },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  t.after(() => server.close());
  const load = (path: string) => server.ssrLoadModule("/src/" + path);
  const net = await load("config/network.ts");
  assert.equal(net.CHAIN_ID, CHAIN);
  const { config } = await load("config/wagmi.ts");
  assert.deepEqual(
    config.chains.map((x: { id: number }) => x.id),
    [CHAIN],
  );
  const account = privateKeyToAccount(generatePrivateKey());
  const owner = account.address;
  const { checkSiweChallenge } = await load("config/siwePolicy.ts");
  const issuedAt = new Date().toISOString(),
    expiresAt = new Date(Date.now() + 300000).toISOString();
  const origin = "http://localhost:5174";
  function siwe(chainId: number, uri = origin, address = owner) {
    return {
      message: new SiweMessage({
        domain: new URL(uri).host,
        address,
        uri,
        version: "1",
        statement: "Sign in to ProleTicket.",
        chainId,
        nonce: "12345678abcdef",
        issuedAt,
        expirationTime: expiresAt,
      }).prepareMessage(),
      expiresAt,
    };
  }
  await t.test("SIWE binds wallet, origin and selected chain", () => {
    checkSiweChallenge(siwe(CHAIN), owner, origin);
    assert.throws(() => checkSiweChallenge(siwe(31337), owner, origin));
    assert.throws(() =>
      checkSiweChallenge(siwe(CHAIN, "http://localhost:5173"), owner, origin),
    );
    assert.throws(() =>
      checkSiweChallenge(siwe(CHAIN, origin, a(9)), owner, origin),
    );
  });
  const session = {
    userId: uid(1),
    address: owner,
    roles: ["CUSTOMER"],
    chainId: CHAIN,
  };
  const { matchingSession: checkoutSession } = await load(
    "features/resaleCheckout/resaleCheckoutApi.ts",
  );
  await t.test("authenticated checkout rejects cross-network sessions", () => {
    assert.equal(checkoutSession(session, owner, CHAIN), true);
    assert.equal(
      checkoutSession({ ...session, chainId: 31337 }, owner, CHAIN),
      false,
    );
    assert.equal(checkoutSession(session, owner, 31337), false);
  });
  const wp = await load("config/walletSafety.ts");
  let active = hexChain,
    prompts = 0;
  const provider = {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (method === "eth_accounts") return [owner];
      if (method === "eth_chainId") return active;
      if (method === "eth_gasPrice") return "0x" + 20382000n.toString(16);
      if (method === "eth_getBlockByNumber")
        return { baseFeePerGas: "0x" + 20398000n.toString(16) };
      if (method === "eth_estimateGas") return "0x493e0";
      if (method === "eth_signTypedData_v4") {
        prompts++;
        return account.signTypedData(JSON.parse(String(params?.[1])));
      }
      throw Error("Unexpected RPC: " + method);
    },
  };
  await t.test(
    "wallet identity and bounded fees use the selected chain",
    async () => {
      assert.deepEqual(await wp.selectedWalletFees(provider, owner, 300000n), {
        gasPrice: 25497500n,
        type: "legacy",
      });
      active = "0x7a69";
      await assert.rejects(
        wp.selectedWalletFees(provider, owner, 300000n),
        /changed/,
      );
      active = hexChain;
    },
  );
  const list = await load("features/resale/resaleWallet.ts");
  const now = BigInt(Math.floor(Date.now() / 1000)),
    market = a(1),
    ticket = a(2),
    dep = h("deployment");
  const e = {
    eligible: true,
    primaryOrderId: "order",
    tokenId: "1",
    variant: "ERC721",
    marketplaceId: "market",
    marketplaceAddress: market,
    ticketAddress: ticket,
    deploymentKey: dep,
    nonce: "0",
    maxResalePriceMinor: "3500",
    resaleEndsAt: String(now + 7200n),
    serverTime: String(now),
  };
  const terms = {
    primaryOrderId: e.primaryOrderId,
    priceMinor: "3000",
    expiresAt: e.resaleEndsAt,
  };
  const p = {
    ...terms,
    marketplaceId: e.marketplaceId,
    deploymentKey: dep,
    nonce: e.nonce,
    deadline: String(now + 90n),
    variant: e.variant,
  };
  const domain = {
    name: "ProleTicket Resale",
    version: "1",
    chainId: CHAIN,
    verifyingContract: market,
  };
  const schema = (entries: [string, string][]) =>
    entries.map(([name, type]) => ({ name, type }));
  const typed = {
    domain,
    primaryType: "ListTicket",
    types: {
      ListTicket: schema([
        ["deploymentKey", "bytes32"],
        ["ticket", "address"],
        ["seller", "address"],
        ["tokenId", "uint256"],
        ["priceMinor", "uint256"],
        ["expiresAt", "uint256"],
        ["nonce", "uint256"],
        ["deadline", "uint256"],
      ]),
    },
    message: {
      deploymentKey: dep,
      ticket,
      seller: owner,
      tokenId: "1",
      priceMinor: terms.priceMinor,
      expiresAt: terms.expiresAt,
      nonce: p.nonce,
      deadline: p.deadline,
    },
  };
  await t.test(
    "resale listing admits Arbitrum digest and rejects the same Hardhat intent",
    async () => {
      const expected = hashTypedData(typed),
        localDigest = hashTypedData({
          ...typed,
          domain: { ...domain, chainId: 31337 },
        });
      assert.equal(
        list.listingWalletData(owner, e, terms, { ...p, digest: expected }, now)
          .typedData.domain.chainId,
        CHAIN,
      );
      assert.throws(() =>
        list.listingWalletData(
          owner,
          e,
          terms,
          { ...p, digest: localDigest },
          now,
        ),
      );
      assert.match(
        await list.signListing(provider, owner, e, terms, {
          ...p,
          digest: expected,
        }),
        /^0x[0-9a-f]{130}$/,
      );
      active = "0x7a69";
      await assert.rejects(
        list.signListing(provider, owner, e, terms, { ...p, digest: expected }),
      );
      active = hexChain;
      assert.equal(prompts, 1);
    },
  );
  const cancel = await load(
    "features/resaleCancellation/cancellationWallet.ts",
  );
  const l = {
    id: "listing",
    marketplaceId: "market",
    listingHash: h("listing"),
    ticketAddress: ticket,
    variant: "ERC721",
    tokenId: "1",
    expiresAt: e.resaleEndsAt,
  };
  const q = {
    id: "quote",
    quoteHash: h("ProleTicket:resale-quote:v1:quote"),
    currency: "EUR",
    totalMinor: "90",
    gasFeeMinor: "90",
    expiresAt: new Date(Number(now + 110n) * 1000).toISOString(),
  };
  const r = {
    id: "reservation",
    status: "HELD",
    listingId: l.id,
    marketplaceId: l.marketplaceId,
    listingHash: l.listingHash,
    ticketAddress: ticket,
    marketplaceAddress: market,
    deploymentKey: dep,
    variant: l.variant,
    tokenId: l.tokenId,
    nonce: "1",
    expiresAt: new Date(Number(now + 240n) * 1000).toISOString(),
  };
  const cp = {
    reservationId: r.id,
    listingId: l.id,
    quoteId: q.id,
    quoteHash: q.quoteHash,
    marketplaceId: r.marketplaceId,
    variant: r.variant,
    deploymentKey: dep,
    nonce: r.nonce,
    currency: "EUR",
    totalMinor: q.totalMinor,
    deadline: String(now + 90n),
  };
  const ct = {
    domain,
    primaryType: "CancelListing",
    types: {
      CancelListing: schema([
        ["deploymentKey", "bytes32"],
        ["ticket", "address"],
        ["seller", "address"],
        ["listingId", "bytes32"],
        ["quoteId", "bytes32"],
        ["nonce", "uint256"],
        ["deadline", "uint256"],
      ]),
    },
    message: {
      deploymentKey: dep,
      ticket,
      seller: owner,
      listingId: l.listingHash,
      quoteId: q.quoteHash,
      nonce: r.nonce,
      deadline: cp.deadline,
    },
  };
  await t.test(
    "resale cancellation signature is also bound to Arbitrum",
    async () => {
      const digest = hashTypedData(ct);
      assert.equal(
        cancel.cancellationWalletData(owner, l, r, q, { ...cp, digest }, now)
          .typedData.domain.chainId,
        CHAIN,
      );
      assert.throws(() =>
        cancel.cancellationWalletData(
          owner,
          l,
          r,
          q,
          {
            ...cp,
            digest: hashTypedData({
              ...ct,
              domain: { ...domain, chainId: 31337 },
            }),
          },
          now,
        ),
      );
      assert.match(
        await cancel.signCancellation(provider, owner, l, r, q, {
          ...cp,
          digest,
        }),
        /^0x[0-9a-f]{130}$/,
      );
    },
  );
  const ad = await load("features/admissionPass/admissionPassPolicy.ts"),
    staff = await load("features/staffAdmission/staffAdmissionPolicy.ts");
  const event = staff.validateEvent({
    eventUuid: uid(2),
    eventId: "1",
    variant: "ERC721",
    title: "Test event",
    venue: "Test venue",
    manager: a(3),
    managerDeploymentUuid: uid(3),
    controller: a(4),
    ticket,
    deploymentKey: dep,
    status: "PUBLISHED",
    admissionOpen: true,
    admissionStartsAt: "1000",
    admissionEndsAt: "2000",
    verifiedBlock: "50",
    verifiedBlockHash: h("block"),
  });
  const scanner = a(5),
    expire = "2026-12-24T18:06:30.000Z";
  const challengeWire = {
    version: 1,
    challenge: h("challenge"),
    eventUuid: event.eventUuid,
    scanner,
    deadline: "1190",
    expiresAt: expire,
  };
  const challenge = staff.validateChallenge(challengeWire, event, scanner);
  const cred = {
    eventId: 1n,
    tokenId: 12n,
    holder: owner,
    scanner,
    challenge: challenge.challenge,
    benefitBit: 0n,
    issuedAt: 1100n,
    deadline: 1190n,
  };
  const adTyped = {
    domain: {
      name: "ProleTicket Admission",
      version: "1",
      chainId: CHAIN,
      verifyingContract: event.controller,
    },
    types: ad.admissionTypes,
    primaryType: "AdmissionCredential",
    message: { deploymentKey: dep, ticket, ...cred },
  };
  const digest = hashTypedData(adTyped);
  const ticketRow = {
    orderId: uid(4),
    ownerGeneration: "2",
    eventId: event.eventUuid,
    variant: "ERC721",
    contractAddress: ticket,
    tokenId: "12",
    admissionStartsAt: "1000",
    admissionEndsAt: "2000",
  };
  const prepared = {
    version: 1,
    eventUuid: event.eventUuid,
    orderId: ticketRow.orderId,
    ownerGeneration: "2",
    variant: "ERC721",
    challenge: challenge.challenge,
    expiresAt: expire,
    digest,
    typedData: JSON.parse(
      JSON.stringify(adTyped, (_k, v) =>
        typeof v === "bigint" ? String(v) : v,
      ),
    ),
  };
  await t.test(
    "holder admission and venue staff verification agree on Arbitrum digest",
    async () => {
      const checked = ad.validatePrepared(
        prepared,
        ticketRow,
        ad.parseChallenge(JSON.stringify(challengeWire), event.eventUuid),
        owner,
      );
      assert.equal(checked.typedData.domain.chainId, CHAIN);
      assert.throws(() =>
        ad.validatePrepared(
          {
            ...prepared,
            typedData: {
              ...prepared.typedData,
              domain: { ...adTyped.domain, chainId: 31337 },
            },
          },
          ticketRow,
          ad.parseChallenge(JSON.stringify(challengeWire), event.eventUuid),
          owner,
        ),
      );
      const signature = await account.signTypedData(adTyped);
      const packet = { version: 1, challenge: challenge.challenge, signature };
      const verified = {
        preparedBlock: "51",
        preparedBlockHash: h("block2"),
        status: "VERIFIED_NOT_SUBMITTED",
        eventUuid: event.eventUuid,
        variant: event.variant,
        challenge: packet.challenge,
        credentialDigest: digest,
        expiresAt: expire,
        verifiedBlock: "51",
        verifiedBlockHash: h("block2"),
        transaction: {
          chainId: CHAIN,
          account: scanner,
          to: event.controller,
          data: encodeFunctionData({
            abi: staff.entryAbi,
            functionName: "admit",
            args: [cred, signature],
          }),
          value: "0",
        },
      };
      const entry = await staff.validateVerified(
        verified,
        event,
        challenge,
        packet,
        scanner,
      );
      assert.equal(entry.digest, digest);
      await assert.rejects(
        staff.validateVerified(
          {
            ...verified,
            transaction: { ...verified.transaction, chainId: 31337 },
          },
          event,
          challenge,
          packet,
          scanner,
        ),
      );
      const wallet = await load(
        "features/staffAdmission/staffAdmissionWallet.ts",
      );
      let sends = 0;
      const scannerProvider = {
        async request({
          method,
          params,
        }: {
          method: string;
          params?: unknown[];
        }) {
          if (method === "eth_accounts") return [scanner];
          if (method === "eth_sendTransaction") {
            sends++;
            assert.equal(
              (params?.[0] as { gasPrice: string }).gasPrice,
              "0x" + 25497500n.toString(16),
            );
            assert.equal(
              (params?.[0] as { chainId: string }).chainId,
              "0x" + CHAIN.toString(16),
            );
            return h("tx");
          }
          return provider.request({ method, params });
        },
      };
      const tx = await wallet.prepareWalletTransaction(
        scannerProvider,
        scanner,
        entry,
      );
      assert.equal(sends, 0);
      assert.equal(await wallet.sendEntry(tx), h("tx"));
      assert.equal(sends, 1);
      assert.match(staff.pendingKey(uid(5), scanner), /^pt:admission:421614:/);
    },
  );
  await t.test(
    "venue staff and organizer recovery keys are isolated from local submissions",
    async () => {
      const sw = await load("features/venueStaff/staffWallet.ts"),
        ow = await load("features/organizer/organizerModel.ts");
      const identity = { userId: uid(6), address: owner, chainId: CHAIN };
      const eventRow = { id: uid(7), deployment_uuid: uid(8) };
      assert.match(
        ow.guardKey(identity, eventRow, "CREATE", eventRow.id),
        /^pt:v2:421614:/,
      );
      assert.throws(() =>
        ow.verifyIdentity({ ...identity, chainId: 31337 }, identity),
      );
      assert.match(
        sw.guardKey({
          ...identity,
          eventUuid: eventRow.id,
          managerDeploymentUuid: eventRow.deployment_uuid,
        }),
        /^pt:staff:421614:/,
      );
      await sw.assertConnected(provider, owner);
      active = "0x7a69";
      await assert.rejects(sw.assertConnected(provider, owner));
      active = hexChain;
    },
  );
});
