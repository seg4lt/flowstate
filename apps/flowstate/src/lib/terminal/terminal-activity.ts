import type { ProgressState, TerminalOscEvent } from "@/lib/terminal/terminal-osc";
import type { TerminalNotification } from "@/stores/terminal-store";

/** Activity inferred from terminal OSC sequences — mirrors Zed's
 *  `TerminalActivityStatus` heuristics. */
export type TerminalActivityStatus =
  | "idle"
  | "loading"
  | "needs_attention"
  | "completed"
  | "error";

export function activityToNotification(
  status: TerminalActivityStatus,
): TerminalNotification {
  switch (status) {
    case "loading":
      return "loading";
    case "needs_attention":
    case "error":
      return "unread";
    case "completed":
      return "done";
    case "idle":
      return null;
  }
}

export function isCompletionMessage(message: string): boolean {
  return (
    message.includes("complete") ||
    message.includes("completed") ||
    message.includes("finished") ||
    message.includes(" done") ||
    message.endsWith("done") ||
    message.includes("success") ||
    message.includes("ready")
  );
}

/** Generic idle prompt text — not a new permission gate after the user answered. */
export function isStaleWaitingForInput(message: string): boolean {
  const m = message.toLowerCase();
  return m.includes("waiting") && m.includes("input");
}

/** Copilot titles ConEmu notifies with `GitHub Copilot`. */
export function isCopilotNotifyContext(
  title: string | undefined,
  body: string | undefined,
): boolean {
  const m = `${title ?? ""} ${body ?? ""}`.toLowerCase();
  return m.includes("copilot");
}

/** Copilot often ends a progress pulse then sends waiting-for-input in the same chunk. */
function isPauseNotifyAfterProgressLoading(
  events: TerminalOscEvent[],
  eventIndex: number,
): boolean {
  const event = events[eventIndex];
  if (event.type !== "notify") {
    return false;
  }
  const message = [event.title ?? "", event.body ?? ""].join(" ").toLowerCase();
  if (!isStaleWaitingForInput(message) && !isAttentionMessage(message)) {
    return false;
  }
  for (const prior of events.slice(0, eventIndex)) {
    if (prior.type === "progress" && (prior.state === 1 || prior.state === 3)) {
      return true;
    }
  }
  return false;
}

export function isAttentionMessage(message: string): boolean {
  return (
    message.includes("approv") ||
    message.includes("permission") ||
    message.includes("confirm") ||
    message.includes("waiting") ||
    message.includes("input") ||
    message.includes("attention") ||
    message.includes("respond") ||
    message.includes("allow") ||
    message.includes("question") ||
    message.includes("would you like") ||
    message.includes("do you want") ||
    message.includes("choice") ||
    message.includes("select an option") ||
    message.includes("needs your") ||
    message.includes("requires your")
  );
}

function notifyMessage(event: Extract<TerminalOscEvent, { type: "notify" }>): string {
  return [event.title ?? "", event.body ?? ""].join(" ").toLowerCase();
}

export function isNewPermissionMessage(message: string): boolean {
  return (
    message.includes("allow") ||
    message.includes("approv") ||
    message.includes("permission") ||
    message.includes("confirm")
  );
}

export function eventSignalsAttention(
  event: TerminalOscEvent,
  events: TerminalOscEvent[],
): boolean {
  if (event.type === "progress" && event.state === 4) return true;
  if (event.type === "notify") {
    return isAttentionMessage(notifyMessage(event));
  }
  if (event.type === "bell") {
    const hasProgressActive = events.some(
      (e) => e.type === "progress" && (e.state === 1 || e.state === 3),
    );
    const hasProgressClear = events.some(
      (e) => e.type === "progress" && e.state === 0,
    );
    const hasProgressPause = events.some(
      (e) => e.type === "progress" && e.state === 4,
    );
    if (hasProgressActive && !hasProgressClear && !hasProgressPause) {
      return false;
    }
    return true;
  }
  return false;
}

/** ConEmu OSC 9;4 progress — aligned with Zed `from_progress` (1c00f58). */
export function fromProgress(
  state: ProgressState,
  previous: TerminalActivityStatus,
): TerminalActivityStatus {
  switch (state) {
    case 1:
    case 3:
      return "loading";
    case 0:
      if (previous === "loading" || previous === "needs_attention") {
        return "completed";
      }
      if (previous === "completed") {
        return "completed";
      }
      return previous;
    case 2:
      return "error";
    case 4:
      return "needs_attention";
    default:
      return previous;
  }
}

/** iTerm / Kitty / Ghostty notify OSC — aligned with Zed `from_notification`. */
export function fromNotification(
  title: string | undefined,
  body: string | undefined,
  previous: TerminalActivityStatus,
): TerminalActivityStatus {
  const message = [title ?? "", body ?? ""].join(" ").toLowerCase();
  if (isCompletionMessage(message)) {
    return "completed";
  }
  if (isStaleWaitingForInput(message)) {
    if (previous === "needs_attention") {
      return "completed";
    }
    if (previous === "loading" && isCopilotNotifyContext(title, body)) {
      return "needs_attention";
    }
    if (previous === "idle" || previous === "loading" || previous === "completed") {
      return previous;
    }
  }
  if (isAttentionMessage(message)) {
    // Shell startup / stale cross-chunk "Waiting for input" while idle,
    // or completed after progress clear — ignore unless explicit permission.
    if (
      (previous === "idle" || previous === "completed") &&
      !isNewPermissionMessage(message)
    ) {
      return previous;
    }
    if (previous === "loading" && !isNewPermissionMessage(message)) {
      return previous;
    }
    return "needs_attention";
  }
  return previous;
}

/** BEL — aligned with Zed `from_bell` (1c00f58). Ignore idle startup beeps. */
export function fromBell(
  previous: TerminalActivityStatus,
): TerminalActivityStatus {
  switch (previous) {
    case "needs_attention":
    case "error":
    case "idle":
      return previous;
    case "loading":
      return "needs_attention";
    case "completed":
      return "completed";
  }
}

/** User submitted a response while Needs Review was showing. */
export function fromSubmittedInput(
  data: string,
  previous: TerminalActivityStatus,
): TerminalActivityStatus {
  if (previous !== "needs_attention") return previous;
  return /[\r\n]/.test(data) ? "loading" : previous;
}

/** Visible terminal text arrived after Needs Review — agent resumed output. */
export function fromVisibleOutput(
  previous: TerminalActivityStatus,
): TerminalActivityStatus {
  return previous === "needs_attention" ? "loading" : previous;
}

export function applyOscEvent(
  event: TerminalOscEvent,
  previous: TerminalActivityStatus,
): TerminalActivityStatus {
  switch (event.type) {
    case "progress":
      return fromProgress(event.state, previous);
    case "notify":
      return fromNotification(event.title, event.body, previous);
    case "bell":
      return fromBell(previous);
    case "tab_title":
      return previous;
  }
}

/** Apply a PTY chunk's OSC events one at a time, updating state after each —
 *  matches Zed's per-event terminal handlers. */
export function applyOscEventsInOrder(
  events: TerminalOscEvent[],
  previous: TerminalActivityStatus,
): TerminalActivityStatus {
  if (events.length === 0) return previous;

  const hasProgressClear = events.some(
    (e) => e.type === "progress" && e.state === 0,
  );

  const loadingAtChunkStart = previous === "loading";
  let status = previous;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (hasProgressClear && event.type === "bell") continue;
    if (event.type === "bell" && !eventSignalsAttention(event, events)) {
      continue;
    }
    if (
      event.type === "notify" &&
      status === "loading" &&
      loadingAtChunkStart &&
      isPauseNotifyAfterProgressLoading(events, i)
    ) {
      status = "needs_attention";
      continue;
    }
    status = applyOscEvent(event, status);
  }

  return status;
}

/** @deprecated Use applyOscEventsInOrder — kept for tests. */
export const reduceOscEventsToActivity = applyOscEventsInOrder;

export function chunkHasActivityOsc(events: TerminalOscEvent[]): boolean {
  return events.some(
    (e) =>
      e.type === "progress" ||
      e.type === "notify" ||
      e.type === "bell",
  );
}

/** When the user focuses a terminal tab, clear done/error badges only —
 *  keep Needs Review and loading until OSC or a user response resumes work. */
export function clearActivityOnView(
  status: TerminalActivityStatus,
): TerminalActivityStatus {
  switch (status) {
    case "completed":
    case "error":
      return "idle";
    case "needs_attention":
    case "loading":
    case "idle":
      return status;
  }
}
