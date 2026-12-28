import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { frontendNetwork } from "../../config/network";
import { matchesBackend } from "../../config/networkProfile";

export default function BackendGate({ children }: { children: ReactNode }) {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"checking" | "ready" | "unavailable">(
    "checking",
  );
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/health", {
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    })
      .then(async (response) => {
        if (
          !response.ok ||
          !matchesBackend(frontendNetwork, await response.json())
        )
          throw new Error("Backend profile mismatch");
        if (!controller.signal.aborted) setStatus("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus("unavailable");
      });
    return () => controller.abort();
  }, [attempt]);
  if (status === "ready") return <>{children}</>;
  return (
    <main className="pt-surface" aria-live="polite">
      {status === "checking" ? (
        <p role="status">Checking {frontendNetwork.label} backend…</p>
      ) : (
        <>
          <h1>Backend unavailable or wrong network</h1>
          <p role="alert">
            This interface requires the {frontendNetwork.label} backend (chain{" "}
            {frontendNetwork.chainId}, API port {frontendNetwork.apiPort}).
            Ticketing actions are disabled until it is verified.
          </p>
          <button
            type="button"
            onClick={() => {
              setStatus("checking");
              setAttempt((v) => v + 1);
            }}
          >
            Retry connection
          </button>
        </>
      )}
    </main>
  );
}
