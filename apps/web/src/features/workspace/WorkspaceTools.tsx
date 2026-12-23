import { Link } from "react-router-dom";
import Disclosure from "../../components/ui/Disclosure";
import UserProfile from "../../components/UserProfile";
import OrganizerPanel from "../../components/OrganizerPanel";
import OrganizerPanelV2 from "../../components/OrganizerPanelV2";
import AdminPanel from "../../components/AdminPanel";
import type { AuthenticatedUser } from "./workspaceTypes";

export default function WorkspaceTools({
  user,
  onRolesChanged,
}: {
  user: AuthenticatedUser;
  onRolesChanged: () => Promise<void>;
}) {
  const organizer = user.roles.includes("ORGANIZER");
  const admin = user.roles.includes("ADMINISTRATOR");
  const staff = user.roles.includes("VENUE_STAFF");
  const customer = user.roles.includes("CUSTOMER");
  const identity = { userId: user.userId, address: user.address, chainId: user.chainId };
  return (
    <section className="pt-workspace-tools" aria-labelledby="tools-heading">
      <h2 id="tools-heading">Your tools</h2>
      {(customer || staff) && (
        <div className="pt-tool-grid">
          {customer && (
            <Link className="pt-tool-link" to="/my-tickets">
              <strong>My tickets</strong>
              <span>Ownership, resale and entry passes</span>
              <span className="pt-tool-arrow" aria-hidden="true">
                →
              </span>
            </Link>
          )}
          {customer && (
            <Link className="pt-tool-link" to="/checkout">
              <strong>My orders</strong>
              <span>Primary purchases and order recovery</span>
              <span className="pt-tool-arrow" aria-hidden="true">
                →
              </span>
            </Link>
          )}
          {staff && (
            <Link className="pt-tool-link" to="/staff/admission">
              <strong>Venue admission</strong>
              <span>Verify entry, accessibility support and VIP benefits</span>
              <span className="pt-tool-arrow" aria-hidden="true">
                →
              </span>
            </Link>
          )}
        </div>
      )}
      {organizer && (
        <Disclosure
          title="Event management"
          description="Create events, configure ticket categories, manage staff and review performance."
          defaultOpen
        >
          <OrganizerPanelV2 {...identity} />
        </Disclosure>
      )}
      {admin && (
        <Disclosure
          title="Administration"
          description="Manage user roles, account status and audit history."
          defaultOpen={!organizer}
        >
          <AdminPanel currentUserId={user.userId} onRolesChanged={onRolesChanged} />
        </Disclosure>
      )}
      <Disclosure
        title="Profile settings"
        description="Manage your off-chain account information."
        defaultOpen={!organizer && !admin && !staff}
      >
        <UserProfile userId={user.userId} />
      </Disclosure>
      {organizer && (
        <Disclosure
          title="Legacy event management"
          description="Version 1 events and transaction recovery. Use Event management for new v2 events."
        >
          <OrganizerPanel {...identity} />
        </Disclosure>
      )}
    </section>
  );
}
