import * as React from "react";

export interface UseDiffRefreshSchedulerOptions {
  /** When false, no interval or visibility listener is attached. */
  enabled: boolean;
  /** Poll interval while enabled. Defaults to 5s. */
  intervalMs?: number;
}

/** Periodic + visibility refresh for git diff subscriptions. Keeps
 *  manual shell edits visible without tying refresh to agent events.
 *  `refreshDiffs` should already debounce (e.g. 400ms) so polling
 *  does not stack subprocesses. */
export function useDiffRefreshScheduler(
  refreshDiffs: (opts?: { force?: boolean }) => void,
  options: UseDiffRefreshSchedulerOptions,
): void {
  const { enabled, intervalMs = 5000 } = options;
  const refreshRef = React.useRef(refreshDiffs);
  refreshRef.current = refreshDiffs;

  React.useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => {
      refreshRef.current();
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [enabled, intervalMs]);

  React.useEffect(() => {
    if (!enabled) return;
    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        refreshRef.current({ force: true });
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [enabled]);
}
