
import { createConfig, http } from "wagmi";
import { hardhat, arbitrumSepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";

export const config = createConfig({
  chains: [hardhat, arbitrumSepolia],

  connectors: [
    injected()
  ],

  transports: {
    [hardhat.id]: http("http://127.0.0.1:8545"),

    [arbitrumSepolia.id]: http(
      "https://sepolia-rollup.arbitrum.io/rpc"
    ),
  },
});
