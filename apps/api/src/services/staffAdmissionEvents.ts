import { CHAIN_ID } from "../blockchain/network.js";
import type { Pool } from "pg";
import { getAddress } from "viem";
import type { AuthenticatedUser } from "../auth/session.js";
import { readSession } from "../auth/session.js";
import { StaffError, demand, equal } from "../blockchain/venueStaffPolicy.js";
import { checkActor, localStaffOnly, requireEventStaff } from "./venueStaff.js";

const PAGE_SIZE = 10;

/** SQL assignments discover candidates, never grant permission. Each result is
 * independently verified against current canonical chain and assignment proof. */
export async function listStaffAdmissionEvents(
  pool: Pool,
  actor: AuthenticatedUser,
  token: unknown,
  after?: string,
) {
  localStaffOnly();
  checkActor(actor, "VENUE_STAFF");
  const rows = (
    await pool.query<{ event_uuid: string }>(
      `SELECT a.event_uuid FROM event_venue_staff_assignments a
      JOIN users u ON u.id=a.staff_user_id
      JOIN wallet_links w ON w.user_id=u.id AND w.address=a.staff_wallet
      JOIN events e ON e.id=a.event_uuid AND e.contract_version=2
      WHERE a.staff_user_id=$1 AND a.staff_wallet=$2 AND a.approved
        AND u.status='ACTIVE' AND ($3::uuid IS NULL OR a.event_uuid>$3::uuid)
      ORDER BY a.event_uuid LIMIT $4`,
      [actor.userId, actor.address.toLowerCase(), after ?? null, PAGE_SIZE + 1],
    )
  ).rows;
  const page = rows.slice(0, PAGE_SIZE);
  const events = [];
  let unavailable = 0;
  for (const row of page) {
    try {
      const { scope } = await requireEventStaff(
        pool,
        actor,
        token,
        row.event_uuid,
        false,
      );
      const tickets = scope.registry.parent.tickets.filter(
        (t) => t.manager_deployment_uuid === scope.managerDeploymentUuid,
      );
      const ticket = tickets[0];
      const controllers = ticket
        ? scope.registry.controllers.filter(
            (c) => c.ticket_deployment_uuid === ticket.id,
          )
        : [];
      const controller = controllers[0];
      demand(
        tickets.length === 1 &&
          controllers.length === 1 &&
          ticket &&
          controller &&
          equal(controller.ticket_address, ticket.contract_address),
        "Admission controller unavailable",
        503,
      );
      events.push({
        eventUuid: scope.eventUuid,
        eventId: String(scope.eventId),
        variant: scope.row.variant,
        title: scope.row.title,
        venue: scope.row.venue,
        manager: getAddress(scope.manager),
        managerDeploymentUuid: scope.managerDeploymentUuid,
        controller: getAddress(controller.contract_address),
        ticket: getAddress(ticket.contract_address),
        deploymentKey: controller.deployment_key,
        status: ["DRAFT", "PUBLISHED", "CANCELLED", "COMPLETED"][scope.status],
        admissionOpen: scope.admissionOpen,
        admissionStartsAt: scope.row.config.admissionStartsAt,
        admissionEndsAt: String(scope.admissionEndsAt),
        verifiedBlock: String(scope.blockNumber),
        verifiedBlockHash: scope.blockHash,
      });
    } catch (e) {
      // Expired, revoked or unreconciled assignments are not offered for use.
      // An unavailable deployment is counted without leaking another event's details.
      if (e instanceof StaffError && e.status === 401) throw e;
      unavailable++;
    }
  }
  const fresh = await readSession(pool, token);
  demand(
    fresh &&
      fresh.userId === actor.userId &&
      equal(fresh.address, actor.address) &&
      fresh.chainId === CHAIN_ID &&
      fresh.roles.includes("VENUE_STAFF"),
    "Session changed; sign in again",
    401,
  );
  return {
    events,
    unavailable,
    nextCursor: rows.length > PAGE_SIZE ? page[PAGE_SIZE - 1].event_uuid : null,
  };
}
