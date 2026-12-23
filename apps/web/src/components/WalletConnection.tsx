import { useAccount, useConnect, useDisconnect, useSwitchChain } from "wagmi";
import { hardhat, arbitrumSepolia } from "wagmi/chains";

export default function WalletConnection() {
  const { address, isConnected, chainId } = useAccount();
  const { connectors, connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain, error: switchError } = useSwitchChain();
  const supportedNetwork = chainId === hardhat.id || chainId === arbitrumSepolia.id;
  const networkName =
    chainId === hardhat.id
      ? "Hardhat Local"
      : chainId === arbitrumSepolia.id
        ? "Arbitrum Sepolia"
        : "Unsupported network";

  return (
    <section className="pt-workspace-card pt-wallet-card" aria-labelledby="wallet-heading">
      <header className="pt-section-header">
        <div>
          <h2 id="wallet-heading">Wallet connection</h2>
          <p>{isConnected ? networkName : "Connect an injected wallet such as MetaMask."}</p>
        </div>
        <span className={isConnected && supportedNetwork ? "pt-pill pt-pill-positive" : "pt-pill"}>
          {isConnected ? "Connected" : "Disconnected"}
        </span>
      </header>
      {isConnected ? (
        <>
          <code className="pt-wallet-address">{address}</code>
          {!supportedNetwork && <p role="alert">Please select a supported test network.</p>}
          <details className="pt-inline-details">
            <summary>Network controls · Chain {chainId}</summary>
            <div className="pt-actions">
              <button
                type="button"
                className="pt-button-secondary"
                onClick={() => switchChain({ chainId: hardhat.id })}
              >
                Switch to Hardhat
              </button>
              <button
                type="button"
                className="pt-button-secondary"
                onClick={() => switchChain({ chainId: arbitrumSepolia.id })}
              >
                Switch to Arbitrum Sepolia
              </button>
              <button type="button" className="pt-button-secondary" onClick={() => disconnect()}>
                Disconnect wallet
              </button>
            </div>
            <p className="pt-muted">
              The current ticketing workflows run on Hardhat. Testnet deployment is not part of this release.
            </p>
          </details>
          {!supportedNetwork && (
            <div className="pt-actions">
              <button type="button" onClick={() => switchChain({ chainId: hardhat.id })}>
                Switch to Hardhat
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="pt-actions">
            {connectors.map((connector) => (
              <button
                type="button"
                key={connector.uid}
                disabled={isPending}
                onClick={() => connect({ connector })}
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
