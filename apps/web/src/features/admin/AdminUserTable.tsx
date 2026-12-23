import type { AdminUser } from "./adminTypes";
export default function AdminUserTable({
  users,
  currentUserId,
}: {
  users: AdminUser[];
  currentUserId: string;
}) {
  return (
    <div className="pt-table-scroll" tabIndex={0} role="region" aria-label="Registered users">
      <table>
        <thead>
          <tr>
            <th>User ID</th>
            <th>Wallets</th>
            <th>Roles</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.userId}>
              <td>
                {user.userId}
                {user.userId === currentUserId ? " (you)" : ""}
              </td>
              <td>{user.wallets.join(", ")}</td>
              <td>{user.roles.join(", ")}</td>
              <td>
                <span
                  className={user.status === "ACTIVE" ? "pt-pill pt-pill-positive" : "pt-pill pt-pill-danger"}
                >
                  {user.status}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
