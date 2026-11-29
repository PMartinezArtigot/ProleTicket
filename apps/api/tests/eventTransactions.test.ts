import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, parseAbi } from "viem";
import { configSchema, createData } from "../src/blockchain/eventTransactions.js";
const config = {
  maxSupply:"500", faceValueMinor:"5000", maxResalePriceMinor:"4500",
  saleStartsAt:"1900000000", saleEndsAt:"1900003600", resaleEndsAt:"1900007200",
  admissionStartsAt:"1900007200", admissionEndsAt:"1900010800",
};
test("valid integer policy and inclusive resale/admission boundary",()=>{
  assert.deepEqual(configSchema.parse(config),config);
});
for(const [name,patch] of Object.entries({
  zeroSupply:{maxSupply:"0"}, excessiveSupply:{maxSupply:"1000001"},
  zeroPrice:{faceValueMinor:"0"}, excessiveResale:{maxResalePriceMinor:"5001"},
  fractionalPrice:{faceValueMinor:"50.50"}, negativePrice:{maxResalePriceMinor:"-1"},
  reversedSale:{saleEndsAt:"1899999999"}, lateResale:{resaleEndsAt:"1900007201"},
  emptyAdmission:{admissionEndsAt:config.admissionStartsAt},
  beyondTimeLimit:{admissionEndsAt:"4102444801"},
  unexpectedField:{organizer:"not allowed"},
})) test(`reject ${name}`,()=>assert.equal(configSchema.safeParse({...config,...patch}).success,false));
test("encode exact EventManager.createEvent struct",()=>{
  const abi=parseAbi(["function createEvent((uint256 maxSupply,uint256 faceValueMinor,uint256 maxResalePriceMinor,uint256 saleStartsAt,uint256 saleEndsAt,uint256 resaleEndsAt,uint256 admissionStartsAt,uint256 admissionEndsAt) config) returns (uint256 eventId)"]);
  const decoded=decodeFunctionData({abi,data:createData(config)});
  assert.equal(decoded.functionName,"createEvent");
  assert.deepEqual(decoded.args[0],Object.fromEntries(Object.entries(config).map(([k,v])=>[k,BigInt(v)])));
});
