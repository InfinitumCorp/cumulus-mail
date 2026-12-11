import { useEffect } from "react";

/**
 * Invisible client-only Amplitude start. No UI. The SDK is its own chunk, fetched once the page has
 * loaded and the browser is idle, so analytics never weighs on the first paint (perf-budget.json).
 */
export function AmplitudeInit() {
  useEffect(() => {
    let cancelled = false;
    const start = () => {
      if (cancelled) return;
      void import("./infinitum-amplitude").then(({ initInfinitumAmplitude }) => {
        if (!cancelled) initInfinitumAmplitude();
      });
    };
    const idle = () => ("requestIdleCallback" in window ? window.requestIdleCallback(start, { timeout: 5000 }) : setTimeout(start, 1));
    if (document.readyState === "complete") idle();
    else window.addEventListener("load", idle, { once: true });
    return () => {
      cancelled = true;
      window.removeEventListener("load", idle);
    };
  }, []);
  return null;
}
