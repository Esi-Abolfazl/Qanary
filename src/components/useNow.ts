import { useEffect, useState } from "react";

const TICK_MS = 10_000;

/** The current time, refreshed about every 10 s while the window is visible: ages and durations
 *  are the only things on screen that change without a new reading. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    const id = window.setInterval(tick, TICK_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return now;
}
