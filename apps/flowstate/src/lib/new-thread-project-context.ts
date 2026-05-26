import { NO_PROJECT_KEY } from "@/stores/terminal-store";

interface SessionRecord {
  projectId?: string | null;
}

interface AppSessionSlice {
  activeSessionId: string | null;
  sessions: Map<string, SessionRecord>;
}

interface TerminalThreadRecord {
  id: string;
  projectKey: string;
}

/** Return value:
 *  - string: start in that project.
 *  - undefined: explicitly start a General thread.
 *  - null: no usable shortcut context.
 */
export function projectIdForNewThreadShortcut(
  app: AppSessionSlice,
  terminalThreads: TerminalThreadRecord[],
  activeTerminalId: string | null,
): string | undefined | null {
  if (activeTerminalId) {
    const terminal = terminalThreads.find((t) => t.id === activeTerminalId);
    if (!terminal) return null;
    return terminal.projectKey === NO_PROJECT_KEY
      ? undefined
      : terminal.projectKey;
  }

  const activeId = app.activeSessionId;
  const active = activeId ? app.sessions.get(activeId) : undefined;
  if (active?.projectId) return active.projectId;

  return null;
}
