import { useEffect, useState } from "react";

const MANAGEABLE_ROLES = ["ORGANIZER", "VENUE_STAFF", "ADMINISTRATOR"] as const;
type ManageableRole = (typeof MANAGEABLE_ROLES)[number];

interface AdminUser {
  userId: string;
  wallets: string[];
  roles: string[];
  status: string;
  createdAt: string;
}

interface AuditEntry {
  id: string;
  actorUserId: string;
  actorWallet: string;
  actorChainId: number;
  targetUserId: string;
  action: "GRANT_ROLE" | "REVOKE_ROLE";
  role: string;
  createdAt: string;
}

interface Page<T> { hasMore: boolean; data: T[] }
interface Props {
  currentUserId: string;
  onRolesChanged: () => Promise<void>;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data as T;
}

async function getUsers(offset: number, signal?: AbortSignal): Promise<Page<AdminUser>> {
  const result = await api<{ users: AdminUser[]; hasMore: boolean }>(
    `/api/admin/users?limit=20&offset=${offset}`, { signal },
  );
  return { data: result.users, hasMore: result.hasMore };
}

async function getAudit(offset: number, signal?: AbortSignal): Promise<Page<AuditEntry>> {
  const result = await api<{ entries: AuditEntry[]; hasMore: boolean }>(
    `/api/admin/audit?limit=20&offset=${offset}`, { signal },
  );
  return { data: result.entries, hasMore: result.hasMore };
}

export default function AdminPanel({ currentUserId, onRolesChanged }: Props) {
  const [users, setUsers] = useState<Page<AdminUser>>({ data: [], hasMore: false });
  const [audit, setAudit] = useState<Page<AuditEntry>>({ data: [], hasMore: false });
  const [userOffset, setUserOffset] = useState(0);
  const [auditOffset, setAuditOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const [loadedUserOffset, setLoadedUserOffset] = useState(-1);
  const [loadedAuditOffset, setLoadedAuditOffset] = useState(-1);
  const [selectedId, setSelectedId] = useState("");
  const [role, setRole] = useState<ManageableRole>("ORGANIZER");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const loading = loadedRevision !== revision || loadedUserOffset !== userOffset || loadedAuditOffset !== auditOffset;
  const selected = users.data.find((user) => user.userId === selectedId);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      getUsers(userOffset, controller.signal),
      getAudit(auditOffset, controller.signal),
    ]).then(([nextUsers, nextAudit]) => {
      if (controller.signal.aborted) return;
      setUsers(nextUsers);
      setAudit(nextAudit);
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "Unable to load administration data");
      }
    }).finally(() => {
      if (!controller.signal.aborted) {
        setLoadedRevision(revision);
        setLoadedUserOffset(userOffset);
        setLoadedAuditOffset(auditOffset);
      }
    });
    return () => controller.abort();
  }, [revision, userOffset, auditOffset]);

  function refresh() {
    setError("");
    setRevision((n) => n + 1);
  }

  async function changeRole(action: "grant" | "revoke") {
    if (!selected || loading || busy) return;
    if (role === "ADMINISTRATOR" && !window.confirm(
      `${action === "grant" ? "Grant" : "Revoke"} administrator privileges for ${selected.userId}?`,
    )) return;

    setBusy(true);
    setError("");
    setNotice("");
    try {
      const base = `/api/admin/users/${encodeURIComponent(selected.userId)}/roles`;
      const result = await api<{ changed: boolean }>(
        action === "grant" ? base : `${base}/${encodeURIComponent(role)}`,
        action === "grant" ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role }),
        } : { method: "DELETE" },
      );
      setNotice(result.changed ? "Role updated successfully." : "No change was needed.");
      setAuditOffset(0);
      refresh();
      // In particular, if this administrator revoked their own role, the
      // parent refreshes /me and removes this panel.
      await onRolesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Role update failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="admin-heading">
      <h2 id="admin-heading">Administration — roles and permissions</h2>
      <p>Application roles only. Blockchain permissions are managed separately.</p>
      <button onClick={refresh} disabled={loading || busy}>Refresh administration data</button>
      {loading && <p>Loading...</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      <h3>Registered users</h3>
      {users.data.length === 0 && !loading && <p>No users on this page.</p>}
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead><tr><th>User ID</th><th>Wallets</th><th>Roles</th><th>Status</th></tr></thead>
          <tbody>
            {users.data.map((user) => (
              <tr key={user.userId}>
                <td>{user.userId}{user.userId === currentUserId ? " (you)" : ""}</td>
                <td>{user.wallets.join(", ")}</td>
                <td>{user.roles.join(", ")}</td>
                <td>{user.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button disabled={loading || busy || userOffset === 0} onClick={() => {
        setSelectedId(""); setUserOffset((n) => Math.max(0, n - 20));
      }}>Previous users</button>{" "}
      <button disabled={loading || busy || !users.hasMore} onClick={() => {
        setSelectedId(""); setUserOffset((n) => n + 20);
      }}>Next users</button>

      <h3>Change a user's role</h3>
      <label>
        User{" "}
        <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)} disabled={busy || loading}>
          <option value="">Select a user</option>
          {users.data.map((user) => (
            <option key={user.userId} value={user.userId}>
              {user.wallets[0] ?? user.userId}{user.userId === currentUserId ? " (you)" : ""}
            </option>
          ))}
        </select>
      </label>{" "}
      <label>
        Role{" "}
        <select value={role} onChange={(e) => setRole(e.target.value as ManageableRole)} disabled={busy || loading}>
          {MANAGEABLE_ROLES.map((name) => <option key={name}>{name}</option>)}
        </select>
      </label>{" "}
      <button disabled={loading || busy || !selected || selected.status !== "ACTIVE" || selected.roles.includes(role)}
        onClick={() => void changeRole("grant")}>Grant role</button>{" "}
      <button disabled={loading || busy || !selected || !selected.roles.includes(role)}
        onClick={() => void changeRole("revoke")}>Revoke role</button>
      <p>The default CUSTOMER role cannot be removed through this panel.</p>

      <h3>Administrative audit log</h3>
      {audit.data.length === 0 && !loading && <p>No recorded role changes.</p>}
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead><tr><th>ID</th><th>Action</th><th>Role</th><th>Actor wallet</th><th>Chain</th><th>Target user</th><th>Time</th></tr></thead>
          <tbody>
            {audit.data.map((entry) => (
              <tr key={entry.id}>
                <td>{entry.id}</td><td>{entry.action}</td><td>{entry.role}</td>
                <td>{entry.actorWallet}</td><td>{entry.actorChainId}</td><td>{entry.targetUserId}</td>
                <td><time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button disabled={loading || busy || auditOffset === 0} onClick={() => setAuditOffset((n) => Math.max(0, n - 20))}>Newer entries</button>{" "}
      <button disabled={loading || busy || !audit.hasMore} onClick={() => setAuditOffset((n) => n + 20)}>Older entries</button>
    </section>
  );
}
