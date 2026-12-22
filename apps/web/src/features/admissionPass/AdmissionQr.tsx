import { useMemo } from "react";
import { admissionQrMatrix } from "./admissionQr";
import type { AdmissionPacket } from "./admissionPassPolicy";

export default function AdmissionQr({ packet }: { packet: AdmissionPacket }) {
  const { size, path } = useMemo(() => {
    const matrix = admissionQrMatrix(packet);
    const path = matrix.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : "")).join("");
    return { size: matrix.length, path };
  }, [packet]);
  return (
    <svg className="pta-qr" role="img" aria-label="Short-lived admission QR code; present to the assigned venue scanner"
      viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="white" />
      <path d={path} fill="black" />
    </svg>
  );
}
