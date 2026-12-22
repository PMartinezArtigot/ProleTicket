import encodeQR from "@paulmillr/qr";
import { packetJson, type AdmissionPacket } from "./admissionPassPolicy";

export function admissionQrMatrix(packet: AdmissionPacket) {
  return encodeQR(packetJson(packet), "raw", { ecc: "medium", border: 4, scale: 1 });
}
