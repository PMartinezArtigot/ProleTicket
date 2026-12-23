export interface AuthenticatedUser {
  userId: string;
  address: string;
  chainId: number;
  roles: string[];
  expiresAt: string;
}

export const roleNames: Record<string, string> = {
  CUSTOMER: "Customer",
  ORGANIZER: "Organizer",
  VENUE_STAFF: "Venue staff",
  ADMINISTRATOR: "Administrator",
};
