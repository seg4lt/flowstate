import * as React from "react";
import { watchWorktreeDiff } from "@/lib/api";

export interface UseDiffRefreshSchedulerOptions {
  /** Worktree path to watch. Null disables the filesystem watcher. */
  path: string | null;
  /** When false, no watcher or visibility listener is attached. */
  enabled: boolean;
}

/** Event-driven + visibility refresh for git diff subscriptions.
 *  The backend watcher replaces blind polling while focus/visibility
 *  refresh remains as a backstop for missed fs events and sleep/wake. */
export function useDiffRefreshScheduler(
  refreshDiffs: (opts?: { force?: boolean }) => void,
  options: UseDiffRefreshSchedulerOptions,
): void {
  const { enabled, path } = options;
  const refreshRef = React.useRef(refreshDiffs);
  refreshRef.current = refreshDiffs;

  React.useEffect(() => {
    if (!enabled || !path) return;
    const sub = watchWorktreeDiff(path, (event) => {
      if (event.kind === "changed") {
        refreshRef.current();
      } else {
        console.warn("[diff] worktree watcher error:", event.message);
      }
    });
    return () => sub.stop();
  }, [enabled, path]);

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

  React.useEffect(() => {
    if (!enabled) return;
    function onFocus() {
      refreshRef.current({ force: true });
    }
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled]);
}
