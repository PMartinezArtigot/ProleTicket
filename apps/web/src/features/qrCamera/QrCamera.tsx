import { useState, useRef, useEffect, useCallback } from "react";
import { decodeFrame, nativeDetector } from "./qrFrame";

export default function QrCamera({
  onScan,
  label,
}: {
  onScan: (text: string) => boolean;
  label: string;
}) {
  const [active, setActive] = useState(false),
    [error, setError] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<number | null>(null);
  const generation = useRef(0);
  const mounted = useRef(false);
  const starting = useRef(false);
  const release = useCallback(() => {
    generation.current++;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    if (video.current) {
      video.current.pause();
      video.current.srcObject = null;
    }
    starting.current = false;
  }, []);
  const stop = useCallback(() => {
    release();
    if (mounted.current) setActive(false);
  }, [release]);
  useEffect(() => {
    mounted.current = true;
    const visibility = () => {
      if (document.visibilityState !== "visible") stop();
    };
    window.addEventListener("blur", stop);
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      mounted.current = false;
      release();
      window.removeEventListener("blur", stop);
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [stop, release]);

  async function start() {
    if (starting.current || stream.current) return;
    setError("");
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setError(
        "Camera requires HTTPS (or localhost). You can paste the QR contents instead.",
      );
      return;
    }
    const g = ++generation.current;
    starting.current = true;
    setActive(true);
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      if (
        !mounted.current ||
        generation.current !== g ||
        document.visibilityState !== "visible" ||
        !video.current
      ) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current = media;
      const player = video.current;
      player.srcObject = media;
      await player.play();
      if (generation.current !== g) return;
      const canvas = document.createElement("canvas"),
        detector = nativeDetector();
      let attempt = 0;
      const tick = async () => {
        if (generation.current !== g || !mounted.current) return;
        if (document.visibilityState !== "visible") {
          stop();
          return;
        }
        try {
          const decoded = await decodeFrame(
            player,
            canvas,
            detector,
            attempt++,
          );
          if (generation.current !== g || !mounted.current) return;
          if (decoded && onScan(decoded)) {
            stop();
            return;
          }
        } catch {
          /* A partial/unreadable frame is not an admission result. */
        }
        if (generation.current === g)
          timer.current = window.setTimeout(() => void tick(), 250);
      };
      void tick();
    } catch {
      if (generation.current === g) {
        stop();
        setError(
          "Camera unavailable or permission denied. Try again or paste the QR contents.",
        );
      }
    } finally {
      if (generation.current === g) starting.current = false;
    }
  }
  return (
    <div className="ptqr-camera">
      <button
        type="button"
        className="ptqr-camera-button"
        onClick={() => (active ? stop() : void start())}
      >
        {active ? "Stop camera" : label}
      </button>
      <div className="ptqr-preview" hidden={!active}>
        <video
          ref={video}
          muted
          playsInline
          autoPlay
          aria-label="Live camera preview for QR scanning"
        />
        <p>Center the entire QR inside the camera frame.</p>
      </div>
      {error && <p role="status">{error}</p>}
    </div>
  );
}
