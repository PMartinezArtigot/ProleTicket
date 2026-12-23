import type { AuditEntry } from "./adminTypes";
export default function AuditTable({ audit }: { audit: AuditEntry[] }) {
  return (
    <div className="pt-table-scroll" tabIndex={0} role="region" aria-label="Administrative audit log">
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Action</th>
            <th>Role</th>
            <th>Reason</th>
            <th>Actor wallet</th>
            <th>Chain</th>
            <th>Target user</th>
            <th>Time</th>
          </tr>
        </thead>
        <tbody>
          {audit.map((entry) => (
            <tr key={entry.id}>
              <td>{entry.id}</td>
              <td>{entry.action}</td>
              <td>{entry.role ?? "—"}</td>
              <td style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{entry.reason ?? "—"}</td>
              <td>{entry.actorWallet}</td>
              <td>{entry.actorChainId}</td>
              <td>{entry.targetUserId}</td>
              <td>
                <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
