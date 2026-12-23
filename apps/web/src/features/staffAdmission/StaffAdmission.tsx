import { useCallback } from "react";
import { useAccount } from "wagmi";
import StaffAdmissionScreen from "./StaffAdmissionScreen";
import "../qrCamera/qrCamera.css";
import "./staffAdmission.css";
export default function StaffAdmission() {
  const { address, chainId, connector } = useAccount();
  const getProvider = useCallback(async () => {
    if (!connector) throw new Error("Connect wallet");
    return connector.getProvider();
  }, [connector]);
  return (
    <StaffAdmissionScreen
      key={`${address ?? ""}:${chainId ?? ""}:${connector?.uid ?? ""}`}
      address={address ?? ""}
      chainId={chainId}
      getProvider={getProvider}
    />
  );
}
