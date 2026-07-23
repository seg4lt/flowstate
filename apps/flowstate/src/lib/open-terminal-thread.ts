import {
  readDefaultStartupCommandId,
  readTerminalStartupCommands,
} from "@/lib/defaults-settings";

export const OPEN_PROJECT_TERMINAL_EVENT =
  "flowstate:open-project-terminal";

export interface OpenProjectTerminalDetail {
  projectKey: string;
  cwd: string;
  title: string;
}

type Dispatch = (action: {
  type: "open_terminal_thread";
  id: string;
  projectKey: string;
  cwd: string;
  title: string;
  replacedSessionId?: string;
  sortOrder?: number | null;
  agentSessionId?: string;
  initialCommand?: string;
}) => void;

export interface OpenTerminalThreadArgs {
  dispatch: Dispatch;
  navigate: (terminalId: string) => void;
  projectKey: string;
  cwd: string;
  /** Backend terminal id (`term_…`) when attaching an agent-owned PTY. */
  id?: string;
  title?: string;
  replacedSessionId?: string;
  sortOrder?: number | null;
  agentSessionId?: string;
  initialCommand?: string;
  /** When false, only add the sidebar row (no route change). */
  navigateToThread?: boolean;
}

/** Open a full-screen terminal thread and navigate to its route. */
export function openTerminalThread({
  dispatch,
  navigate,
  projectKey,
  cwd,
  id: requestedId,
  title,
  replacedSessionId,
  sortOrder,
  agentSessionId,
  initialCommand,
  navigateToThread = true,
}: OpenTerminalThreadArgs): string {
  const id = requestedId ?? crypto.randomUUID();
  const resolvedTitle =
    title?.trim() ||
    (cwd ? cwd.split("/").filter(Boolean).pop() : null) ||
    "Terminal";
  dispatch({
    type: "open_terminal_thread",
    id,
    projectKey,
    cwd,
    title: resolvedTitle,
    replacedSessionId,
    sortOrder,
    agentSessionId,
    initialCommand,
  });
  if (navigateToThread) {
    navigate(id);
  }
  return id;
}

/** Open a terminal thread using the configured default quick command. */
export async function openDefaultTerminalThread(
  args: Omit<OpenTerminalThreadArgs, "initialCommand">,
): Promise<string> {
  const [commands, defaultId] = await Promise.all([
    readTerminalStartupCommands(),
    readDefaultStartupCommandId(),
  ]);
  const defaultCommand = commands.find((command) => command.id === defaultId);
  return openTerminalThread({
    ...args,
    initialCommand: defaultCommand?.command,
  });
}
