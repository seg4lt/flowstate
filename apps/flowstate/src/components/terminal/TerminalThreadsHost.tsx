/**
 * Persistent host for all terminal-thread shells.
 *
 * Lives in AppShell alongside <Outlet /> and <TerminalDock />. When the
 * route is /terminal/$id, the matching thread panel is shown below the header
 * rendered by TerminalView in the Outlet.
 */
import { useLocation } from "@tanstack/react-router";
import {
  useTerminal,
  type TerminalNotification,
} from "@/stores/terminal-store";
import { TerminalTab } from "./TerminalTab";

export function TerminalThreadsHost() {
  const { state, dispatch } = useTerminal();
  const location = useLocation();

  const match = location.pathname.match(/^\/terminal\/([^/]+)$/);
  const activeId = match?.[1] ?? null;

  if (state.terminalThreads.length === 0) return null;

  return (
    <>
      {state.terminalThreads.map((thread) => {
        const isActive = thread.id === activeId;
        return (
          <TerminalThreadPanel
            key={thread.id}
            threadId={thread.id}
            cwd={thread.cwd}
            isActive={isActive}
            initialCommand={thread.initialCommand}
            restored={thread.restored}
            onTitleChange={(title) =>
              dispatch({
                type: "set_terminal_thread_title",
                id: thread.id,
                title,
              })
            }
            onExit={() => {
              dispatch({
                type: "set_terminal_thread_pty_id",
                id: thread.id,
                ptyId: null,
              });
              dispatch({
                type: "set_terminal_thread_notification",
                id: thread.id,
                notification: "done",
              });
            }}
            onPtyIdChange={(ptyId) => {
              dispatch({
                type: "set_terminal_thread_pty_id",
                id: thread.id,
                ptyId,
              });
            }}
            onNotificationChange={(notification) => {
              dispatch({
                type: "set_terminal_thread_notification",
                id: thread.id,
                notification,
              });
            }}
          />
        );
      })}
    </>
  );
}

function TerminalThreadPanel({
  threadId,
  cwd,
  isActive,
  initialCommand,
  restored,
  onTitleChange,
  onExit,
  onPtyIdChange,
  onNotificationChange,
}: {
  threadId: string;
  cwd: string;
  isActive: boolean;
  initialCommand?: string;
  restored?: boolean;
  onTitleChange: (title: string) => void;
  onExit: () => void;
  onPtyIdChange: (ptyId: string | null) => void;
  onNotificationChange: (notification: TerminalNotification) => void;
}) {
  return (
    <div
      className="flowstate-terminal-thread-panel absolute bottom-0 left-0 right-0 flex min-h-0 flex-col overflow-hidden"
      style={{
        top: "var(--terminal-thread-header-height, 2rem)",
        right: "var(--terminal-thread-panel-right, 0)",
        visibility: isActive ? "visible" : "hidden",
        zIndex: isActive ? 10 : 0,
      }}
    >
      <TerminalTab
        tabId={threadId}
        cwd={cwd}
        isVisible={isActive}
        initialCommand={initialCommand}
        restored={restored}
        onTitleChange={onTitleChange}
        onExit={onExit}
        onPtyIdChange={onPtyIdChange}
        onNotificationChange={onNotificationChange}
      />
    </div>
  );
}
