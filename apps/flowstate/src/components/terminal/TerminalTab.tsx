import * as React from "react";
import type { TerminalNotification } from "@/stores/terminal-store";
import { useXtermTerminal } from "@/hooks/use-xterm-terminal";
import { useWasmTerminal } from "@/lib/terminal-backend";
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
  /** Optional shell command sent to the PTY once it's ready (e.g. "npm run dev"). */
  initialCommand?: string;
  /** True when this terminal thread was restored from persisted UI state. */
  restored?: boolean;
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
  initialCommand,
  restored = false,
}: TerminalTabProps) {
  const wasm = useWasmTerminal();
  const attachToBackendTerminal = tabId.startsWith("term_") && !restored;
  const isAgentTerminal = attachToBackendTerminal;
  const { terminal, ready, error, adapterRef } = useXtermTerminal({
    tabId,
    attachToBackendTerminal,
    cwd,
    isVisible,
    autoFocus: !isAgentTerminal,
    onTitleChange,
    onExit,
    onPtyIdChange,
    onNotificationChange,
  });

  // Send the initial command once the PTY is ready. Use a ref so the
  // effect fires at most once per tab lifetime even if `initialCommand`
  // were to change (it shouldn't — it comes from the store snapshot).
  const commandSentRef = React.useRef(false);
  React.useEffect(() => {
    if (restored) return;
    const command = initialCommand;
    if (!ready || commandSentRef.current || !command?.trim()) return;
    commandSentRef.current = true;
    const cmd = command.endsWith("\r") ? command : `${command}\r`;
    adapterRef.current?.handleData(cmd);
  }, [ready, restored, initialCommand, adapterRef]);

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
