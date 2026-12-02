import { useEffect } from "react";

/**
 * Invisible HRVST usage start (src/lib/hrvst/usage-client.ts). No UI. Like Amplitude, it waits for the
 * page to load and the browser to be idle, and the collector is its own small chunk.
 */
export function HrvstInit() {
  useEffect(() => {
    let cancelled = false;
    const start = () => {
      if (cancelled) return;
      void import("./usage-client").then(({ startHrvstUsage }) => (cancelled ? undefined : startHrvstUsage()));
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
