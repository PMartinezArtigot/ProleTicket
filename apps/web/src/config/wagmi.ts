
import { createConfig, http } from "wagmi";
import { hardhat, arbitrumSepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";

export const config = createConfig({
  chains: [hardhat, arbitrumSepolia],

  connectors: [
    injected()
  ],
///"http://127.0.0.1:8545"
  transports: {
    [hardhat.id]: http(import.meta.env.VITE_LOCAL_RPC_URL || undefined),

    [arbitrumSepolia.id]: http(
      "https://sepolia-rollup.arbitrum.io/rpc"
    ),
  },
});
