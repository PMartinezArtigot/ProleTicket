export const QUOTE_TTL_SECONDS=120;
const DENOMINATOR=10n**18n*10000n;
export interface FeeInput {face:bigint;gas:bigint;price:bigint;ethEurMinor:bigint;bufferBps:bigint;adminMinor:bigint}
export function calculateFee(i:FeeInput){
 if(i.face<1n||i.face>10000000n||i.gas<1n||i.gas>30000000n||i.price<1n||i.price>100000000000000n||i.ethEurMinor<1n||i.ethEurMinor>100000000n||i.bufferBps<0n||i.bufferBps>10000n||i.adminMinor<0n||i.adminMinor>100000n)throw new Error('Invalid fee parameters');
 const numerator=i.gas*i.price*i.ethEurMinor*(10000n+i.bufferBps);
 const gasFee=(numerator+DENOMINATOR-1n)/DENOMINATOR;
 return {gasFee,managementFee:gasFee+i.adminMinor,total:i.face+gasFee+i.adminMinor};
}
export function quoteExpiry(now:Date,hold:Date){return new Date(Math.min(now.getTime()+QUOTE_TTL_SECONDS*1000,hold.getTime()));}
export function feeConfig(env:NodeJS.ProcessEnv=process.env){
 function integer(name:string,fallback:string){const s=env[name]??fallback;if(!/^(0|[1-9][0-9]{0,15})$/.test(s))throw new Error(`Invalid ${name}`);return BigInt(s);}
 return {ethEurMinor:integer('MOCK_ETH_EUR_MINOR','300000'),bufferBps:integer('PRIMARY_GAS_BUFFER_BPS','2000'),adminMinor:integer('PRIMARY_ADMIN_FEE_MINOR','100'),budgetGas:integer('PRIMARY_MINT_GAS_BUDGET','500000')};
}
export function assistanceMask(values:number[]){if(values.some(v=>![1,2,4,8,16,32,64].includes(v))||new Set(values).size!==values.length)throw new Error('Invalid assistance selections');return values.reduce((a,b)=>a|b,0);}
