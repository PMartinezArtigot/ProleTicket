import decodeQR from "@paulmillr/qr/decode.js";

interface Detector {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue: string }>>;
}
type DetectorConstructor = new (opts: { formats: string[] }) => Detector;
export function nativeDetector(): Detector | null {
  try {
    const D = (
      globalThis as typeof globalThis & {
        BarcodeDetector?: DetectorConstructor;
      }
    ).BarcodeDetector;
    return D ? new D({ formats: ["qr_code"] }) : null;
  } catch {
    return null;
  }
}

// The browser's native QR decoder is preferred where available. JS fallback
// samples the centered camera frame at multiple resolutions. No frame leaves the device.
export async function decodeFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  detector: Detector | null,
  attempt: number,
) {
  if (detector) {
    try {
      const results = await detector.detect(video);
      const value = results.find(
        (r) =>
          typeof r.rawValue === "string" &&
          r.rawValue.length > 0 &&
          r.rawValue.length <= 1024,
      )?.rawValue;
      if (value) return value;
    } catch {
      /* use the local JS decoder */
    }
  }
  if (!video.videoWidth || !video.videoHeight) return null;
  const crop = Math.min(video.videoWidth, video.videoHeight);
  const sizes = [480, 360, 276, 207, 320, 240];
  const size = sizes[attempt % sizes.length];
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(
    video,
    (video.videoWidth - crop) / 2,
    (video.videoHeight - crop) / 2,
    crop,
    crop,
    0,
    0,
    size,
    size,
  );
  const pixels = ctx.getImageData(0, 0, size, size);
  try {
    const decoded = decodeQR({ width: size, height: size, data: pixels.data });
    return decoded.length <= 1024 ? decoded : null;
  } catch {
    return null;
  } finally {
    ctx.clearRect(0, 0, size, size);
  }
}
