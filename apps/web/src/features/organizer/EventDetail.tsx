import { Fragment } from "react";
import type { Hex } from "viem";
import OrganizerReport from "../organizerReport/OrganizerReport";
import VenueStaffPanel from "../venueStaff/VenueStaffPanel";
import Disclosure from "../../components/ui/Disclosure";
import TransactionControl from "./TransactionControl";
import { CategoryForm } from "./EventForms";
import CategoryPanel from "./CategoryPanel";

import type { Props, Detail, EventRow, Kind, Attempt } from "./organizerModel";
import type { OrganizerController } from "./useOrganizerWorkspace";
export default function EventDetail({
  data,
  identity,
  controller,
}: {
  data: Detail;
  identity: Props;
  controller: OrganizerController;
}) {
  const { userId, address, chainId } = identity;
  function controls(
    e: EventRow,
    kind: Kind,
    target: string,
    confirmed: Hex | null,
    allowed: boolean,
    attempts: Attempt[],
  ) {
    return (
      <TransactionControl
        key={kind + target}
        identity={identity}
        controller={controller}
        e={e}
        kind={kind}
        target={target}
        confirmed={confirmed}
        allowed={allowed}
        attempts={attempts}
      />
    );
  }
  return (
    <div className="pto-event-detail">
      <div className="pto-event-hero">
        <div>
          <span className="pt-pill">{data.event.variant}</span>
          <h3>{data.event.title}</h3>
          <p>{data.event.venue}</p>
        </div>
        <div>
          <span
            className={
              data.event.publication_tx_hash ? "pt-pill pt-pill-positive" : "pt-pill pt-pill-warning"
            }
          >
            {data.chainStatus}
          </span>
          <p>Capacity: {data.event.config.maxSupply}</p>
        </div>
      </div>
      <details className="pt-inline-details">
        <summary>Event schedule and blockchain identifiers</summary>
        <dl className="pt-facts">
          <dt>On-chain ID</dt>
          <dd>{data.event.event_id ?? "Not confirmed"}</dd>
          <dt>Deployment</dt>
          <dd>{data.event.deployment_uuid}</dd>
          <dt>Contract</dt>
          <dd>{data.event.contract_address}</dd>
          {(
            [
              ["saleStartsAt", "Primary sale opens"],
              ["saleEndsAt", "Primary sale closes"],
              ["resaleEndsAt", "Resale closes"],
              ["admissionStartsAt", "Admission opens"],
              ["admissionEndsAt", "Admission closes"],
            ] as const
          ).map(([field, label]) => (
            <Fragment key={field}>
              <dt>{label}</dt>
              <dd>{new Date(Number(data.event.config[field]) * 1000).toLocaleString()}</dd>
            </Fragment>
          ))}
        </dl>
      </details>
      {controls(
        data.event,
        "CREATE",
        data.event.id,
        data.event.creation_tx_hash,
        data.chainStatus === "PENDING_CREATE",
        data.attempts,
      )}
      {data.event.event_id && (
        <>
          <Disclosure
            title="Event performance and reconciliation"
            description="Review sales, admission and settlement records"
          >
            <OrganizerReport
              userId={userId}
              address={address}
              chainId={chainId}
              eventUuid={data.event.id}
              managerDeploymentUuid={data.event.deployment_uuid}
              manager={data.event.contract_address}
              eventId={data.event.event_id}
            />
          </Disclosure>
          <Disclosure title="Venue staff management" description="Authorize staff for this event">
            <VenueStaffPanel
              userId={userId}
              address={address}
              chainId={chainId}
              eventUuid={data.event.id}
              managerDeploymentUuid={data.event.deployment_uuid}
              manager={data.event.contract_address}
              eventId={data.event.event_id}
            />
          </Disclosure>
          <h4>Ticket categories</h4>
          <p>
            Configured capacity: {data.categories.reduce((n, c) => n + Number(c.max_supply), 0)} /{" "}
            {data.event.config.maxSupply}
          </p>
          {data.chainStatus === "DRAFT" && !data.event.publication_tx_hash && (
            <CategoryForm controller={controller} event={data.event} />
          )}
          {data.categories.map((c) => (
            <CategoryPanel key={c.id} data={data} category={c} identity={identity} controller={controller} />
          ))}
          <h4>Publication</h4>
          <p>
            All categories and assigned seats must be confirmed. The backend verifies the full inventory
            against the chain before publication.
          </p>
          {controls(
            data.event,
            "PUBLISH",
            data.event.id,
            data.event.publication_tx_hash,
            data.chainStatus === "DRAFT" &&
              data.categories.length > 0 &&
              data.categories.every(
                (c) => !!c.category_id && (!c.assigned_seating || c.confirmed_seats === c.max_supply),
              ),
            data.attempts,
          )}
        </>
      )}
    </div>
  );
}
