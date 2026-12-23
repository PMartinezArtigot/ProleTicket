export const SUPPORT_OPTIONS = [
  {bit:1,label:"Assistance entering the venue"},
  {bit:2,label:"Mobility assistance"},
  {bit:4,label:"Escort to assigned seating"},
  {bit:8,label:"Wayfinding and orientation"},
  {bit:16,label:"Communication support"},
  {bit:32,label:"Accessible facility guidance"},
  {bit:64,label:"Assistance leaving the venue"},
] as const;

export function parseSupportSelections(value: unknown): number[] {
  if (!Array.isArray(value) || value.length > SUPPORT_OPTIONS.length ||
      value.some(v => !SUPPORT_OPTIONS.some(option => option.bit === v)) ||
      new Set(value).size !== value.length) {
    throw new Error("Invalid private assistance response");
  }
  return value as number[];
}
