import * as React from "react";
import { useApp } from "@/stores/app-store";
import { NO_PROJECT_KEY, useTerminal } from "@/stores/terminal-store";
import { openTerminalThread } from "@/lib/open-terminal-thread";
import type { ProjectRecord } from "@/lib/types";

function resolveProjectKeyFromCwd(
  cwd: string,
  projects: ProjectRecord[],
): string {
  const normalized = cwd.trim().replace(/\/+$/, "");
  if (!normalized) return NO_PROJECT_KEY;

  let best: { projectId: string; len: number } | null = null;
  for (const project of projects) {
    const path = project.path?.trim().replace(/\/+$/, "");
    if (!path) continue;
    if (normalized === path || normalized.startsWith(`${path}/`)) {
      if (!best || path.length > best.len) {
        best = { projectId: project.projectId, len: path.length };
      }
    }
  }
  return best?.projectId ?? NO_PROJECT_KEY;
}

/** Register sidebar terminal threads when an agent calls `terminal_open`. */
export function useAgentTerminalThreads(): void {
  const { addServerMessageListener, state } = useApp();
  const { dispatch } = useTerminal();
  const stateRef = React.useRef(state);
  stateRef.current = state;

  React.useEffect(() => {
    return addServerMessageListener((message) => {
      if (message.type !== "event") return;
      if (message.event.type !== "terminal_thread_opened") return;

      const {
        terminal_id: terminalId,
        session_id: sessionId,
        project_id: projectId,
        cwd,
      } = message.event;

      const projectKey =
        projectId ??
        resolveProjectKeyFromCwd(cwd, stateRef.current.projects) ??
        NO_PROJECT_KEY;
      const sortOrder =
        stateRef.current.sessionDisplay.get(sessionId)?.sortOrder ?? null;

      openTerminalThread({
        dispatch,
        navigate: () => {
          /* Agent terminals stay in the sidebar — no auto-focus route change. */
        },
        projectKey,
        cwd,
        id: terminalId,
        replacedSessionId: sessionId,
        sortOrder,
        agentSessionId: sessionId,
        navigateToThread: false,
      });
    });
  }, [addServerMessageListener, dispatch]);
}
