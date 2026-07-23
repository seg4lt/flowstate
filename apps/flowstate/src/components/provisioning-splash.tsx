import * as React from "react";
import { useApp, useDaemonConnectStatus } from "@/stores/app-store";

/**
 * Full-screen loading overlay shown until terminal/project state is ready.
 */
export function ProvisioningSplash() {
  const { state } = useApp();
  // `connectStream` flips this to `"failed"` after exhausting its
  // ~5 minute retry budget. Drives the bottom-of-splash error card
  // when the daemon never came up — covers crashes inside the
  // daemon spawn task that would otherwise leave the splash on
  // "Finishing up…" indefinitely.
  const daemonConnectStatus = useDaemonConnectStatus();
  const connectFailed = daemonConnectStatus === "failed";
  const error = connectFailed ? "Couldn't reach the Flowstate daemon." : null;
  const [showAfter, setShowAfter] = React.useState(false);

  // 300 ms grace before showing the spinner+text content. The
  // BACKGROUND layer below renders immediately (from frame 1) so
  // the empty-state sidebar / outlet underneath is never visible
  // to the user during the welcome handshake; only the foreground
  // copy is gated by this timer so warm-cache launches don't flash
  // a spinner that disappears in the same breath.
  //
  // Previous behavior was to return null for the first 300 ms,
  // which left the sidebar's initial `state.sessions = empty Map`
  // / `state.projects = []` render visible and produced the
  // "projects/sessions briefly gone, then come back" blink the
  // user reported. Routes (chat-view, code-view, …) are gated on
  // `state.ready` in router.tsx so they don't have the same hole;
  // this closes it for everything else mounted under AppShell.
  React.useEffect(() => {
    if (state.ready) return;
    const t = window.setTimeout(() => setShowAfter(true), 300);
    return () => window.clearTimeout(t);
  }, [state.ready]);

  if (state.ready) return null;

  // Foreground content visibility: spinner + copy only after the
  // grace period (or immediately on error so the user sees the
  // failure surface without delay).
  const showForeground = showAfter || !!error;

  return (
    <div
      role="status"
      aria-live="polite"
      // z-[9999] so we sit above the sidebar, dock, update banner,
      // and any floating toaster that might render underneath. bg
      // matches `tauri.conf.json`'s window background (#252525) so
      // there's no visible seam while the splash paints — and so
      // the warm-launch case (ready before the 300 ms grace) shows
      // a uniform color flash instead of the empty sidebar that
      // used to leak through the previous `return null`.
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-[#252525] text-white"
      data-testid="provisioning-splash"
    >
      {showForeground && (
      <div className="flex max-w-md flex-col items-center gap-5 px-6 text-center">
        <div className="text-2xl font-semibold tracking-tight">flowstate</div>
        <div className="flex items-center gap-3">
          {!error && <Spinner />}
          <div
            className={
              error ? "text-sm text-red-400" : "text-sm text-neutral-300"
            }
          >
            {error ?? "Starting Flowstate…"}
          </div>
        </div>
        {connectFailed && (
          <div className="text-xs leading-relaxed text-neutral-500">
            The daemon never finished starting. Quit and relaunch
            Flowstate; if the problem persists, the daemon log under
            <em> ~/Library/Logs/Flowstate/flowstate.log</em> has the
            details.
          </div>
        )}
      </div>
      )}
    </div>
  );
}

function Spinner() {
  // Pure-CSS spinner — no dependency on lucide-react to keep this
  // component renderable before the main bundle has fully
  // tree-shaken its icon imports.
  return (
    <div
      className="h-4 w-4 animate-spin rounded-full border-2 border-neutral-600 border-t-white"
      aria-hidden="true"
    />
  );
}
