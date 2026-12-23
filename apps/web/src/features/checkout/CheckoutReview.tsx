import AssistanceSelector from "../accessibility/AssistanceSelector";
import OrderSummary from "./OrderSummary";
import { money, type Quote } from "./checkoutApi";
interface Props {
  quote: Quote;
  quoteRemaining: number;
  busy: boolean;
  needs: number[];
  setNeeds: (v: number[]) => void;
  scenario: "APPROVE" | "DECLINE";
  setScenario: (v: "APPROVE" | "DECLINE") => void;
  accepted: boolean;
  setAccepted: (v: boolean) => void;
  authorize: () => void;
}
export default function CheckoutReview({
  quote,
  quoteRemaining,
  busy,
  needs,
  setNeeds,
  scenario,
  setScenario,
  accepted,
  setAccepted,
  authorize,
}: Props) {
  return (
    <section className="pt-check-review" aria-label="Review simulated payment">
      <OrderSummary quote={quote} />
      <p className="pt-muted">Quote expires in {quoteRemaining} seconds (server time authoritative).</p>
      <AssistanceSelector disabled={busy} value={needs} onChange={setNeeds} />
      <fieldset disabled={busy} className="pt-check-field">
        <legend>Mock card outcome</legend>
        <label className="pt-check-choice">
          <input
            type="radio"
            name="scenario"
            checked={scenario === "APPROVE"}
            onChange={() => setScenario("APPROVE")}
          />
          Approved test payment
        </label>
        <label className="pt-check-choice">
          <input
            type="radio"
            name="scenario"
            checked={scenario === "DECLINE"}
            onChange={() => setScenario("DECLINE")}
          />
          Declined test payment
        </label>
        <label className="pt-check-choice">
          <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />I accept
          this simulated total of {money(quote.totalMinor)}.
        </label>
      </fieldset>
      <button disabled={busy || !accepted || quoteRemaining === 0} onClick={authorize}>
        Authorize mock payment
      </button>
    </section>
  );
}
