import { profileFor } from "./networkProfile";

// Vite injects MODE for each build. Node's existing local unit tests have no Vite
// environment. The active profile never comes from wallet state or API data.
export const frontendNetwork = profileFor(import.meta.env?.MODE);
export const CHAIN_ID = frontendNetwork.chainId;
export const NETWORK_LABEL = frontendNetwork.label;
