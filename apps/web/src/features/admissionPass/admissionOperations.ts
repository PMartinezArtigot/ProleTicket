export const BENEFITS = [
  {bit:1,label:"Priority entrance"},
  {bit:2,label:"VIP lounge"},
  {bit:4,label:"Merchandise"},
  {bit:8,label:"Meet and greet"},
  {bit:16,label:"Parking"},
  {bit:32,label:"Backstage access"},
] as const;

export function benefitBit(value: unknown): number {
  if (value !== 0 && !BENEFITS.some(b => b.bit === value)) {
    throw new Error("Invalid admission operation");
  }
  return value as number;
}
export function operationLabel(bit: number) {
  return bit === 0 ? "Venue entry" : BENEFITS.find(b => b.bit === bit)?.label ?? "Unknown operation";
}
export function eligibleBenefit(bit: number, included: number, consumed: number) {
  return BENEFITS.some(b => b.bit === bit && (included & bit) === bit && (consumed & bit) === 0);
}
