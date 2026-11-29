import { useEffect, useState } from 'react';
const root='/api/public/events';
export const cataloguePaths={list:(q:string,variant:string,offset:number)=>`${root}?${new URLSearchParams({q,offset:String(offset),...(variant?{variant}:{})})}`,detail:(id:string)=>`${root}/${encodeURIComponent(id)}`,seats:(id:string,category:string,after:string,section:string)=>`${root}/${encodeURIComponent(id)}/categories/${encodeURIComponent(category)}/seats?${new URLSearchParams({...(after?{after}:{}),...(section?{section}:{})})}`};
export function useCatalogue<T>(path:string) {
  const [revision,retry]=useState(0);
  const [result,setResult]=useState<{path:string;revision:number;data:T|null;error:string}|null>(null);
  useEffect(()=>{const abort=new AbortController();let alive=true;const timer=window.setTimeout(()=>abort.abort(),60_000);
    void (async()=>{try{const r=await fetch(path,{signal:abort.signal,cache:'no-store',credentials:'omit'});const body=await r.json();if(!r.ok)throw new Error(typeof body?.error==='string'?body.error:'Catalogue unavailable');if(alive)setResult({path,revision,data:body as T,error:''});}catch(e){if(alive)setResult({path,revision,data:null,error:abort.signal.aborted?'Request timed out. Try again.':e instanceof Error?e.message:'Catalogue unavailable'});}finally{window.clearTimeout(timer);}})();
    return()=>{alive=false;window.clearTimeout(timer);abort.abort();};
  },[path,revision]);
  const current=result?.path===path&&result.revision===revision?result:null;
  return {data:current?.data??null,error:current?.error??'',loading:!current,refresh:()=>retry(x=>x+1)};
}
export const eur=(minor:string)=>new Intl.NumberFormat('en-GB',{style:'currency',currency:'EUR'}).format(Number(minor)/100);
export const date=(seconds:string)=>new Date(Number(seconds)*1000).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
