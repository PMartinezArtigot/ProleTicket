type Role = "CUSTOMER" | "ORGANIZER" | "VENUE_STAFF" | "ADMINISTRATOR";
type UserStatus = "ACTIVE" | "SUSPENDED";
export interface AdminUser {
  userId: string;
  wallets: string[];
  roles: Role[];
  status: UserStatus;
  createdAt: string;
}

export interface AuditEntry {
  id: string;
  actorUserId: string;
  actorWallet: string;
  actorChainId: number;
  targetUserId: string;
  action: "GRANT_ROLE" | "REVOKE_ROLE" | "SUSPEND_USER" | "REACTIVATE_USER";
  role: Role | null;
  reason: string | null;
  createdAt: string;
}
