import { useEffect,useRef,useState } from 'react';
import type { FormEvent,ReactNode } from 'react';
import { useAccount,useSendTransaction,usePublicClient } from 'wagmi';
import type { Address,Hex } from 'viem';
import VenueStaffPanel from "../features/venueStaff/VenueStaffPanel";
interface Props {userId:string;address:string;chainId:number}
type Kind='CREATE'|'CATEGORY'|'SEATS'|'PUBLISH';
interface EventRow {id:string;title:string;venue:string;description:string;variant:'ERC721'|'ERC1155';contract_address:Address;deployment_uuid:string;event_id:string|null;creation_tx_hash:Hex|null;publication_tx_hash:Hex|null;config:{maxSupply:string;saleStartsAt:string;saleEndsAt:string;resaleEndsAt:string;admissionStartsAt:string;admissionEndsAt:string}}
interface Category {id:string;name:string;description:string;category_id:string|null;max_supply:string;face_value_minor:string;max_resale_price_minor:string;assigned_seating:boolean;benefits_mask:number;creation_tx_hash:Hex|null;configured_seats:string;confirmed_seats:string}
interface Batch {id:string;category_uuid:string;registration_tx_hash:Hex|null;seat_count:string;sealed_at:string|null}
interface Seat {id:string;category_uuid:string;batch_uuid:string;section_code:string;row_label:string;seat_label:string;wheelchair_accessible:boolean;companion_seat:boolean;registration_confirmed:boolean}
interface Attempt {kind:Kind;target_id:string;tx_hash:Hex;status:string;detail:string|null}
interface Identity {userId:string;address:string;chainId:number}
interface Detail extends Identity {event:EventRow;categories:Category[];batches:Batch[];seats:Seat[];benefits:{category_uuid:string;benefit_bit:number;description:string}[];attempts:Attempt[];chainStatus:string}
interface List extends Identity {events:EventRow[];hasMore:boolean}
interface Prepared {eventId:string;targetId:string;kind:Kind;chainId:number;account:Address;to:Address;data:Hex;value:string}
interface Result {status:string;detail?:string;onchainId?:string}
const bits=[[1,'Priority entrance'],[2,'VIP lounge'],[4,'Merchandise'],[8,'Meet and greet'],[16,'Parking'],[32,'Backstage access']] as const;
const root='/api/events-v2';const hashPattern=/^0x[0-9a-fA-F]{64}$/;const same=(a:string|undefined,b:string)=>a?.toLowerCase()===b.toLowerCase();
const msg=(e:unknown)=>e instanceof Error?e.message:'Unexpected error';
async function api<T>(url:string,init?:RequestInit):Promise<T>{const r=await fetch(url,{...init,credentials:'same-origin',cache:'no-store'});const d=await r.json().catch(()=>null);if(!r.ok||!d)throw new Error(d?.error??`HTTP ${r.status}`);return d as T;}
const post=<T,>(url:string,b:object)=>api<T>(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
const field=(f:FormData,n:string)=>String(f.get(n)??'');
function minor(s:string){const m=/^(0|[1-9][0-9]{0,5})(?:\.([0-9]{1,2}))?$/.exec(s.trim());if(!m)throw new Error('Use EUR with up to two decimal places');return (BigInt(m[1])*100n+BigInt((m[2]??'').padEnd(2,'0'))).toString();}
function eur(s:string){const n=BigInt(s);return `€${n/100n}.${String(n%100n).padStart(2,'0')}`;}
function epoch(s:string){const t=new Date(s).getTime();if(!Number.isFinite(t)||t<=0)throw new Error('Invalid date');return Math.floor(t/1000).toString();}
function local(ms:number){const d=new Date(ms);return new Date(ms-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}
function seatsFromText(s:string){return s.split(/\r?\n/).filter(x=>x.trim()).map(line=>{const [row,seat,flags='',...rest]=line.split(',').map(x=>x.trim());if(!row||!seat||rest.length||!['','W','C','WC','CW'].includes(flags.toUpperCase()))throw new Error('Each line must be ROW,SEAT[,W/C/WC]');return {row,seat,wheelchairAccessible:flags.toUpperCase().includes('W'),companionSeat:flags.toUpperCase().includes('C')};});}
const guardKey=(p:Props,e:EventRow,kind:Kind,target:string)=>`pt:v2:${p.userId}:${p.address.toLowerCase()}:${e.deployment_uuid}:${e.id}:${kind}:${target}`;
function stored(key:string){try{return localStorage.getItem(key)??'';}catch{return 'STORAGE_UNAVAILABLE';}}
function setStored(key:string,val:string){if(val)localStorage.setItem(key,val);else localStorage.removeItem(key);}
function verifyIdentity(d:Identity,p:Props){if(d.userId!==p.userId||!same(d.address,p.address)||d.chainId!==p.chainId)throw new Error('Session changed; sign in again');}
function Panel({children}:{children:ReactNode}){return <div style={{border:'1px solid #888',padding:'1rem',margin:'0.75rem 0',overflowWrap:'anywhere'}}>{children}</div>;}
export default function OrganizerPanelV2(props:Props){
 const {userId,address,chainId}=props;const account=useAccount();const {sendTransactionAsync}=useSendTransaction();const publicClient=usePublicClient({chainId:31337});const identity={expectedUserId:userId,expectedWallet:address};
 const [offset,setOffset]=useState(0),[revision,setRevision]=useState(0),[selected,setSelected]=useState('');
 const [list,setList]=useState<{data:List|null;error:string;offset:number;revision:number}|null>(null);
 const [detail,setDetail]=useState<{data:Detail|null;error:string;id:string;revision:number}|null>(null);
 const [notice,setNotice]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const [defaults]=useState(()=>[1,24,48,48,52].map(h=>local(Date.now()+h*3600000)));
 const working=useRef(false),mounted=useRef(false),live=useRef(false);
 const matching=chainId===31337&&account.isConnected&&account.chainId===31337&&same(account.address,address);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 useEffect(()=>{live.current=matching;return()=>{live.current=false;};},[matching]);
 useEffect(()=>{if(!matching)return;const c=new AbortController();void api<List>(`${root}/mine?offset=${offset}`,{signal:c.signal}).then(d=>{verifyIdentity(d,{userId,address,chainId});if(!c.signal.aborted)setList({data:d,error:'',offset,revision});}).catch(e=>{if(!c.signal.aborted)setList({data:null,error:msg(e),offset,revision});});return()=>c.abort();},[matching,userId,address,chainId,offset,revision]);
 useEffect(()=>{if(!matching||!selected)return;const c=new AbortController();void api<Detail>(`${root}/${selected}`,{signal:c.signal}).then(d=>{verifyIdentity(d,{userId,address,chainId});if(d.event.id!==selected)throw new Error('Event identity mismatch');if(!c.signal.aborted)setDetail({data:d,error:'',id:selected,revision});}).catch(e=>{if(!c.signal.aborted)setDetail({data:null,error:msg(e),id:selected,revision});});return()=>c.abort();},[matching,userId,address,chainId,selected,revision]);
 const l=list?.offset===offset&&list.revision===revision?list:null;
 const d=detail?.id===selected&&detail.revision===revision?detail:null;
 const refresh=()=>setRevision(x=>x+1);
 async function run(fn:()=>Promise<void>){if(working.current)return;working.current=true;setBusy(true);setError('');setNotice('');try{if(!live.current)throw new Error('Connect and authenticate with the same Hardhat wallet');await fn();}catch(e){if(mounted.current)setError(msg(e));}finally{working.current=false;if(mounted.current){setBusy(false);refresh();}}}
 async function newEvent(ev:FormEvent<HTMLFormElement>){ev.preventDefault();const form=ev.currentTarget,f=new FormData(form);await run(async()=>{const r=await post<{event:EventRow}>(root,{...identity,variant:field(f,'variant'),title:field(f,'title'),venue:field(f,'venue'),description:field(f,'description'),config:{maxSupply:field(f,'supply'),saleStartsAt:epoch(field(f,'saleStartsAt')),saleEndsAt:epoch(field(f,'saleEndsAt')),resaleEndsAt:epoch(field(f,'resaleEndsAt')),admissionStartsAt:epoch(field(f,'admissionStartsAt')),admissionEndsAt:epoch(field(f,'admissionEndsAt'))}});if(mounted.current){setOffset(0);setSelected(r.event.id);setNotice('Event intent saved. Sign CREATE to register it on-chain.');form.reset();}});}
 async function newCategory(ev:FormEvent<HTMLFormElement>,e:EventRow){ev.preventDefault();const form=ev.currentTarget,f=new FormData(form);await run(async()=>{const included=bits.filter(([b])=>f.get(`benefit-${b}`)==='on');if(!window.confirm('Save this immutable category policy? It cannot be edited in this prototype.'))return;await post(`${root}/${e.id}/categories`,{...identity,name:field(f,'name'),description:field(f,'description'),policy:{maxSupply:field(f,'supply'),faceValueMinor:minor(field(f,'price')),maxResalePriceMinor:minor(field(f,'cap')),assignedSeating:f.get('assigned')==='on',benefitsMask:included.reduce((m,[b])=>m|b,0)},benefits:included.map(([b])=>({bit:b,description:field(f,`description-${b}`)}))});if(mounted.current){setNotice('Category intent saved. Sign CATEGORY to register it.');form.reset();}});}
 async function newBatch(ev:FormEvent<HTMLFormElement>,e:EventRow,c:Category){ev.preventDefault();const form=ev.currentTarget,f=new FormData(form);await run(async()=>{const seats=seatsFromText(field(f,'seats'));if(seats.length<1||seats.length>100)throw new Error('Enter 1–100 seats per batch');if(!window.confirm(`Seal ${seats.length} seats? The batch cannot be edited after saving.`))return;await post(`${root}/${e.id}/categories/${c.id}/batches`,{...identity,sectionCode:field(f,'code'),sectionName:field(f,'section'),seats});if(mounted.current){setNotice('Seating batch saved and sealed. Sign SEATS to register it.');form.reset();}});}
 async function verify(e:EventRow,kind:Kind,targetId:string,hash:string){if(!hashPattern.test(hash))throw new Error('Enter a valid transaction hash');const r=await post<Result>(`${root}/${e.id}/confirm`,{...identity,kind,targetId,txHash:hash});const key=guardKey(props,e,kind,targetId),old=stored(key);if(r.status==='CONFIRMED'||(r.status==='REVERTED'&&same(old,hash))){try{setStored(key,'');}catch{/* Verified evidence is still in SQL. */}}if(mounted.current)setNotice(`${kind}: ${r.status}${r.detail?` — ${r.detail}`:''}${r.onchainId?` — on-chain ID ${r.onchainId}`:''}`);}
 async function send(e:EventRow,kind:Kind,targetId:string){
  await run(async()=>{
   const key=guardKey(props,e,kind,targetId);
   if(stored(key))throw new Error('Previous or unavailable local submission record; investigate before retrying');
   const tx=await post<Prepared>(`${root}/${e.id}/prepare`,{...identity,kind,targetId});
   if(tx.eventId!==e.id||tx.targetId!==targetId||tx.kind!==kind||tx.chainId!==31337||!same(tx.account,address)||!same(tx.to,e.contract_address)||tx.value!=='0'||!/^0x[0-9a-fA-F]+$/.test(tx.data))throw new Error('Prepared transaction identity mismatch');
   if(!mounted.current||!live.current)throw new Error('Wallet changed');
   if(!publicClient||publicClient.chain?.id!==31337)throw new Error('Local blockchain client unavailable');
   if(!window.confirm(`Sign ${kind} for ${e.title}? Check MetaMask activity before any retry.`))return;
   const estimatedGas=await publicClient.estimateGas({account:tx.account,to:tx.to,data:tx.data,value:0n});
   // Round up the 20% execution allowance; do not exceed the local transaction cap.
   const gasLimit=(estimatedGas*120n+99n)/100n;
   if(gasLimit>16_777_216n)throw new Error('Estimated gas with safety margin exceeds the transaction gas cap. Reduce the seat batch size if applicable.');
   if(!mounted.current||!live.current)throw new Error('Wallet changed');
   if(stored(key))throw new Error('Previous or unavailable local submission record; investigate before retrying');
   console.info('[Organizer transaction]',{kind,estimatedGas:estimatedGas.toString(),gasLimit:gasLimit.toString()});
   setStored(key,'UNKNOWN');
   const hash=await sendTransactionAsync({account:tx.account,chainId:31337,to:tx.to,data:tx.data,value:0n,gas:gasLimit});
   if(mounted.current)setNotice(`Submitted ${kind}: ${hash}. Preserve this hash for recovery.`);
   try{setStored(key,hash);}catch{throw new Error(`Transaction submitted; unable to save locally. Recover hash ${hash}`);}
   if(!mounted.current||!live.current)return;
   await verify(e,kind,targetId,hash);
  });
 }
 function controls(e:EventRow,kind:Kind,target:string,confirmed:Hex|null,allowed:boolean,attempts:Attempt[]){const key=guardKey(props,e,kind,target),guard=stored(key);const relevant=attempts.filter(a=>a.kind===kind&&a.target_id===target);const pending=relevant.find(a=>a.status==='PENDING');const suggested=hashPattern.test(guard)?guard:pending?.tx_hash??'';return <Panel><strong>{kind}</strong>{confirmed?<p>Recorded confirmation: {confirmed}</p>:<><p><button type="button" disabled={busy||!allowed||!!guard||!!pending} onClick={()=>void send(e,kind,target)}>Send {kind} transaction</button></p>{guard&&<p role="status">Local submission guard: {guard}</p>}{pending&&<p>Unresolved candidate: {pending.tx_hash}</p>}<form key={`${target}:${kind}:${suggested}`} onSubmit={ev=>{ev.preventDefault();const hash=field(new FormData(ev.currentTarget),'hash').trim();void run(()=>verify(e,kind,target,hash));}}><label>Verify / recover transaction hash <input name="hash" defaultValue={suggested} placeholder="0x…" pattern="0x[0-9a-fA-F]{64}" required disabled={busy}/></label> <button disabled={busy}>Verify</button></form>{guard&&guard!=='STORAGE_UNAVAILABLE'&&!pending&&<button type="button" disabled={busy} onClick={()=>{if(window.confirm('Only clear this local guard if you have checked MetaMask and the blockchain and established that no successful or pending submission exists. Clearing does not remove SQL attempts. Continue?')){try{setStored(key,'');refresh();}catch(e){setError(msg(e));}}}}>Clear local guard after investigation</button>}</>}{relevant.length>0&&<details><summary>Transaction attempts ({relevant.length})</summary><ul>{relevant.map(a=><li key={a.tx_hash}>{a.status}: {a.tx_hash} {a.detail??''}</li>)}</ul></details>}</Panel>;}
 if(!matching)return <section><h2>Organizer dashboard v2</h2><p>Connect the authenticated Hardhat wallet (31337) and sign in again if required.</p></section>;
 const data=d?.data;
 return <section aria-labelledby="organizer-v2-heading"><h2 id="organizer-v2-heading">Organizer dashboard v2</h2><p>Local prototype · category pricing, seating and VIP packages. Draft configuration is append-only; review before saving.</p>
 {notice&&<p role="status">{notice}</p>}{error&&<p role="alert">{error}</p>}
 <details><summary>Create an event</summary><form onSubmit={ev=>void newEvent(ev)}><fieldset disabled={busy}><legend>Event configuration</legend><p><label>Token standard <select name="variant"><option value="ERC721">ERC-721</option><option value="ERC1155">ERC-1155</option></select></label></p><p><label>Title <input name="title" maxLength={120} required/></label></p><p><label>Venue <input name="venue" maxLength={160} required/></label></p><p><label>Description <textarea name="description" maxLength={2000}/></label></p><p><label>Maximum capacity <input name="supply" type="number" min="1" max="100000" step="1" defaultValue="10" required/></label></p><p>Times use browser local timezone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).</p>{([['saleStartsAt','Primary sale opens'],['saleEndsAt','Primary sale closes'],['resaleEndsAt','Resale closes'],['admissionStartsAt','Admission opens'],['admissionEndsAt','Admission closes']] as const).map(([name,label],i)=><p key={name}><label>{label} <input name={name} type="datetime-local" defaultValue={defaults[i]} required/></label></p>)}<button>Save event intent</button></fieldset></form></details>
 <h3>My v2 events</h3><button type="button" disabled={busy} onClick={refresh}>Refresh</button> {!l&&<p>Loading events…</p>}{l?.error&&<p role="alert">{l.error}</p>}{l?.data?.events.length===0&&<p>No v2 events yet.</p>}{l?.data?.events.map(e=><p key={e.id}><button type="button" disabled={busy} aria-pressed={selected===e.id} onClick={()=>setSelected(e.id)}>{e.title} · {e.variant} · {e.event_id??'Unconfirmed'}</button></p>)}<button type="button" disabled={busy||offset===0} onClick={()=>setOffset(x=>Math.max(0,x-20))}>Previous</button> <button type="button" disabled={busy||!l?.data?.hasMore} onClick={()=>setOffset(x=>x+20)}>Next</button>
 {selected&&!d&&<p>Loading selected event…</p>}{d?.error&&<p role="alert">{d.error}</p>}
 {data&&<Panel><h3>{data.event.title} · {data.event.variant}</h3><p>{data.event.venue} · Capacity {data.event.config.maxSupply}</p><p>On-chain ID: {data.event.event_id??'Not confirmed'} · Verified chain state: <strong>{data.chainStatus}</strong></p><p>Deployment: {data.event.deployment_uuid}</p><p>Contract: {data.event.contract_address}</p>
 {controls(data.event,'CREATE',data.event.id,data.event.creation_tx_hash,data.chainStatus==='PENDING_CREATE',data.attempts)}
 {data.event.event_id&&<>  <VenueStaffPanel
    userId={userId}
    address={address}
    chainId={chainId}
    eventUuid={data.event.id}
    managerDeploymentUuid={data.event.deployment_uuid}
    manager={data.event.contract_address}
    eventId={data.event.event_id}
  /><h4>Ticket categories</h4><p>Configured capacity: {data.categories.reduce((n,c)=>n+Number(c.max_supply),0)} / {data.event.config.maxSupply}</p>
 {data.chainStatus==='DRAFT'&&!data.event.publication_tx_hash&&<details><summary>Add ticket category</summary><form onSubmit={ev=>void newCategory(ev,data.event)}><fieldset disabled={busy}><legend>Category policy</legend><p><label>Name <input name="name" maxLength={100} required/></label></p><p><label>Description <textarea name="description" maxLength={1000}/></label></p><p><label>Capacity <input type="number" name="supply" min="1" max="100000" step="1" required/></label></p><p><label>Face value (€) <input name="price" inputMode="decimal" required/></label></p><p><label>Resale ceiling (€) <input name="cap" inputMode="decimal" required/></label></p><p><label><input type="checkbox" name="assigned"/> Assigned seating</label></p><fieldset><legend>VIP benefits</legend>{bits.map(([b,name])=><p key={b}><label><input type="checkbox" name={`benefit-${b}`}/> {name}</label> <label>Optional description <input name={`description-${b}`} maxLength={500}/></label></p>)}</fieldset><button>Save category intent</button></fieldset></form></details>}
 {data.categories.map(c=><Panel key={c.id}><h4>{c.name}</h4><p>{c.description}</p><p>On-chain category ID: {c.category_id??'Not confirmed'} · {c.max_supply} tickets · {eur(c.face_value_minor)} · resale ceiling {eur(c.max_resale_price_minor)}</p><p>{c.assigned_seating?'Assigned seats':'General admission'}</p><p>Benefits: {bits.filter(([b])=>(c.benefits_mask&b)===b).map(([b,n])=>`${n}${data.benefits.find(x=>x.category_uuid===c.id&&x.benefit_bit===b)?.description?` (${data.benefits.find(x=>x.category_uuid===c.id&&x.benefit_bit===b)?.description})`:''}`).join(', ')||'None'}</p>{controls(data.event,'CATEGORY',c.id,c.creation_tx_hash,data.chainStatus==='DRAFT',data.attempts)}
 {c.assigned_seating&&<><p>Seats configured: {c.configured_seats}/{c.max_supply} · SQL-confirmed: {c.confirmed_seats}/{c.max_supply}</p>{c.category_id&&data.chainStatus==='DRAFT'&&!data.event.publication_tx_hash&&Number(c.configured_seats)<Number(c.max_supply)&&<details><summary>Add seat registration batch</summary><form onSubmit={ev=>void newBatch(ev,data.event,c)}><fieldset disabled={busy}><legend>Physical seats</legend><p><label>Section code <input name="code" maxLength={40} placeholder="NORTH" required/></label></p><p><label>Section display name <input name="section" maxLength={100} placeholder="North stand" required/></label></p><p>One seat per line: ROW,SEAT[,W/C/WC]. W = wheelchair-accessible space; C = companion seat. No personal information.</p><p><label>Seats <textarea name="seats" rows={5} placeholder={'A,1\nA,2,W\nA,3,C'} required/></label></p><button>Save and seal batch</button></fieldset></form></details>}{data.batches.filter(b=>b.category_uuid===c.id).map(b=><Panel key={b.id}><p>Batch: {b.seat_count} seats · {b.registration_tx_hash?'SQL confirmed':'Awaiting confirmation'}</p><details><summary>View physical seats</summary><ul>{data.seats.filter(s=>s.batch_uuid===b.id).map(s=><li key={s.id}>{s.section_code} · {s.row_label}/{s.seat_label}{s.wheelchair_accessible?' · wheelchair-accessible':''}{s.companion_seat?' · companion seat':''}</li>)}</ul></details>{controls(data.event,'SEATS',b.id,b.registration_tx_hash,data.chainStatus==='DRAFT'&&!!b.sealed_at,data.attempts)}</Panel>)}</>}
 </Panel>)}
 <h4>Publication</h4><p>All categories and assigned seats must be confirmed. The backend verifies the full inventory against the chain before publication.</p>{controls(data.event,'PUBLISH',data.event.id,data.event.publication_tx_hash,data.chainStatus==='DRAFT'&&data.categories.length>0&&data.categories.every(c=>!!c.category_id&&(!c.assigned_seating||c.confirmed_seats===c.max_supply)),data.attempts)}</>}
 </Panel>}
 </section>;
}
