export function bufferedGas(estimated:bigint):bigint {if(estimated<=0n||estimated>2_500_000n)throw new Error('Mint gas outside local safety budget');return (estimated*120n+99n)/100n;}
export function recoveryAction(receiptPresent:boolean,latest:number,pending:number,nonce:number):'VERIFY'|'REBROADCAST'|'WAIT' {
 if(receiptPresent)return 'VERIFY';
 return latest===nonce&&pending===nonce?'REBROADCAST':'WAIT';
}
export interface MintIdentity {orderHash:string;recipient:string;eventId:bigint;categoryId:bigint;seatKey:string}
const sameText=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
// Called only after decoding the event from the expected contract and verifying the receipt.
export function matchesIssuance(expected:MintIdentity,observed:MintIdentity & {tokenId:bigint},mapped:bigint|null):boolean {
 return mapped!==null&&mapped>0n&&observed.tokenId===mapped&&sameText(expected.orderHash,observed.orderHash)&&sameText(expected.recipient,observed.recipient)&&expected.eventId===observed.eventId&&expected.categoryId===observed.categoryId&&sameText(expected.seatKey,observed.seatKey);
}
