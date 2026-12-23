import { useEffect, useState } from "react";
import RoleSyncPanel from "./RoleSyncPanel";
import type { AdminUser, AuditEntry } from "../features/admin/adminTypes";
import AdminUserTable from "../features/admin/AdminUserTable";
import AuditTable from "../features/admin/AuditTable";
import Disclosure from "./ui/Disclosure";
import "../features/admin/admin.css";

const PAGE_SIZE = 20;
const MANAGEABLE_ROLES = ["ORGANIZER", "VENUE_STAFF", "ADMINISTRATOR"] as const;
type ManageableRole = (typeof MANAGEABLE_ROLES)[number];
type UserStatus = "ACTIVE" | "SUSPENDED";
type StatusAction = "suspend" | "reactivate";

interface Page<T> {
  data: T[];
  hasMore: boolean;
}

interface Props {
  currentUserId: string;
  onRolesChanged: () => Promise<void>;
}

interface LoadKey {
  revision: number;
  userOffset: number;
  auditOffset: number;
}

type LoadResult = LoadKey &
  ({ ok: true; users: Page<AdminUser>; audit: Page<AuditEntry> } | { ok: false; error: string });

interface StatusResponse {
  changed: boolean;
  userId: string;
  status: UserStatus;
  revokedSessions?: number;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
  });

  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      data !== null && typeof data === "object" && "error" in data && typeof data.error === "string"
        ? data.error
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  if (data === null || typeof data !== "object") {
    throw new Error("Invalid API response");
  }
  return data as T;
}

async function getUsers(offset: number, signal: AbortSignal): Promise<Page<AdminUser>> {
  const result = await api<{ users: AdminUser[]; hasMore: boolean }>(
    `/api/admin/users?limit=${PAGE_SIZE}&offset=${offset}`,
    { signal },
  );
  if (!Array.isArray(result.users) || typeof result.hasMore !== "boolean") {
    throw new Error("Invalid users response");
  }
  return { data: result.users, hasMore: result.hasMore };
}

async function getAudit(offset: number, signal: AbortSignal): Promise<Page<AuditEntry>> {
  const result = await api<{ entries: AuditEntry[]; hasMore: boolean }>(
    `/api/admin/audit?limit=${PAGE_SIZE}&offset=${offset}`,
    { signal },
  );
  if (!Array.isArray(result.entries) || typeof result.hasMore !== "boolean") {
    throw new Error("Invalid audit response");
  }
  return { data: result.entries, hasMore: result.hasMore };
}

export default function AdminPanel({ currentUserId, onRolesChanged }: Props) {
  const [userOffset, setUserOffset] = useState(0);
  const [auditOffset, setAuditOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<LoadResult | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [role, setRole] = useState<ManageableRole>("ORGANIZER");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Only use data that belongs to the current successful load.
  const current =
    loaded !== null &&
    loaded.revision === revision &&
    loaded.userOffset === userOffset &&
    loaded.auditOffset === auditOffset
      ? loaded
      : null;
  const loading = current === null;
  const ready = current?.ok === true;
  const users = current?.ok ? current.users.data : [];
  const audit = current?.ok ? current.audit.data : [];
  const selected = users.find((user) => user.userId === selectedId);
  const disabled = busy || !ready;
  const trimmedReason = reason.trim();
  const validReason = trimmedReason.length >= 1 && trimmedReason.length <= 500;

  useEffect(() => {
    const controller = new AbortController();
    const key = { revision, userOffset, auditOffset };

    void Promise.all([getUsers(userOffset, controller.signal), getAudit(auditOffset, controller.signal)])
      .then(([nextUsers, nextAudit]) => {
        if (!controller.signal.aborted) {
          setLoaded({ ...key, ok: true, users: nextUsers, audit: nextAudit });
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setLoaded({ ...key, ok: false, error: errorMessage(err, "Unable to load administration data") });
        }
      });

    return () => controller.abort();
  }, [revision, userOffset, auditOffset]);

  function refresh() {
    setError("");
    setRevision((n) => n + 1);
  }

  function selectUser(id: string) {
    setSelectedId(id);
    // Never carry a reason from one target account to another.
    setReason("");
    setError("");
    setNotice("");
  }

  // Refresh after every mutation attempt, including an uncertain response.
  // Recheck the parent session: self-revocation or self-suspension can
  // invalidate the current administrator's privileges or session.
  async function finishMutation() {
    setAuditOffset(0);
    setRevision((n) => n + 1);
    try {
      await onRolesChanged();
    } catch (err) {
      setError((previous) => previous || errorMessage(err, "Unable to refresh session"));
    } finally {
      setBusy(false);
    }
  }

  async function changeRole(action: "grant" | "revoke") {
    if (!selected || disabled) return;
    if (action === "grant" && (selected.status !== "ACTIVE" || selected.roles.includes(role))) return;
    if (action === "revoke" && !selected.roles.includes(role)) return;
    if (
      role === "ADMINISTRATOR" &&
      !window.confirm(
        `${action === "grant" ? "Grant" : "Revoke"} administrator privileges for ${selected.userId}?`,
      )
    )
      return;

    setBusy(true);
    setError("");
    setNotice("");
    try {
      const base = `/api/admin/users/${encodeURIComponent(selected.userId)}/roles`;
      const result = await api<{ changed: boolean }>(
        action === "grant" ? base : `${base}/${encodeURIComponent(role)}`,
        action === "grant"
          ? {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role }),
            }
          : { method: "DELETE" },
      );
      if (typeof result.changed !== "boolean") throw new Error("Invalid role update response");
      setNotice(result.changed ? "Role updated successfully." : "No change was needed.");
    } catch (err) {
      setError(errorMessage(err, "Role update failed"));
    } finally {
      await finishMutation();
    }
  }

  async function changeStatus(action: StatusAction) {
    if (!selected || disabled || !validReason) return;
    if (action === "suspend" && selected.status !== "ACTIVE") return;
    if (action === "reactivate" && selected.status !== "SUSPENDED") return;

    const target = selected.wallets[0] ?? selected.userId;
    const selfWarning =
      selected.userId === currentUserId && action === "suspend"
        ? "\nThis will terminate your own session if the operation succeeds."
        : "";
    const description =
      action === "suspend"
        ? "All existing application sessions will be revoked. Assigned roles and ticket ownership will be retained."
        : "The user will need to authenticate again. Assigned roles will be retained.";

    if (
      !window.confirm(
        `${action === "suspend" ? "Suspend" : "Reactivate"} ${target}?\n${description}${selfWarning}\n\nReason: ${trimmedReason}`,
      )
    )
      return;

    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api<StatusResponse>(
        `/api/admin/users/${encodeURIComponent(selected.userId)}/${action}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: trimmedReason }),
        },
      );
      const expectedStatus = action === "suspend" ? "SUSPENDED" : "ACTIVE";
      if (
        typeof result.changed !== "boolean" ||
        result.status !== expectedStatus ||
        result.userId !== selected.userId
      ) {
        throw new Error("Invalid account status response");
      }
      if (result.changed) {
        const revoked =
          typeof result.revokedSessions === "number" ? ` Sessions removed: ${result.revokedSessions}.` : "";
        setNotice(`Account ${action === "suspend" ? "suspended" : "reactivated"} successfully.${revoked}`);
      } else {
        setNotice("No account status change was needed.");
      }
      setReason("");
    } catch (err) {
      setError(errorMessage(err, "Account status update failed"));
    } finally {
      await finishMutation();
    }
  }

  return (
    <section className="pt-admin" aria-labelledby="admin-heading">
      <h2 id="admin-heading">Administration — roles and account status</h2>
      <p>
        Application permissions take effect immediately. Organizer blockchain permissions are synchronized
        asynchronously with both EventManager deployments.
      </p>
      <button type="button" onClick={refresh} disabled={loading || busy}>
        Refresh administration data
      </button>
      {loading && <p role="status">Loading administration data...</p>}
      {current?.ok === false && <p role="alert">{current.error}. Refresh before making changes.</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      <section className="pt-surface pt-admin-section">
        <h3>Registered users</h3>
        {ready && users.length === 0 && <p>No users on this page.</p>}
        <AdminUserTable users={users} currentUserId={currentUserId} />
        <button
          type="button"
          disabled={loading || busy || userOffset === 0}
          onClick={() => {
            selectUser("");
            setUserOffset((n) => Math.max(0, n - PAGE_SIZE));
          }}
        >
          Previous users
        </button>{" "}
        <button
          type="button"
          disabled={disabled || !current?.ok || !current.users.hasMore}
          onClick={() => {
            selectUser("");
            setUserOffset((n) => n + PAGE_SIZE);
          }}
        >
          Next users
        </button>
      </section>
      <section className="pt-surface pt-admin-section">
        <h3>Manage a user</h3>
        <label className="pt-form-field">
          User{" "}
          <select value={selectedId} onChange={(e) => selectUser(e.target.value)} disabled={disabled}>
            <option value="">Select a user</option>
            {users.map((user) => (
              <option key={user.userId} value={user.userId}>
                {user.wallets[0] ?? user.userId}
                {user.userId === currentUserId ? " (you)" : ""}
              </option>
            ))}
          </select>
        </label>
        {selected && (
          <>
            <p>
              Current account status: <strong>{selected.status}</strong>
            </p>
            <Disclosure key={selected.userId} title="Blockchain role synchronization">
              <RoleSyncPanel userId={selected.userId} />
            </Disclosure>
          </>
        )}

        <div className="pt-admin-controls">
          <h4>Change a user's role</h4>
          <label>
            Role{" "}
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as ManageableRole)}
              disabled={disabled}
            >
              {MANAGEABLE_ROLES.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>{" "}
          <button
            type="button"
            disabled={disabled || !selected || selected.status !== "ACTIVE" || selected.roles.includes(role)}
            onClick={() => void changeRole("grant")}
          >
            Grant role
          </button>{" "}
          <button
            type="button"
            disabled={disabled || !selected || !selected.roles.includes(role)}
            onClick={() => void changeRole("revoke")}
          >
            Revoke role
          </button>
          <p>The default CUSTOMER role cannot be removed through this panel.</p>
        </div>
        <div className="pt-admin-controls">
          <h4>Account status management</h4>
          <p>
            Suspension revokes application sessions, not blockchain ticket ownership. Reactivation requires
            fresh SIWE authentication.
          </p>
          <label htmlFor="account-status-reason">Reason for account status change (required)</label>
          <div>
            <textarea
              id="account-status-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              required
              rows={4}
              disabled={disabled || !selected}
              aria-describedby="reason-help"
              placeholder="Enter a reason for this administrative action"
            />
          </div>
          <p id="reason-help">
            {reason.length}/500 characters. Do not include secrets or unnecessary personal information.
          </p>
          <button
            type="button"
            disabled={disabled || !selected || selected.status !== "ACTIVE" || !validReason}
            className="pt-button-danger"
            onClick={() => void changeStatus("suspend")}
          >
            Suspend user
          </button>{" "}
          <button
            type="button"
            disabled={disabled || !selected || selected.status !== "SUSPENDED" || !validReason}
            onClick={() => void changeStatus("reactivate")}
          >
            Reactivate user
          </button>
        </div>
      </section>
      <Disclosure
        title="Administrative audit log"
        description="Review recorded role and account-status changes."
      >
        {ready && audit.length === 0 && <p>No recorded administrative changes.</p>}
        <AuditTable audit={audit} />
        <button
          type="button"
          disabled={loading || busy || auditOffset === 0}
          onClick={() => setAuditOffset((n) => Math.max(0, n - PAGE_SIZE))}
        >
          Newer entries
        </button>{" "}
        <button
          type="button"
          disabled={disabled || !current?.ok || !current.audit.hasMore}
          onClick={() => setAuditOffset((n) => n + PAGE_SIZE)}
        >
          Older entries
        </button>
      </Disclosure>
    </section>
  );
}
