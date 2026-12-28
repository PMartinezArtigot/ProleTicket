import { CHAIN_ID } from "../config/network";
import { checkSiweChallenge } from "../config/siwePolicy";
import { assertSelectedWallet } from "../config/walletSafety";
import { useEffect, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";

import SessionCard from "../features/workspace/SessionCard";
import WorkspaceTools from "../features/workspace/WorkspaceTools";
import type { AuthenticatedUser } from "../features/workspace/workspaceTypes";

interface AuthenticationResponse {
  user: AuthenticatedUser;
}

interface ChallengeResponse {
  message: string;
  expiresAt: string;
}

// Send an authentication POST request.
async function request<T>(path: string, body: object): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    credentials: "same-origin",
    cache: "no-store",
    body: JSON.stringify(body),
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(data?.error ?? `HTTP ${response.status}`);
  }

  if (data === null) {
    throw new Error("Invalid API response");
  }

  return data as T;
}

// Retrieve the current authenticated session.
async function getCurrentUser(signal?: AbortSignal): Promise<AuthenticatedUser | null> {
  const response = await fetch("/api/auth/me", {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });

  if (response.status === 401) {
    return null;
  }

  if (!response.ok) {
    throw new Error("Unable to retrieve session");
  }

  const data: AuthenticationResponse = await response.json();

  return data.user;
}

export default function Authentication() {
  const { address, chainId, isConnected, connector } = useAccount();

  const { signMessageAsync } = useSignMessage();

  const [user, setUser] = useState<AuthenticatedUser | null>(null);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Only accept supported development networks.
  const supportedChain = chainId === CHAIN_ID;

  // Verify that the connected wallet matches
  // the authenticated session.
  const matchingWallet =
    isConnected &&
    supportedChain &&
    user !== null &&
    address !== undefined &&
    address.toLowerCase() === user.address.toLowerCase() &&
    chainId === user.chainId;

  // Restore an existing session on page load.
  useEffect(() => {
    const controller = new AbortController();

    void getCurrentUser(controller.signal)
      .then((currentUser) => {
        if (!controller.signal.aborted) {
          setUser(currentUser);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Unable to retrieve session");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, []);

  // Authenticate using Sign-In with Ethereum.
  async function signIn() {
    if (!isConnected || !address || !connector || !supportedChain || busy) {
      return;
    }

    setBusy(true);
    setError("");

    try {
      const provider = await connector.getProvider();
      await assertSelectedWallet(provider, address);
      // Request a single-use SIWE challenge.
      const challenge = await request<ChallengeResponse>("/api/auth/nonce", {
        address,
        chainId,
      });

      checkSiweChallenge(challenge, address, window.location.origin);
      await assertSelectedWallet(provider, address);
      // Request a wallet signature through MetaMask.
      const signature = await signMessageAsync({
        account: address,
        connector,
        message: challenge.message,
      });

      await assertSelectedWallet(provider, address);
      // Verify the signature and establish a session.
      const result = await request<AuthenticationResponse>("/api/auth/verify", {
        signature,
      });

      if (result.user.chainId !== CHAIN_ID || result.user.address.toLowerCase() !== address.toLowerCase())
        throw new Error("Authenticated user does not match the selected network and wallet");
      setUser(result.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setBusy(false);
    }
  }

  // Terminate the current authenticated session.
  async function signOut() {
    if (busy) {
      return;
    }

    setBusy(true);
    setError("");

    try {
      await request<{ success: boolean }>("/api/auth/logout", {});

      setUser(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Logout failed");
    } finally {
      setBusy(false);
    }
  }

  // Retrieve current permissions after
  // administrative changes.
  async function refreshUser(): Promise<void> {
    try {
      const currentUser = await getCurrentUser();

      setUser(currentUser);
    } catch (err) {
      // Hide privileged controls when the
      // current session cannot be verified.
      setUser(null);

      const message = err instanceof Error ? err.message : "Unable to refresh session";

      setError(message);

      throw err;
    }
  }

  return (
    <div className="pt-auth-stack">
      <SessionCard
        user={user}
        loading={loading}
        busy={busy}
        isConnected={isConnected}
        supportedChain={supportedChain}
        matchingWallet={matchingWallet}
        error={error}
        onSignIn={() => void signIn()}
        onSignOut={() => void signOut()}
      />
      {user && matchingWallet && !busy && !loading && (
        <WorkspaceTools
          key={`${user.userId}:${user.address}:${user.chainId}`}
          user={user}
          onRolesChanged={refreshUser}
        />
      )}
    </div>
  );
}

export { Authentication };
