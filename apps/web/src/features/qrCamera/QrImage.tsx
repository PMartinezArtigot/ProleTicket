import { useMemo } from "react";
import encodeQR from "@paulmillr/qr";
export default function QrImage({
  text,
  label,
}: {
  text: string;
  label: string;
}) {
  const { size, path } = useMemo(() => {
    const matrix = encodeQR(text, "raw", {
      ecc: "medium",
      border: 4,
      scale: 1,
    });
    return {
      size: matrix.length,
      path: matrix
        .flatMap((row, y) =>
          row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")),
        )
        .join(""),
    };
  }, [text]);
  return (
    <svg
      className="ptsa-qr"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="white" />
      <path d={path} fill="black" />
    </svg>
  );
}
