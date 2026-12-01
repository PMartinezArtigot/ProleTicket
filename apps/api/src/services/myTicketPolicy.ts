export const SUPPORT_BITS = [1,2,4,8,16,32,64] as const;
export function supportMask(values:readonly number[]):number {
  if(values.some(v=>!SUPPORT_BITS.some(bit=>bit===v))||new Set(values).size!==values.length) throw new Error('Invalid assistance selections');
  return values.reduce((mask,v)=>mask|v,0);
}
export function supportSelections(mask:number):number[] {
  if(!Number.isInteger(mask)||mask<0||mask>127)throw new Error('Invalid assistance mask');
  return SUPPORT_BITS.filter(bit=>(mask&bit)!==0);
}
export function originalHolder(current:string,expected:string,resales:number):boolean {
  return /^0x[0-9a-f]{40}$/i.test(current)&&/^0x[0-9a-f]{40}$/i.test(expected)&&current.toLowerCase()===expected.toLowerCase()&&resales===0;
}
export function assistanceEditable(status:string,admissionEndsAt:bigint,chainTime:bigint,wallTime:bigint):boolean {
  return status==='PUBLISHED'&&chainTime<admissionEndsAt&&wallTime<admissionEndsAt;
}
export function nextAssistanceRevision(current:number,expected:number,mask:number):number {
  if(!Number.isSafeInteger(current)||current<0||current>=2147483647||current!==expected)throw new Error('Assistance revision conflict');
  supportSelections(mask);return current===0&&mask===0?0:current+1;
}
