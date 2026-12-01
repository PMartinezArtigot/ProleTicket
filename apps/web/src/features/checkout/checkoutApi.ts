export interface Session {userId:string;address:string;chainId:number;roles:string[]}
export interface Order {eventTitle?:string;venue?:string;categoryName?:string;seatLabel?:string|null;id:string;eventId:string;categoryId:string;seatId:string|null;status:string;faceValueMinor:string;expiresAt:string;payment?:Authorization|null;issuance?:Issuance|null}
export interface Quote {id:string;faceValueMinor:string;gasUnits:string;gasPriceWei:string;gasFeeMinor:string;adminFeeMinor:string;managementFeeMinor:string;totalMinor:string;estimationMode:'BUDGET'|'LIVE';expiresAt:string;currency:'EUR'}
export interface Authorization {id:string;status:'PAYMENT_AUTHORIZED'|'ISSUED'|'ISSUANCE_FAILED';quote:Quote;authorizedAt:string;assistanceRequested:boolean;ticketIssued:boolean}
export async function api<T>(path:string,body?:object):Promise<T>{const r=await fetch(path,{credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(60000),...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok)throw new Error(typeof data?.error==='string'?data.error:'Request failed');return data as T;}
export const identity=(u:Session)=>({expectedUserId:u.userId,expectedWallet:u.address});
export const checkoutRoot='/api/primary-checkout';
export const ordersRoot='/api/primary-orders';
export const money=(minor:string)=>new Intl.NumberFormat('en-GB',{style:'currency',currency:'EUR'}).format(Number(minor)/100);

export interface Issuance {status:string;transactionHash:string;tokenId:string|null;blockNumber:string|null;gasUsed:string|null;effectiveGasPriceWei:string|null;actualGasWei:string|null;contractAddress:string;variant:string;mockReversed:boolean;recordedEvidence:true}
