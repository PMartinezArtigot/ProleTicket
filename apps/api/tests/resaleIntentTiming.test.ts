import assert from "node:assert/strict";
import { test } from "node:test";
import { resaleDeadlineFor, resaleDeadlineValid, resaleIntentLifetime } from "../src/blockchain/resaleIntentTiming.js";
test("only testnet listing registration receives a ten-minute lifetime", () => {
  assert.equal(resaleIntentLifetime(true,"listing"),600n);
  assert.equal(resaleIntentLifetime(false,"listing"),120n);
  assert.equal(resaleIntentLifetime(true,"standard"),120n);
  assert.equal(resaleIntentLifetime(false,"standard"),120n);
});
test("listing authorization never exceeds listing or event expiry", () => {
  assert.equal(resaleDeadlineFor(1000n, 2000n, true, "listing"),1600n);
  assert.equal(resaleDeadlineFor(1000n, 1050n, true, "listing"),1050n);
  assert.equal(resaleDeadlineFor(1000n, 2000n, false, "listing"),1120n);
});
test("both chain and DB clocks must precede expiry and all upper bounds apply", () => {
  const valid = (deadline: bigint, chain: bigint, db: bigint, limit: bigint, testnet=true, purpose: "listing"|"standard"="listing") => resaleDeadlineValid(deadline,chain,db,limit,testnet,purpose);
  assert(valid(1600n,1000n,1000n,2000n));
  assert(!valid(1601n,1000n,1000n,2000n));
  assert(!valid(1000n,999n,1000n,2000n));
  assert(!valid(1100n,1100n,1000n,2000n));
  assert(!valid(1600n,1000n,1000n,1599n));
  assert(!valid(1121n,1000n,1000n,2000n,false));
  assert(!valid(1121n,1000n,1000n,2000n,true,"standard"));
});
