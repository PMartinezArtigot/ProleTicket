
import { useEffect, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";

interface AuthenticatedUser {
  userId: string;
  address: string;
  chainId: number;
  roles: string[];
  expiresAt: string;
}

async function request<T>(
  path: string,
  body: object
): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error ?? "Request failed");
  }

  return data as T;
}

export default function Authentication() {
  const { address, chainId, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();

  const [user, setUser] =
    useState<AuthenticatedUser | null>(null);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const supportedNetwork =
    chainId === 31337 || chainId === 421614;

  const matchingWallet =
    isConnected &&
    user !== null &&
    user.address.toLowerCase() === address?.toLowerCase() &&
    user.chainId === chainId;

  // Restore an existing session after a page refresh.
  useEffect(() => {
    let active = true;

    async function restoreSession() {
      try {
        const response = await fetch("/api/auth/me", {
          credentials: "same-origin"
        });

        if (response.status === 401) {
          if (active) setUser(null);
          return;
        }

        if (!response.ok) {
          throw new Error("Unable to retrieve session");
        }

        const data = await response.json();

        if (active) setUser(data.user);
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error ? err.message : "Session error"
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void restoreSession();

    return () => {
      active = false;
    };
  }, []);

  async function signIn() {
    if (!address || !supportedNetwork) {
      return;
    }

    setBusy(true);
    setError("");

    try {
      const challenge = await request<{ message: string }>(
        "/api/auth/nonce",
        { address, chainId }
      );

      const signature = await signMessageAsync({
        account: address,
        message: challenge.message,
      });

      const result = await request<{
        user: AuthenticatedUser
      }>(
        "/api/auth/verify",
        { signature }
      );

      setUser(result.user);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Authentication failed"
      );
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    setError("");

    try {
      await request("/api/auth/logout", {});
      setUser(null);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Sign-out failed"
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>User authentication</h2>

      {loading ? (
        <p>Checking session...</p>
      ) : user ? (
        <div>
          <p>Status: Authenticated session</p>

          <p>User ID: {user.userId}</p>

          <p>Authenticated wallet: {user.address}</p>

          <p>Roles: {user.roles.join(", ")}</p>

          <p>Session network: {user.chainId}</p>

          {!matchingWallet && (
            <p>
              Your connected wallet or network has changed.
              Sign out and authenticate again before continuing.
            </p>
          )}

          <button disabled={busy} onClick={signOut}>
            Sign out
          </button>
        </div>
      ) : (
        <div>
          <p>Status: Not authenticated</p>

          {!isConnected && (
            <p>Connect your wallet before signing in.</p>
          )}

          {isConnected && !supportedNetwork && (
            <p>Please select a supported test network.</p>
          )}

          <button
            disabled={
              !isConnected ||
              !supportedNetwork ||
              busy
            }
            onClick={signIn}
          >
            {busy ? "Authenticating..." : "Sign in with Ethereum"}
          </button>
        </div>
      )}

      {error && <p role="alert">{error}</p>}
    </section>
  );
}
