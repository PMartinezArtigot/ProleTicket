import { test } from "node:test";
import assert from "node:assert/strict";
import { hashTypedData, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import decodeQR from "@paulmillr/qr/decode.js";
import {
  admissionTypes, canPrepareAdmission, canPrepareBenefit, parseChallenge, validatePrepared,
  validateAuthorized, makeLifetime, remainingMs, packetJson, type AdmissionTicket,
} from "../src/features/admissionPass/admissionPassPolicy";
import { walletPayload, signAdmission } from "../src/features/admissionPass/admissionWallet";
import { authorizePass, preparePass } from "../src/features/admissionPass/admissionApi";
import { admissionQrMatrix } from "../src/features/admissionPass/admissionQr";
import type { Session } from "../src/features/checkout/checkoutApi";

const a = (x: number) => getAddress("0x" + x.toString(16).padStart(40, "0"));
const h = (s: string) => ("0x" + s.repeat(64)) as `0x${string}`;
// Synthetic test-only key, never used for application accounts or real funds.
const account = privateKeyToAccount(h("1"));
const eventId = "22222222-2222-4222-8222-222222222222";
const ticket: AdmissionTicket = {
  orderId: "33333333-3333-4333-8333-333333333333", ownerGeneration: "2",
  eventId, variant: "ERC721", contractAddress: a(3), tokenId: "12",
  admissionStartsAt: "1799999990", admissionEndsAt: "1800000200",
};
const session: Session = { userId: "11111111-1111-4111-8111-111111111111", address: account.address, roles: ["CUSTOMER"], chainId: 31337 };
const expiresAt = "2026-12-22T12:01:30.000Z";
const now = Date.parse("2026-12-22T12:00:00.000Z");
const staff = { version: 1, challenge: h("a"), eventUuid: eventId, scanner: a(5), deadline: "1800000090", expiresAt };
const challenge = parseChallenge(JSON.stringify(staff), eventId);
const typed = {
  domain: { name: "ProleTicket Admission", version: "1", chainId: 31337, verifyingContract: a(4) },
  types: admissionTypes, primaryType: "AdmissionCredential" as const,
  message: { deploymentKey: h("b"), ticket: a(3), eventId: 27n, tokenId: 12n, holder: account.address,
    scanner: a(5), challenge: staff.challenge, benefitBit: 0n, issuedAt: 1800000000n, deadline: 1800000090n },
};
const wire = JSON.parse(JSON.stringify(typed, (_k, v: unknown) => typeof v === "bigint" ? String(v) : v));
const prepared = { version: 1, eventUuid: eventId, orderId: ticket.orderId, ownerGeneration: ticket.ownerGeneration,
  variant: ticket.variant, challenge: staff.challenge, expiresAt, digest: hashTypedData(typed), typedData: wire };

test("only issued published tickets offer admission; challenge input requires exact version/event and nonzero hash", () => {
  assert.equal(canPrepareAdmission({ state: "ISSUED", eventStatus: "PUBLISHED", redeemed: false }), true);
  assert.equal(canPrepareAdmission({ state: "ISSUED", eventStatus: "PUBLISHED", redeemed: true }), false);
  assert.equal(canPrepareAdmission({ state: "REDEEMED", eventStatus: "PUBLISHED", redeemed: false }), false);
  assert.equal(canPrepareAdmission({ state: "ISSUED", eventStatus: "CANCELLED", redeemed: false }), false);
  assert.deepEqual(parseChallenge(staff.challenge, eventId), { challenge: staff.challenge });
  assert.throws(() => parseChallenge(h("0"), eventId));
  assert.throws(() => parseChallenge(JSON.stringify({ ...staff, eventUuid: "other" }), eventId));
  assert.throws(() => parseChallenge(JSON.stringify({ ...staff, version: 2 }), eventId));
  assert.throws(() => parseChallenge(JSON.stringify({ ...staff, extra: true }), eventId));
  assert.throws(() => parseChallenge("https://example.com", eventId));
});

test("validates exact EIP-712 scope, digest and both ticket variants", () => {
  for (const variant of ["ERC721", "ERC1155"] as const) {
    const p = validatePrepared({ ...prepared, variant }, { ...ticket, variant }, challenge, session.address);
    assert.equal(p.digest, hashTypedData(typed));
    assert.deepEqual(p.typedData, typed);
  }
  for (const change of [
    { orderId: "other" }, { ownerGeneration: "1" }, { eventUuid: "other" }, { variant: "ERC1155" },
    { challenge: h("c") }, { digest: h("d") }, { expiresAt: "2026-12-22T12:01:31.000Z" },
  ]) assert.throws(() => validatePrepared({ ...prepared, ...change }, ticket, challenge, session.address));
  for (const change of [
    { ticket: a(9) }, { tokenId: "13" }, { holder: a(9) }, { scanner: a(9) }, { benefitBit: "1" },
    { challenge: h("c") }, { deadline: "1800000091" }, { issuedAt: "1799999989" }, { eventId: "0" },
  ]) assert.throws(() => validatePrepared({ ...prepared, typedData: { ...wire, message: { ...wire.message, ...change } } }, ticket, challenge, session.address));
  assert.throws(() => validatePrepared({ ...prepared, typedData: { ...wire, domain: { ...wire.domain, chainId: 1 } } }, ticket, challenge, session.address));
  assert.throws(() => validatePrepared({ ...prepared, typedData: { ...wire, types: { AdmissionCredential: [...admissionTypes.AdmissionCredential].reverse() } } }, ticket, challenge, session.address));
});

test("wallet request is typed-data only, verifies actual signer and rejects wrong account/network", async () => {
  const p = validatePrepared(prepared, ticket, challenge, session.address);
  const calls: string[] = [];
  const provider = { async request({ method, params }: { method: string; params?: unknown[] }) {
    calls.push(method);
    if (method === "eth_accounts") return [session.address];
    if (method === "eth_chainId") return "0x7a69";
    assert.equal(method, "eth_signTypedData_v4");
    assert.deepEqual(params, [session.address, walletPayload(p)]);
    const payload = JSON.parse(String(params?.[1]));
    assert.equal(payload.message.tokenId, "12");
    assert.equal(payload.types.EIP712Domain.length, 4);
    return account.signTypedData(typed);
  } };
  const signed = await signAdmission(provider, session.address, p);
  assert.equal(signed, await account.signTypedData(typed));
  assert.equal(calls.filter(s => s === "eth_signTypedData_v4").length, 1);
  await assert.rejects(signAdmission({ request: async ({ method }: { method: string }) =>
    method === "eth_accounts" ? [a(9)] : "0x7a69" }, session.address, p));
  await assert.rejects(signAdmission({ request: async ({ method }: { method: string }) =>
    method === "eth_accounts" ? [session.address] : "0x1" }, session.address, p));
  const other = privateKeyToAccount(h("2"));
  await assert.rejects(signAdmission({ request: async ({ method }: { method: string }) =>
    method === "eth_accounts" ? [session.address] : method === "eth_chainId" ? "0x7a69" : other.signTypedData(typed) }, session.address, p));
});

test("QR contains only exact approved packet, with quiet zone and successful image decode", async () => {
  const p = validatePrepared(prepared, ticket, challenge, session.address);
  const signature = await account.signTypedData(typed);
  const response = { status: "SIGNED", packet: { version: 1, challenge: p.challenge, signature }, digest: p.digest, expiresAt };
  const packet = validateAuthorized(response, p, signature);
  const json = packetJson(packet);
  assert.deepEqual(JSON.parse(json), response.packet);
  for (const wrong of [
    { ...response, digest: h("e") },
    { ...response, status: "VERIFIED" },
    { ...response, packet: { ...response.packet, signature: "0x" + "11".repeat(65) } },
    { ...response, packet: { ...response.packet, orderId: ticket.orderId } },
  ]) assert.throws(() => validateAuthorized(wrong, p, signature));
  const matrix = admissionQrMatrix(packet);
  assert.ok(matrix.length > 21 && matrix.length < 81);
  assert.ok(matrix.every(row => row.length === matrix.length));
  assert.ok(matrix.slice(0, 4).every(row => row.every(v => !v)));
  const scale = 3, width = matrix.length * scale;
  const data = new Uint8Array(width * width * 3);
  for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
    data.fill(matrix[Math.floor(y / scale)][Math.floor(x / scale)] ? 0 : 255, (y * width + x) * 3, (y * width + x) * 3 + 3);
  }
  assert.equal(decodeQR({ width, height: width, data }), json);
});

test("expiry can't be extended by a backward device clock or an excessively long server wall deadline", () => {
  const p = validatePrepared(prepared, ticket, challenge, session.address);
  const life = makeLifetime(p, now + 10000, 50);
  assert.equal(remainingMs(life, now + 10000, 50), 80000);
  assert.equal(remainingMs(life, now - 100000, 80050), 0);
  assert.equal(remainingMs(life, now + 90000, 100), 0);
  assert.throws(() => makeLifetime(p, now + 90000, 50));
  const cap = makeLifetime({ ...p, expiresAt: "2026-12-22T13:00:00.000Z" }, now, 0);
  assert.equal(remainingMs(cap, now, 0), 90000);
  const serverCap = makeLifetime(p, now - 100000, 0, { serverAt: now + 80000, elapsedMs: 200 });
  assert.equal(remainingMs(serverCap, now - 100000, 0), 8800);
});

test("holder API sends only expected fields and identity with no-store and abortable requests", async () => {
  const original = globalThis.fetch;
  try {
    let count = 0;
    const c = new AbortController();
    const sig = await account.signTypedData(typed);
    globalThis.fetch = async (url, init) => {
      count++;
      assert.equal(init?.method, "POST");
      assert.equal(init?.credentials, "same-origin");
      assert.equal(init?.cache, "no-store");
      assert.equal(new Headers(init?.headers).get("X-Expected-User-Id"), session.userId);
      assert.equal(new Headers(init?.headers).get("X-Expected-Wallet"), session.address);
      assert.ok(init?.signal);
      assert.equal(url, "/api/admission/holder/" + (count === 1 ? "prepare" : "authorize"));
      assert.deepEqual(JSON.parse(String(init?.body)), count === 1
        ? { challenge: staff.challenge, orderId: ticket.orderId, ownerGeneration: ticket.ownerGeneration }
        : { challenge: staff.challenge, signature: sig });
      return Response.json(count === 1 ? prepared : { error: "private signature must not be echoed" }, { status: count === 1 ? 200 : 409 });
    };
    assert.deepEqual((await preparePass(session, ticket, challenge, c.signal)).data, prepared);
    await assert.rejects(authorizePass(session, staff.challenge, sig, c.signal), /Admission unavailable/);
    assert.equal(count, 2);
  } finally { globalThis.fetch = original; }
});

test("holder can authorize only a known unused benefit after entry and with an explicit challenge envelope", () => {
  const operation = {...staff,benefitBit:4};
  const expected = parseChallenge(JSON.stringify(operation),eventId);
  for(const bit of [0,3,64,"4"]) assert.throws(()=>parseChallenge(JSON.stringify({...staff,benefitBit:bit}),eventId));
  const nextTyped = {...typed,message:{...typed.message,benefitBit:4n}};
  const response = {...prepared,digest:hashTypedData(nextTyped),typedData:JSON.parse(JSON.stringify(nextTyped,(_k,v:unknown)=>typeof v==="bigint"?String(v):v))};
  const holder = {...ticket,state:"REDEEMED" as const,redeemed:true,eventStatus:"PUBLISHED",benefitsMask:5,consumedBenefitsMask:1};
  assert.equal(validatePrepared(response,holder,expected,session.address).typedData.message.benefitBit,4n);
  assert.throws(()=>validatePrepared(response,{...holder,consumedBenefitsMask:5},expected,session.address));
  assert.throws(()=>validatePrepared(response,{...holder,state:"ISSUED",redeemed:false},expected,session.address));
  assert.throws(()=>validatePrepared(response,holder,parseChallenge(staff.challenge,eventId),session.address));
});

test("VIP pass button is eligible only after entry with a known unused benefit", () => {
  const t = {state:"REDEEMED" as const,eventStatus:"PUBLISHED",redeemed:true,benefitsMask:5,consumedBenefitsMask:1};
  assert.equal(canPrepareBenefit(t),true);
  assert.equal(canPrepareBenefit({...t,consumedBenefitsMask:5}),false);
  assert.equal(canPrepareBenefit({...t,state:"ISSUED",redeemed:false}),false);
  assert.equal(canPrepareBenefit({...t,eventStatus:"CANCELLED"}),false);
  assert.equal(canPrepareBenefit({...t,benefitsMask:64,consumedBenefitsMask:0}),false);
});
