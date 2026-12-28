import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkerPacing, pauseWorker } from "../src/blockchain/workerPacing.js";

test("local workers retain existing poll interval on successes and failures", () => {
  for (const interval of [2000, 3000]) {
    const pacing = new WorkerPacing(false, interval, 15000, () => .5);
    assert.deepEqual([pacing.nextDelay(false), pacing.nextDelay(true), pacing.nextDelay(true)], [interval, interval, interval]);
  }
});
test("testnet worker cooldown doubles, caps at five minutes, and resets after recovery", () => {
  const pacing = new WorkerPacing(true, 2000, 15000, () => 0);
  assert.equal(pacing.nextDelay(false), 15000);
  assert.deepEqual(Array.from({length: 7}, () => pacing.nextDelay(true)), [30000, 60000, 120000, 240000, 300000, 300000, 300000]);
  assert.equal(pacing.nextDelay(false), 15000);
  assert.equal(pacing.nextDelay(true), 30000);
});
test("testnet workers use separate jittered normal intervals", () => {
  for (const ms of [15000, 30000]) {
    const pacing = new WorkerPacing(true, 2000, ms, () => .5);
    assert.equal(pacing.nextDelay(false), ms * 1.05);
    assert.equal(pacing.nextDelay(true), 31500);
    assert.equal(pacing.nextDelay(true), 63000);
  }
});
test("shutdown interrupts a pending cooldown without another cycle", async () => {
  const controller = new AbortController();
  const waiting = pauseWorker(300000, controller.signal);
  controller.abort();
  await waiting;
  await pauseWorker(300000, controller.signal);
});
