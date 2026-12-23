import { SUPPORT_OPTIONS } from "../accessibility/assistanceOptions";

export default function VerifiedSupport({ selections }: {selections: number[] | null}) {
  if (selections === null) return null;
  return <section className="ptsa-support" aria-label="Private accessibility requests">
    <h4>Private accessibility requests</h4>
    {selections.length === 0
      ? <p>No assistance requested for this holder.</p>
      : <ul>{SUPPORT_OPTIONS.filter(o => selections.includes(o.bit)).map(o => <li key={o.bit}>{o.label}</li>)}</ul>}
    <p>Only for helping this customer. Do not copy, photograph, or share these requests.</p>
  </section>;
}
