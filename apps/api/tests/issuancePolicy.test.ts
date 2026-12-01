import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferedGas,recoveryAction,matchesIssuance } from '../src/blockchain/issuancePolicy.js';
test('adds twenty percent execution gas allowance',()=>assert.equal(bufferedGas(200_000n),240_000n));
test('rounds gas allowance upward',()=>assert.equal(bufferedGas(101n),122n));
test('rejects zero, negative and excessive estimates',()=>{for(const n of [0n,-1n,2_500_001n])assert.throws(()=>bufferedGas(n));});
test('maximum allowed estimate yields bounded gas limit',()=>assert.equal(bufferedGas(2_500_000n),3_000_000n));
test('receipt verification takes priority over nonce',()=>assert.equal(recoveryAction(true,8,8,7),'VERIFY'));
test('unchanged nonce allows only the identical signed transaction',()=>assert.equal(recoveryAction(false,7,7,7),'REBROADCAST'));
test('pending nonce prevents rebroadcast',()=>assert.equal(recoveryAction(false,7,8,7),'WAIT'));
test('consumed nonce without receipt remains unresolved',()=>assert.equal(recoveryAction(false,8,8,7),'WAIT'));
test('nonce below stored value is not a new transaction opportunity',()=>assert.equal(recoveryAction(false,6,6,7),'WAIT'));

const expected={orderHash:'0xab',recipient:'0x12',eventId:1n,categoryId:2n,seatKey:'0xcd'};
const issued={...expected,tokenId:3n};
test('matches correct issuance log and fulfilled-order mapping',()=>assert.equal(matchesIssuance(expected,issued,3n),true));
test('rejects wrong order or recipient',()=>{assert.equal(matchesIssuance(expected,{...issued,orderHash:'0xff'},3n),false);assert.equal(matchesIssuance(expected,{...issued,recipient:'0x99'},3n),false);});
test('rejects mismatched event, category or seat',()=>{for(const changed of [{eventId:4n},{categoryId:3n},{seatKey:'0x00'}])assert.equal(matchesIssuance(expected,{...issued,...changed},3n),false);});
test('requires a nonzero matching order-token mapping',()=>{for(const n of [null,0n,4n])assert.equal(matchesIssuance(expected,issued,n),false);});
