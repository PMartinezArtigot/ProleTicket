import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, encodeFunctionData, hashTypedData } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  admissionTypes,
  remainingMs,
} from "../src/features/admissionPass/admissionPassPolicy";
import {
  validateEventPage,
  validateChallenge,
  challengeLifetime,
  parseHolderQr,
  validateVerified,
  entryAbi,
  parsePending,
  pendingKey,
  validateConfirmation,
  type PendingEntry,
} from "../src/features/staffAdmission/staffAdmissionPolicy";
import {
  prepareWalletTransaction,
  sendEntry,
} from "../src/features/staffAdmission/staffAdmissionWallet";
import {
  listStaffEvents,
  createStaffChallenge,
  verifyHolder,
  confirmEntry,
} from "../src/features/staffAdmission/staffAdmissionApi";
import { decodeFrame } from "../src/features/qrCamera/qrFrame";
import encodeQR from "@paulmillr/qr";
import type { Session } from "../src/features/checkout/checkoutApi";
const a = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const h = (s: string) => ("0x" + s.repeat(64)) as Hex;
const uuid = (n: number) =>
  "22222222-2222-4222-8222-" + String(n).padStart(12, "0");
const eventWire = {
  eventUuid: uuid(1),
  eventId: "1",
  variant: "ERC721",
  title: "Test event",
  venue: "Test venue",
  manager: a(2),
  managerDeploymentUuid: uuid(2),
  controller: a(3),
  ticket: a(4),
  deploymentKey: h("b"),
  status: "PUBLISHED",
  admissionOpen: true,
  admissionStartsAt: "1000",
  admissionEndsAt: "2000",
  verifiedBlock: "50",
  verifiedBlockHash: h("c"),
};
const event = validateEventPage({
  events: [eventWire],
  unavailable: 0,
  nextCursor: null,
}).events[0];
const account = privateKeyToAccount(h("1")),
  scanner = a(5);
const expiresAt = "2026-12-24T18:06:30.000Z";
const challenge = validateChallenge(
  {
    version: 1,
    challenge: h("a"),
    eventUuid: event.eventUuid,
    scanner,
    deadline: "1190",
    expiresAt,
  },
  event,
  scanner,
);
const cred = {
  eventId: 1n,
  tokenId: 12n,
  holder: account.address,
  scanner,
  challenge: challenge.challenge,
  benefitBit: 0n,
  issuedAt: 1100n,
  deadline: 1190n,
};
const typed = {
  domain: {
    name: "ProleTicket Admission",
    version: "1",
    chainId: 31337,
    verifyingContract: event.controller,
  },
  types: admissionTypes,
  primaryType: "AdmissionCredential" as const,
  message: {
    deploymentKey: event.deploymentKey,
    ticket: event.ticket,
    ...cred,
  },
};
const session: Session = {
  userId: uuid(3),
  address: scanner,
  chainId: 31337,
  roles: ["VENUE_STAFF"],
};
const pending: PendingEntry = {
  version: 1,
  eventUuid: event.eventUuid,
  variant: "ERC721",
  challenge: challenge.challenge,
  txHash: null,
};

async function signed() {
  const signature = await account.signTypedData(typed);
  const packet = {
    version: 1 as const,
    challenge: challenge.challenge,
    signature,
  };
  const verified = {
    preparedBlock: "51",
    preparedBlockHash: h("d"),
    status: "VERIFIED_NOT_SUBMITTED",
    eventUuid: event.eventUuid,
    variant: event.variant,
    challenge: challenge.challenge,
    credentialDigest: hashTypedData(typed),
    expiresAt,
    verifiedBlock: "51",
    verifiedBlockHash: h("d"),
    transaction: {
      chainId: 31337,
      account: scanner,
      to: event.controller,
      data: encodeFunctionData({
        abi: entryAbi,
        functionName: "admit",
        args: [cred, signature],
      }),
      value: "0",
    },
  };
  return { packet, verified };
}
test("assigned event response is bounded, validated and rejects contradictory eligibility", () => {
  assert.equal(event.eventId, 1n);
  assert.throws(() =>
    validateEventPage({
      events: [{ ...eventWire, status: "CANCELLED" }],
      unavailable: 0,
      nextCursor: null,
    }),
  );
  assert.throws(() =>
    validateEventPage({
      events: [{ ...eventWire, controller: eventWire.ticket }],
      unavailable: 0,
      nextCursor: null,
    }),
  );
  assert.throws(() =>
    validateEventPage({
      events: [eventWire, eventWire],
      unavailable: 0,
      nextCursor: null,
    }),
  );
  assert.throws(() =>
    validateEventPage({
      events: [eventWire],
      unavailable: 10,
      nextCursor: null,
    }),
  );
});
test("staff challenge must be current event and scanner, capped wall and monotonic lifetime", () => {
  assert.throws(() =>
    validateChallenge({ ...challenge, eventUuid: uuid(9) }, event, scanner),
  );
  assert.throws(() =>
    validateChallenge({ ...challenge, scanner: a(9) }, event, scanner),
  );
  assert.throws(() =>
    validateChallenge({ ...challenge, deadline: "2001" }, event, scanner),
  );
  const wall = Date.parse(expiresAt) - 90000;
  const life = challengeLifetime(
    challenge,
    { serverAt: wall + 80000, elapsedMs: 100 },
    wall,
    0,
  );
  assert.equal(remainingMs(life, wall, 0), 8900);
  assert.equal(remainingMs(life, wall - 100000, 8900), 0);
});
test("only exact holder packet for the active challenge is accepted", async () => {
  const { packet } = await signed();
  assert.deepEqual(
    parseHolderQr(JSON.stringify(packet), challenge.challenge),
    packet,
  );
  assert.throws(() =>
    parseHolderQr(
      JSON.stringify({ ...packet, version: 2 }),
      challenge.challenge,
    ),
  );
  assert.throws(() =>
    parseHolderQr(
      JSON.stringify({ ...packet, extra: "x" }),
      challenge.challenge,
    ),
  );
  assert.throws(() =>
    parseHolderQr(
      JSON.stringify({ ...packet, challenge: h("e") }),
      challenge.challenge,
    ),
  );
  assert.throws(() =>
    parseHolderQr(JSON.stringify(challenge), challenge.challenge),
  );
  assert.throws(() =>
    parseHolderQr("https://example.com", challenge.challenge),
  );
});
test("exact verified calldata, EIP-712 signature and deployment binding for both ticket variants", async () => {
  const { packet, verified } = await signed();
  for (const standard of ["ERC721", "ERC1155"] as const) {
    const checked = await validateVerified(
      { ...verified, variant: standard },
      { ...event, variant: standard },
      challenge,
      packet,
      scanner,
    );
    assert.equal(checked.tokenId, "12");
    assert.equal(checked.data, verified.transaction.data);
  }
  for (const alteration of [
    { chainId: 1 },
    { account: a(9) },
    { to: a(9) },
    { value: "1" },
    { data: verified.transaction.data + "00" },
    {
      data: encodeFunctionData({
        abi: entryAbi,
        functionName: "admit",
        args: [{ ...cred, benefitBit: 1n }, packet.signature],
      }),
    },
    {
      data: encodeFunctionData({
        abi: entryAbi,
        functionName: "admit",
        args: [{ ...cred, eventId: 2n }, packet.signature],
      }),
    },
    {
      data: encodeFunctionData({
        abi: entryAbi,
        functionName: "admit",
        args: [{ ...cred, tokenId: 13n }, packet.signature],
      }),
    },
    {
      data: encodeFunctionData({
        abi: entryAbi,
        functionName: "admit",
        args: [{ ...cred, deadline: 1191n }, packet.signature],
      }),
    },
  ])
    await assert.rejects(
      validateVerified(
        {
          ...verified,
          transaction: { ...verified.transaction, ...alteration },
        },
        event,
        challenge,
        packet,
        scanner,
      ),
    );
  await assert.rejects(
    validateVerified(
      { ...verified, credentialDigest: h("e") },
      event,
      challenge,
      packet,
      scanner,
    ),
  );
  await assert.rejects(
    validateVerified(
      verified,
      { ...event, deploymentKey: h("e") },
      challenge,
      packet,
      scanner,
    ),
  );
});
test("wallet estimates and submits only the validated zero-value entry from correct local chain", async () => {
  const { packet, verified } = await signed();
  const entry = await validateVerified(
    verified,
    event,
    challenge,
    packet,
    scanner,
  );
  let count = 0;
  const provider = {
    request: async ({
      method,
      params,
    }: {
      method: string;
      params?: unknown[];
    }) => {
      if (method === "eth_accounts") return [scanner];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "eth_estimateGas") {
        assert.deepEqual(params, [
          {
            from: scanner,
            to: event.controller,
            data: entry.data,
            value: "0x0",
          },
        ]);
        return "0x493e0";
      }
      assert.equal(method, "eth_sendTransaction");
      count++;
      assert.deepEqual(params, [
        {
          from: scanner,
          to: event.controller,
          data: entry.data,
          value: "0x0",
          gas: "0x58228",
        },
      ]);
      return h("f");
    },
  };
  const prepared = await prepareWalletTransaction(provider, scanner, entry);
  assert.equal(count, 0);
  assert.equal(await sendEntry(prepared), h("f"));
  assert.equal(count, 1);
  await assert.rejects(
    prepareWalletTransaction(
      {
        request: async ({ method }: { method: string }) =>
          method === "eth_accounts" ? [a(8)] : "0x7a69",
      },
      scanner,
      entry,
    ),
  );
  await assert.rejects(
    prepareWalletTransaction(
      {
        request: async ({ method }: { method: string }) =>
          method === "eth_accounts"
            ? [scanner]
            : method === "eth_chainId"
              ? "0x7a69"
              : "0x1000000",
      },
      scanner,
      entry,
    ),
  );
});
test("pending guard contains no credentials and receipt succeeds only for its exact identity", () => {
  assert.deepEqual(parsePending(JSON.stringify(pending)), pending);
  assert.throws(() =>
    parsePending(JSON.stringify({ ...pending, signature: "secret" })),
  );
  assert.match(pendingKey(session.userId, scanner), /^pt:admission:31337:/);
  const common = { challenge: pending.challenge, eventUuid: pending.eventUuid };
  assert.equal(
    validateConfirmation({ status: "UNCONFIRMED", ...common }, pending).status,
    "UNCONFIRMED",
  );
  const receipt = {
    status: "CONFIRMED",
    ...common,
    variant: "ERC721",
    transactionHash: h("f"),
    blockNumber: "52",
    blockHash: h("e"),
    admittedAt: "1150",
  };
  assert.equal(validateConfirmation(receipt, pending).status, "CONFIRMED");
  assert.equal(
    validateConfirmation(
      {
        status: "REVERTED",
        ...common,
        transactionHash: h("f"),
        blockNumber: "52",
      },
      pending,
    ).status,
    "REVERTED",
  );
  for (const data of [
    { ...receipt, challenge: h("e") },
    { ...receipt, eventUuid: uuid(8) },
    { ...receipt, variant: "ERC1155" },
    { ...receipt, status: "VERIFIED" },
  ])
    assert.throws(() => validateConfirmation(data, pending));
  assert.throws(() =>
    validateConfirmation(receipt, { ...pending, txHash: h("e") }),
  );
});
test("staff API never transmits unrelated fields, uses identity headers and never echoes private errors", async () => {
  const { packet } = await signed();
  const orig = globalThis.fetch;
  try {
    const expected = [
      ["events", {}],
      ["challenges", { eventUuid: event.eventUuid }],
      ["verify", { challenge: packet.challenge, signature: packet.signature }],
      ["confirm", { challenge: pending.challenge }],
    ];
    let i = 0;
    globalThis.fetch = async (url, init) => {
      const [path, body] = expected[i++];
      assert.equal(url, "/api/admission/staff/" + path);
      assert.equal(init?.method, "POST");
      assert.equal(init?.credentials, "same-origin");
      assert.equal(init?.cache, "no-store");
      assert.deepEqual(JSON.parse(String(init?.body)), body);
      assert.equal(
        new Headers(init?.headers).get("X-Expected-User-Id"),
        session.userId,
      );
      assert.equal(
        new Headers(init?.headers).get("X-Expected-Wallet"),
        scanner,
      );
      return Response.json(
        { error: "private raw credential" },
        { status: i === 4 ? 409 : 200 },
      );
    };
    const c = new AbortController();
    await listStaffEvents(session, null, c.signal);
    await createStaffChallenge(session, event.eventUuid, c.signal);
    await verifyHolder(session, packet, c.signal);
    await assert.rejects(
      confirmEntry(session, pending, c.signal),
      /Admission state changed/,
    );
    assert.equal(i, 4);
  } finally {
    globalThis.fetch = orig;
  }
});
test("scanner prefers native decoding and decodes generated QR through local pixel fallback", async () => {
  const { packet } = await signed();
  const raw = JSON.stringify(packet);
  assert.equal(
    await decodeFrame(
      {} as HTMLVideoElement,
      {} as HTMLCanvasElement,
      { detect: async () => [{ rawValue: raw }] },
      0,
    ),
    raw,
  );
  const matrix = encodeQR(raw, "raw", { ecc: "medium", border: 4, scale: 1 });
  const scale = 3,
    width = matrix.length * scale,
    data = new Uint8ClampedArray(width * width * 4);
  for (let y = 0; y < width; y++)
    for (let x = 0; x < width; x++) {
      const c = matrix[Math.floor(y / scale)][Math.floor(x / scale)] ? 0 : 255;
      data.fill(c, (y * width + x) * 4, (y * width + x) * 4 + 3);
      data[(y * width + x) * 4 + 3] = 255;
    }
  // Exercise the same pixel decoder with a synthetic frame at actual module resolution.
  const canvas = {
    width,
    height: width,
    getContext: () => ({
      drawImage() {},
      getImageData: () => ({ data }),
      clearRect() {},
    }),
  };
  const video = { videoWidth: width, videoHeight: width };
  // This fixture's QR size varies with payload, so provide matching frame resolution.
  // The actual camera tries a fixed sweep; native decoder is preferred when available.
  const decoded = await decodeFrame(
    video as HTMLVideoElement,
    canvas as unknown as HTMLCanvasElement,
    null,
    3,
  );
  assert.equal(decoded, raw);
});

test("benefit challenge, typed signature, verification and confirmation bind the exact operation", async () => {
  const operation = { ...challenge, benefitBit: 4 };
  assert.throws(() => validateChallenge(operation,event,scanner));
  const checked = validateChallenge(operation,event,scanner,4);
  const benefit = {...cred,benefitBit:4n};
  const message = {...typed,message:{...typed.message, ...benefit}};
  const signature = await account.signTypedData(message);
  const packet = {version:1 as const,challenge:checked.challenge,signature};
  const {verified} = await signed();
  const next = {...verified, credentialDigest:hashTypedData(message), transaction:{
    ...verified.transaction,data:encodeFunctionData({abi:entryAbi,functionName:"admit",args:[benefit,signature]})
  }};
  const result = await validateVerified(next,event,checked,packet,scanner);
  assert.equal(result.benefitBit,4);
  assert.equal(result.assistanceSelections,null);
  await assert.rejects(validateVerified(next,event,challenge,packet,scanner));
  await assert.rejects(validateVerified({...next,assistanceSelections:[1]},event,checked,packet,scanner));
  const recovery = {...pending,benefitBit:4};
  assert.deepEqual(parsePending(JSON.stringify(recovery)),recovery);
  const confirmation = {status:"CONFIRMED",eventUuid:event.eventUuid,challenge:checked.challenge,
    variant:event.variant,transactionHash:h("e"),admittedAt:"1130",blockNumber:"55",blockHash:h("f"),benefitBit:4};
  assert.equal(validateConfirmation(confirmation,recovery).status,"CONFIRMED");
  assert.throws(()=>validateConfirmation({...confirmation,benefitBit:2},recovery));
});
test("private support is narrowly decoded from verified entry response only", async () => {
  const {packet,verified}=await signed();
  const result=await validateVerified({...verified,assistanceSelections:[1,64]},event,challenge,packet,scanner);
  assert.deepEqual(result.assistanceSelections,[1,64]);
  for(const selections of [[1,1],[128],["1"],["diagnosis"],{},null])
    await assert.rejects(validateVerified({...verified,assistanceSelections:selections},event,challenge,packet,scanner));
  assert.equal(JSON.stringify(packet).includes("assistance"),false);
});
