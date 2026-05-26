import * as React from "react";
import { Terminal as XTerm, type IDisposable, type ITerminalAddon } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { useTheme } from "@/hooks/use-theme";
import {
  captureTerminalScroll,
  restoreTerminalScroll,
} from "@/lib/terminal/terminalScroll";
import { useFlowstateTerminalAdapter } from "@/lib/terminal/terminalAdapter";
import { bindTerminalPaste } from "@/lib/terminal/terminalClipboard";
import { shouldAutoFocusTerminal } from "@/lib/terminal-focus";
import { toast } from "@/hooks/use-toast";
import {
  activityToNotification,
  applyOscEventsInOrder,
  clearActivityOnView,
  type TerminalActivityStatus,
} from "@/lib/terminal/terminal-activity";

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface UseXtermTerminalOptions {
  /** Tab / thread id — when `term_…`, attaches to the agent backend PTY. */
  tabId?: string;
  cwd: string;
  isVisible: boolean;
  /** When false, never steal keyboard focus (agent-owned terminals). */
  autoFocus?: boolean;
  onTitleChange: (title: string) => void;
  onExit: () => void;
  onPtyIdChange?: (ptyId: string | null) => void;
  onNotificationChange?: (notification: "loading" | "unread" | "done" | null) => void;
}

export interface UseXtermTerminalResult {
  terminal: React.ReactNode;
  ready: boolean;
  error: string | null;
}

function backendTerminalId(tabId?: string): string | undefined {
  return tabId?.startsWith("term_") ? tabId : undefined;
}

function xtermTheme(resolvedTheme: string | undefined) {
  if (resolvedTheme === "light") {
    return {
      background: "#fbfaf7",
      foreground: "#171717",
      cursor: "#111111",
      selectionBackground: "#d8d2c4",
      black: "#1f1f1f",
      red: "#9f1239",
      green: "#166534",
      yellow: "#a16207",
      blue: "#1d4ed8",
      magenta: "#7e22ce",
      cyan: "#0e7490",
      white: "#e7e5e4",
      brightBlack: "#78716c",
      brightRed: "#e11d48",
      brightGreen: "#16a34a",
      brightYellow: "#ca8a04",
      brightBlue: "#2563eb",
      brightMagenta: "#9333ea",
      brightCyan: "#0891b2",
      brightWhite: "#fafaf9",
    };
  }

  return {
    background: "#0f1115",
    foreground: "#e6e1d9",
    cursor: "#f4efe7",
    selectionBackground: "#3d4655",
    black: "#15171c",
    red: "#ff6b7a",
    green: "#8bd17c",
    yellow: "#f4c76b",
    blue: "#82aaff",
    magenta: "#c792ea",
    cyan: "#7fdbca",
    white: "#d8d3ca",
    brightBlack: "#6f7785",
    brightRed: "#ff8894",
    brightGreen: "#a6e59a",
    brightYellow: "#ffd98a",
    brightBlue: "#9bbcff",
    brightMagenta: "#d6a7f4",
    brightCyan: "#9be8db",
    brightWhite: "#fffaf0",
  };
}

function getViewport(term: XTerm | null): HTMLElement | null {
  return term?.element?.querySelector<HTMLElement>(".xterm-viewport") ?? null;
}

function loadFastRenderer(term: XTerm): ITerminalAddon | null {
  try {
    const webgl = new WebglAddon();
    const contextLossDisposable = webgl.onContextLoss(() => {
      contextLossDisposable.dispose();
      webgl.dispose();
      term.refresh(0, term.rows - 1);
    });
    term.loadAddon(webgl);
    return webgl;
  } catch (error) {
    console.warn("[terminal] xterm WebGL renderer unavailable", error);
  }

  return null;
}

export function useXtermTerminal({
  tabId,
  cwd,
  isVisible,
  autoFocus = true,
  onTitleChange,
  onExit,
  onPtyIdChange,
  onNotificationChange,
}: UseXtermTerminalOptions): UseXtermTerminalResult {
  const [ready, setReady] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const { resolvedTheme } = useTheme();
  const containerRef = React.useRef<HTMLDivElement>(null);
  const termRef = React.useRef<XTerm | null>(null);
  const fitRef = React.useRef<FitAddon | null>(null);
  const initialThemeRef = React.useRef(resolvedTheme);
  const savedScrollTopRef = React.useRef(0);
  const wasTabVisibleRef = React.useRef(isVisible);
  const onTitleChangeRef = React.useRef(onTitleChange);
  const onExitRef = React.useRef(onExit);
  const onNotificationChangeRef = React.useRef(onNotificationChange);
  const isVisibleRef = React.useRef(isVisible);
  const activityStatusRef = React.useRef<TerminalActivityStatus>("idle");
  const pendingAttentionRef = React.useRef(false);
  const userRespondedRef = React.useRef(false);

  isVisibleRef.current = isVisible;

  React.useEffect(() => {
    onTitleChangeRef.current = onTitleChange;
  }, [onTitleChange]);
  React.useEffect(() => {
    onExitRef.current = onExit;
  }, [onExit]);
  React.useEffect(() => {
    onNotificationChangeRef.current = onNotificationChange;
  }, [onNotificationChange]);

  const applyActivityStatus = React.useCallback(
    (status: TerminalActivityStatus) => {
      const prev = activityStatusRef.current;
      activityStatusRef.current = status;
      if (status === "needs_attention" || status === "error") {
        pendingAttentionRef.current = true;
        if (prev !== "needs_attention" && prev !== "error") {
          userRespondedRef.current = false;
        }
      } else if (status === "loading" || status === "completed" || status === "idle") {
        pendingAttentionRef.current = false;
        if (status !== "loading") {
          userRespondedRef.current = false;
        }
      }
      onNotificationChangeRef.current?.(activityToNotification(status));
    },
    [],
  );

  const markLoadingAfterSubmittedInput = React.useCallback((data: string) => {
    if (!/[\r\n]/.test(data)) return;
    const hasPendingAttention =
      activityStatusRef.current === "needs_attention" ||
      pendingAttentionRef.current;
    if (!hasPendingAttention) return;
    userRespondedRef.current = true;
    applyActivityStatus("loading");
    termRef.current?.scrollToBottom();
  }, [applyActivityStatus]);

  const markLoadingAfterVisibleOutput = React.useCallback(() => {
    if (!userRespondedRef.current) {
      return;
    }
    if (activityStatusRef.current === "needs_attention") {
      applyActivityStatus("loading");
    }
  }, [applyActivityStatus]);

  const acknowledgeActivityOnView = React.useCallback(() => {
    const next = clearActivityOnView(activityStatusRef.current);
    if (next !== activityStatusRef.current) {
      activityStatusRef.current = next;
      onNotificationChangeRef.current?.(activityToNotification(next));
    }
  }, []);

  const attachTerminalId = backendTerminalId(tabId);
  const write = React.useCallback((data: string | Uint8Array) => {
    termRef.current?.write(data);
  }, []);
  const { onReady, onData, onBinary, onResize, adapterRef } =
    useFlowstateTerminalAdapter(write, {
      cwd,
      attachTerminalId,
      getMeasureContainer: () => containerRef.current,
      onExit: () => onExitRef.current(),
      onPtyIdChange,
      onTitle: (title) => onTitleChangeRef.current(title),
      onOscEvents: (events) => {
        const next = applyOscEventsInOrder(events, activityStatusRef.current);
        applyActivityStatus(next);
        const attention = [...events].reverse().find(
          (event) => event.type === "notify" || event.type === "bell",
        );
        const needsAttention = next === "needs_attention" || next === "error";
        if (
          needsAttention &&
          !isVisibleRef.current &&
          attention?.type === "notify"
        ) {
          toast({
            title: attention.title?.trim() || "Terminal",
            description:
              attention.body?.trim() ||
              attention.title?.trim() ||
              "Terminal needs attention",
            duration: 4000,
          });
        } else if (
          needsAttention &&
          !isVisibleRef.current &&
          attention?.type === "bell"
        ) {
          toast({
            title: "Terminal",
            description: "Terminal needs attention",
            duration: 4000,
          });
        }
      },
      onVisibleTextOutput: markLoadingAfterVisibleOutput,
      onUserInput: markLoadingAfterSubmittedInput,
      onError: (err) => {
        setError(err instanceof Error ? err.message : String(err));
      },
    });

  const fitAndResize = React.useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const container = containerRef.current;
    if (!term || !fit || !container) return;
    if (container.getBoundingClientRect().width < 1) return;
    fit.fit();
    onResize(term.cols, term.rows);
  }, [onResize]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || !isTauri()) return;

    let disposed = false;
    const disposables: IDisposable[] = [];
    const fit = new FitAddon();
    const term = new XTerm({
      cols: 80,
      rows: 24,
      cursorBlink: true,
      scrollback: 10_000,
      fontSize: 13,
      lineHeight: 1.18,
      letterSpacing: 0,
      macOptionIsMeta: true,
      scrollOnUserInput: true,
      convertEol: false,
      allowProposedApi: true,
      fontFamily:
        '"Flowstate Cascadia Mono NF", "Cascadia Mono NF", "Cascadia Mono", "Cascadia Code", monospace',
      theme: xtermTheme(initialThemeRef.current),
    });

    termRef.current = term;
    fitRef.current = fit;
    term.loadAddon(fit);
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = "11";
    term.loadAddon(new WebLinksAddon());
    loadFastRenderer(term);

    disposables.push(term.onData(onData));
    disposables.push(term.onBinary(onBinary));
    disposables.push(term.onResize(({ cols, rows }) => onResize(cols, rows)));
    disposables.push(term.onTitleChange((title) => onTitleChangeRef.current(title)));

    term.open(container);
    fitAndResize();
    void onReady({
      element: term.element ?? container,
      cols: term.cols,
      rows: term.rows,
      measureResize: false,
    }).then(() => {
      if (disposed) return;
      setReady(true);
      applyActivityStatus("idle");
      if (autoFocus && isVisibleRef.current && shouldAutoFocusTerminal()) {
        term.focus();
      }
    });

    const unbindPaste = bindTerminalPaste({
      getBracketedPaste: () => term.modes.bracketedPasteMode,
      paste: async (bracketed, options) => {
        await adapterRef.current?.pasteFromClipboard(bracketed, options);
      },
    });

    return () => {
      disposed = true;
      unbindPaste();
      for (const disposable of disposables) {
        disposable.dispose();
      }
      term.dispose();
      fitRef.current = null;
      termRef.current = null;
    };
  }, [
    adapterRef,
    applyActivityStatus,
    autoFocus,
    fitAndResize,
    onBinary,
    onData,
    onReady,
    onResize,
  ]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || !ready) return;
    const observer = new ResizeObserver(() => {
      fitAndResize();
    });
    observer.observe(container);
    fitAndResize();
    return () => observer.disconnect();
  }, [fitAndResize, ready]);

  React.useEffect(() => {
    const term = termRef.current;
    if (term) {
      term.options = { theme: xtermTheme(resolvedTheme) };
    }
  }, [resolvedTheme]);

  React.useEffect(() => {
    const term = termRef.current;
    const wasVisible = wasTabVisibleRef.current;
    const becameVisible = isVisible && !wasVisible;
    const viewport = getViewport(term);

    if (viewport) {
      if (!isVisible && wasVisible) {
        savedScrollTopRef.current = captureTerminalScroll(viewport);
      }
      if (becameVisible) {
        fitAndResize();
        restoreTerminalScroll(viewport, savedScrollTopRef.current);
      }
    }

    if (ready && becameVisible) {
      acknowledgeActivityOnView();
    }
    if (autoFocus && ready && isVisible && shouldAutoFocusTerminal()) {
      term?.focus();
    }

    wasTabVisibleRef.current = isVisible;
  }, [acknowledgeActivityOnView, autoFocus, fitAndResize, isVisible, ready]);

  const terminal = !isTauri() ? null : (
    <div
      ref={containerRef}
      className="flowstate-terminal-container flowstate-terminal-host flowstate-xterm-container h-full min-h-0 w-full min-w-0"
    />
  );

  return { terminal, ready, error };
}
