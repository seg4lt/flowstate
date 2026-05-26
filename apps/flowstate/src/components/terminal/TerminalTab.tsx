import type { TerminalNotification } from "@/stores/terminal-store";
import { useWTermTerminal } from "@/hooks/use-wterm-terminal";
import { useXtermTerminal } from "@/hooks/use-xterm-terminal";
import { getTerminalRenderer, useWasmTerminal } from "@/lib/terminal-backend";
import "@wterm/react/css";
import "@xterm/xterm/css/xterm.css";
import "./terminal-wasm.css";
import "./terminal-xterm.css";

interface TerminalTabProps {
  tabId: string;
  cwd: string;
  isVisible: boolean;
  onTitleChange: (title: string) => void;
  onExit: () => void;
  onPtyIdChange?: (ptyId: string | null) => void;
  onNotificationChange?: (notification: TerminalNotification) => void;
}

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function TerminalTab({
  tabId,
  cwd,
  isVisible,
  onTitleChange,
  onExit,
  onPtyIdChange,
  onNotificationChange,
}: TerminalTabProps) {
  const wasm = useWasmTerminal();
  const isAgentTerminal = tabId.startsWith("term_");
  const useTerminal = getTerminalRenderer() === "wterm"
    ? useWTermTerminal
    : useXtermTerminal;
  const { terminal, ready, error } = useTerminal({
    tabId,
    cwd,
    isVisible,
    autoFocus: !isAgentTerminal,
    onTitleChange,
    onExit,
    onPtyIdChange,
    onNotificationChange,
  });

  if (!wasm) {
    return (
      <div className="flex h-full w-full items-start bg-background p-3 font-mono text-xs text-muted-foreground">
        Native terminal backend is disabled. Set VITE_TERMINAL_BACKEND=wasm.
      </div>
    );
  }

  if (!isTauri()) {
    return (
      <div className="flex h-full w-full items-start bg-background p-3 font-mono text-xs text-muted-foreground">
        Integrated terminal requires the Flowstate desktop app.
      </div>
    );
  }

  return (
    <div className="relative h-full min-h-0 w-full" data-tab-id={tabId}>
      {!ready && !error && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-start p-3 font-mono text-xs text-muted-foreground">
          starting terminal…
        </div>
      )}
      {error && (
        <div className="absolute inset-0 z-10 flex items-start p-3 font-mono text-xs text-destructive">
          {error}
        </div>
      )}
      {terminal}
    </div>
  );
}
