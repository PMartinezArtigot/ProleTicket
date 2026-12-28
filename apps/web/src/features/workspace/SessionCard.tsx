import { NETWORK_LABEL } from "../../config/network";
import type { AuthenticatedUser } from "./workspaceTypes";
import { roleNames } from "./workspaceTypes";

interface Props {
  user: AuthenticatedUser | null;
  loading: boolean;
  busy: boolean;
  isConnected: boolean;
  supportedChain: boolean;
  matchingWallet: boolean;
  error: string;
  onSignIn: () => void;
  onSignOut: () => void;
}

export default function SessionCard(p: Props) {
  return (
    <section className="pt-workspace-card pt-session-card" aria-labelledby="session-heading">
      <header className="pt-section-header">
        <div>
          <h2 id="session-heading">Account session</h2>
          <p>Sign-In with Ethereum authenticates your wallet without a password.</p>
        </div>
        <span className={p.user && p.matchingWallet && !p.loading ? "pt-pill pt-pill-positive" : "pt-pill"}>
          {p.loading
            ? "Checking session"
            : p.user
              ? p.matchingWallet
                ? "Authenticated"
                : "Wallet mismatch"
              : "Not signed in"}
        </span>
      </header>
      {!p.loading &&
        (p.user ? (
          <>
            <div className="pt-role-list" aria-label="Assigned roles">
              {p.user.roles.map((role) => (
                <span className="pt-pill pt-pill-accent" key={role}>
                  {roleNames[role] ?? role}
                </span>
              ))}
            </div>
            {!p.matchingWallet && (
              <p role="alert">
                Your connected wallet or network does not match the session. Sign out and authenticate again.
              </p>
            )}
            <details className="pt-inline-details">
              <summary>Session details</summary>
              <dl className="pt-facts">
                <dt>User ID</dt>
                <dd>{p.user.userId}</dd>
                <dt>Authenticated wallet</dt>
                <dd>{p.user.address}</dd>
                <dt>Session network</dt>
                <dd>{p.user.chainId}</dd>
                <dt>Expires</dt>
                <dd>{new Date(p.user.expiresAt).toLocaleString()}</dd>
              </dl>
            </details>
            <div className="pt-actions">
              <button type="button" className="pt-button-secondary" onClick={p.onSignOut} disabled={p.busy}>
                {p.busy ? "Signing out…" : "Sign out"}
              </button>
            </div>
          </>
        ) : (
          <>
            {!p.isConnected && <p>Connect your wallet before authenticating.</p>}
            {p.isConnected && !p.supportedChain && (
              <p role="alert">Switch to {NETWORK_LABEL} before authenticating.</p>
            )}
            <div className="pt-actions">
              <button
                type="button"
                onClick={p.onSignIn}
                disabled={!p.isConnected || !p.supportedChain || p.busy}
              >
                {p.busy ? "Authenticating…" : "Sign in with Ethereum"}
              </button>
            </div>
          </>
        ))}
      {p.error && <p role="alert">{p.error}</p>}
    </section>
  );
}
