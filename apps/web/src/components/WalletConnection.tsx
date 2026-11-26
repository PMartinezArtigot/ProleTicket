
import {
  useAccount,
  useConnect,
  useDisconnect,
  useSwitchChain,
} from "wagmi";

import {
  hardhat,
  arbitrumSepolia
} from "wagmi/chains";

export default function WalletConnection() {

  const { address, isConnected, chainId } = useAccount();

  const {
    connectors,
    connect,
    isPending,
    error,
  } = useConnect();

  const { disconnect } = useDisconnect();

  const {
    switchChain,
    error: switchError
  } = useSwitchChain();

  const supportedNetwork =
    chainId === hardhat.id ||
    chainId === arbitrumSepolia.id;

  const networkName =
    chainId === hardhat.id
      ? "Hardhat Local"
      : chainId === arbitrumSepolia.id
        ? "Arbitrum Sepolia"
        : "Unsupported network";

  return (
    <section>
      <h2>Wallet connection</h2>

      {isConnected ? (
        <div>
          <p>Status: Connected</p>

          <p>Wallet address: {address}</p>

          <p>Network: {networkName}</p>

          <p>Chain ID: {chainId}</p>

          {!supportedNetwork && (
            <p>Please select a supported test network.</p>
          )}

          <button
            onClick={() =>
              switchChain({ chainId: hardhat.id })
            }
          >
            Switch to Hardhat
          </button>

          <button
            onClick={() =>
              switchChain({
                chainId: arbitrumSepolia.id
              })
            }
          >
            Switch to Arbitrum Sepolia
          </button>

          <button onClick={() => disconnect()}>
            Disconnect wallet
          </button>
        </div>
      ) : (
        <div>
          <p>Status: Disconnected</p>

          {connectors.map((connector) => (
            <button
              key={connector.uid}
              disabled={isPending}
              onClick={() => connect({ connector })}
            >
              Connect {connector.name}
            </button>
          ))}

          {isPending && <p>Connecting wallet...</p>}
        </div>
      )}

      {error && <p>{error.message}</p>}

      {switchError && <p>{switchError.message}</p>}
    </section>
  );
}
