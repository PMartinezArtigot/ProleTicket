import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, getAddress, hashTypedData, zeroHash, zeroAddress } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  admissionAbi,
  assertAlive,
  challengeKey,
  createChallengeSchema,
  deadlineFor,
  digestOf,
  entryCall,
  newChallenge,
  prepareCredentialSchema,
  signedCredentialSchema,
  typedCredential,
  wireCredential,
} from "../src/blockchain/admissionCredentialPolicy.js";
import type { Credential, CredentialBinding } from "../src/blockchain/admissionCredentialPolicy.js";
const addr = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const h = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
const uuid = "10000000-0000-4000-8000-000000000001";
const binding: CredentialBinding = { controller: addr(1), ticket: addr(2), deploymentKey: h(3) };
const credential: Credential = {
  eventId: 1n,
  tokenId: 2n,
  holder: addr(4),
  scanner: addr(5),
  challenge: h(6),
  benefitBit: 0n,
  issuedAt: 100n,
  deadline: 190n,
};
test("uses random nonzero 32-byte challenges", () => {
  const values = Array.from({ length: 64 }, () => newChallenge());
  assert.equal(new Set(values).size, 64);
  for (const value of values) {
    assert.match(value, /^0x[0-9a-f]{64}$/);
    assert.notEqual(value, zeroHash);
  }
});
test("caps the lifetime and respects exact event closing time", () => {
  assert.equal(deadlineFor(100n, 300n), 190n);
  assert.equal(deadlineFor(100n, 130n), 130n);
  assert.throws(() => deadlineFor(100n, 100n));
  assert.throws(() => deadlineFor(101n, 100n));
});
test("accepts only live chain-time and wall-clock credentials", () => {
  assert.doesNotThrow(() => assertAlive(100n, 190n, 100n, 190n, true));
  assert.doesNotThrow(() => assertAlive(100n, 190n, 189n, 190n, true));
  for (const args of [
    [100n, 190n, 190n, 200n, true],
    [100n, 190n, 99n, 200n, true],
    [100n, 190n, 150n, 200n, false],
    [100n, 221n, 150n, 250n, true],
    [100n, 190n, 150n, 189n, true],
    [100n, 100n, 100n, 200n, true],
  ] as const)
    assert.throws(() => assertAlive(args[0], args[1], args[2], args[3], args[4]));
});
test("binds the signed digest to every deployment, holder, scanner and credential field", () => {
  const base = digestOf(binding, credential);
  for (const other of [
    { ...binding, controller: addr(9) },
    { ...binding, ticket: addr(9) },
    { ...binding, deploymentKey: h(9) },
  ])
    assert.notEqual(digestOf(other, credential), base);
  for (const change of [
    { eventId: 2n },
    { tokenId: 3n },
    { holder: addr(9) },
    { scanner: addr(9) },
    { challenge: h(9) },
    { issuedAt: 101n },
    { deadline: 189n },
  ])
    assert.notEqual(digestOf(binding, { ...credential, ...change }), base);
  const typed = typedCredential(binding, credential);
  assert.notEqual(hashTypedData({ ...typed, domain: { ...typed.domain, chainId: 1 } }), base);
  assert.equal(typed.domain.name, "ProleTicket Admission");
});
test("only entry or one supported benefit and valid identities are allowed", () => {
  for (const change of [
    { benefitBit: 3n },
    { tokenId: 0n },
    { eventId: 0n },
    { holder: zeroAddress },
    { scanner: zeroAddress },
    { challenge: zeroHash },
    { issuedAt: 0n },
    { deadline: 100n },
    { deadline: 221n },
  ])
    assert.throws(() => digestOf(binding, { ...credential, ...change }));
  assert.throws(() => digestOf({ ...binding, deploymentKey: zeroHash }, credential));
  assert.throws(() => digestOf({ ...binding, ticket: binding.controller }, credential));
});
test("challenge key is scoped to event and scanner", () => {
  const key = challengeKey(credential);
  assert.notEqual(key, challengeKey({ ...credential, scanner: addr(9) }));
  assert.notEqual(key, challengeKey({ ...credential, eventId: 2n }));
  assert.notEqual(key, challengeKey({ ...credential, challenge: h(9) }));
});
test("wire integers are decimal strings, portable across JSON", () => {
  const wire = wireCredential(binding, credential);
  assert.deepEqual(JSON.parse(JSON.stringify(wire)), wire);
  assert.equal(wire.message.eventId, "1");
  assert.equal(wire.message.benefitBit, "0");
  assert.equal(wire.message.deadline, "190");
});
test("exact zero-value admit calldata contains signed credential and signature", async () => {
  const account = privateKeyToAccount(h(9));
  const value = { ...credential, holder: account.address };
  const signature = await account.signTypedData(typedCredential(binding, value));
  const tx = entryCall(binding, value, signature);
  assert.equal(tx.chainId, 31337);
  assert.equal(tx.account, credential.scanner);
  assert.equal(tx.to, binding.controller);
  assert.equal(tx.value, "0");
  const decoded = decodeFunctionData({ abi: admissionAbi, data: tx.data });
  assert.equal(decoded.functionName, "admit");
  assert.deepEqual(decoded.args, [value, signature]);
  assert.throws(() => entryCall(binding, value, "0x1"));
});
test("strict request schemas refuse injected transaction and credential fields", () => {
  assert.ok(createChallengeSchema.safeParse({ eventUuid: uuid }).success);
  assert.ok(!createChallengeSchema.safeParse({ eventUuid: uuid, scanner: addr(5) }).success);
  const req = { challenge: h(2), orderId: uuid, ownerGeneration: "1" };
  assert.ok(prepareCredentialSchema.safeParse(req).success);
  for (const change of [
    { ownerGeneration: "01" },
    { ownerGeneration: "-1" },
    { ownerGeneration: 1 },
    { ownerGeneration: "9223372036854775808" },
    { challenge: zeroHash },
    { holder: addr(5) },
    { benefitBit: "1" },
  ])
    assert.ok(!prepareCredentialSchema.safeParse({ ...req, ...change }).success);
  assert.ok(signedCredentialSchema.safeParse({ challenge: h(2), signature: "0x12" }).success);
  for (const signature of ["0x", "0x1", "0xzz", "0x" + "01".repeat(4097)])
    assert.ok(!signedCredentialSchema.safeParse({ challenge: h(2), signature }).success);
  assert.ok(!signedCredentialSchema.safeParse({ challenge: h(2), signature: "0x12", to: addr(2) }).success);
});
