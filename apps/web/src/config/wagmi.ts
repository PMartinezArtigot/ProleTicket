import { createConfig, http } from "wagmi";
import { hardhat, arbitrumSepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";
import { frontendNetwork } from "./network";

const chain = frontendNetwork.testnet ? arbitrumSepolia : hardhat;
const rpc = frontendNetwork.testnet
  ? frontendNetwork.rpc
  : import.meta.env?.VITE_LOCAL_RPC_URL || frontendNetwork.rpc;

// Expose exactly the selected chain. Testnet has its own persisted connector
// state and uses a public browser RPC, never a private backend archive key.

export const config = createConfig({
  chains: [chain],
  connectors: [injected()],
  transports: {
    [hardhat.id]: http(frontendNetwork.testnet ? undefined : rpc),
    [arbitrumSepolia.id]: http(frontendNetwork.testnet ? rpc : undefined),
  },
});
