import { useAccount, useConnect, useDisconnect, useSwitchChain } from "wagmi";
import { CHAIN_ID, NETWORK_LABEL, frontendNetwork } from "../config/network";

import { useState } from "react";
import { walletProvider } from "../config/walletSafety";

export default function WalletConnection() {
  const { address, isConnected, chainId, connector } = useAccount();
  const [reportedChain, setReportedChain] = useState("Not checked");
  const { connectors, connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const {
    switchChain,
    error: switchError,
    isPending: switching,
  } = useSwitchChain();
  const supportedNetwork = chainId === CHAIN_ID;
  return (
    <section
      className="pt-workspace-card pt-wallet-card"
      aria-labelledby="wallet-heading"
    >
      <header className="pt-section-header">
        <div>
          <h2 id="wallet-heading">Wallet connection</h2>
          <p>
            {isConnected
              ? supportedNetwork
                ? NETWORK_LABEL
                : "Wrong network"
              : "Connect an injected wallet such as MetaMask."}
          </p>
        </div>
        <span
          className={
            isConnected && supportedNetwork
              ? "pt-pill pt-pill-positive"
              : "pt-pill"
          }
        >
          {isConnected ? "Connected" : "Disconnected"}
        </span>
      </header>
      {isConnected ? (
        <>
          <code className="pt-wallet-address">{address}</code>
<p>Expected chain: {CHAIN_ID}</p>
<p>Wagmi chain: {chainId ?? "Unknown"}</p>
<p>Wallet chain: {reportedChain}</p>

<button
  type="button"
  onClick={async () => {
    try {
      const provider = walletProvider(
        await connector?.getProvider()
      );
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0x66eee" }],
      });
      const result = await provider.request({
        method: "eth_chainId",
      });

      setReportedChain(
        typeof result === "string"
          ? `${result} (${BigInt(result)})`
          : String(result)
      );
    } catch {
      setReportedChain("Unable to read wallet network");
    }
  }}
>
  Check wallet network
</button>
          {!supportedNetwork && (
            <p role="alert">
              This interface requires {NETWORK_LABEL} (chain {CHAIN_ID}). Switch
              in your wallet before signing in.
            </p>
          )}
          <div className="pt-actions">
            {!supportedNetwork && (
              <button
                type="button"
                disabled={switching}
                onClick={() => switchChain({ chainId: CHAIN_ID })}
              >
                Switch to {NETWORK_LABEL}
              </button>
            )}
            <button
              type="button"
              className="pt-button-secondary"
              onClick={() => disconnect()}
            >
              Disconnect wallet
            </button>
          </div>
          <p className="pt-muted">
            {frontendNetwork.testnet
              ? "Use a dedicated Arbitrum Sepolia test wallet. Ticket payments are simulated; wallet transactions consume test ETH."
              : "Local Hardhat development. Ticket payments are simulated."}
          </p>
        </>
      ) : (
        <>
          <div className="pt-actions">
            {connectors.map((connector) => (
              <button
                type="button"
                key={connector.uid}
                disabled={isPending}
                onClick={() => connect({ connector, chainId: CHAIN_ID })}
              >
                Connect {connector.name}
              </button>
            ))}
          </div>
          {isPending && <p role="status">Connecting wallet…</p>}
        </>
      )}
      {error && <p role="alert">{error.message}</p>}
      {switchError && <p role="alert">{switchError.message}</p>}
    </section>
  );
}
