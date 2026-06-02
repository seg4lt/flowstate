import * as React from "react";
import { Terminal as XTerm, type IDisposable } from "@xterm/xterm";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { useTheme } from "@/hooks/use-theme";
import { useFlowstateTerminalAdapter, type FlowstateTerminalAdapter } from "@/lib/terminal/terminalAdapter";
import { bindTerminalPaste, bindTerminalMetaKeys, bindTerminalTextReplacement } from "@/lib/terminal/terminalClipboard";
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
  /** Disable backend attachment for restored `term_…` UI ids after restart. */
  attachToBackendTerminal?: boolean;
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
  adapterRef: React.MutableRefObject<FlowstateTerminalAdapter | null>;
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

function xtermCellSize(term: XTerm): { width: number; height: number } | null {
  const core = (term as unknown as {
    _core?: {
      _renderService?: {
        dimensions?: {
          css?: { cell?: { width?: number; height?: number } };
        };
      };
    };
  })._core;
  const cell = core?._renderService?.dimensions?.css?.cell;
  if (cell?.width && cell.height && cell.width > 0 && cell.height > 0) {
    return { width: cell.width, height: cell.height };
  }

  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen || term.cols <= 0 || term.rows <= 0) return null;
  const rect = screen.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return { width: rect.width / term.cols, height: rect.height / term.rows };
}

function xtermCore(term: XTerm): {
  scrollToBottom?: (disableSmoothScroll?: boolean) => void;
  _charSizeService?: { measure: () => void };
  _renderService?: {
    handleCharSizeChanged?: () => void;
    handleResize?: (cols: number, rows: number) => void;
  };
} | null {
  return (term as unknown as { _core?: object })._core ?? null;
}

function forceXtermCharMeasure(term: XTerm): void {
  const core = xtermCore(term);
  core?._charSizeService?.measure();
  core?._renderService?.handleCharSizeChanged?.();
  core?._renderService?.handleResize?.(term.cols, term.rows);
}

function forceXtermScrollToBottom(term: XTerm): void {
  const core = xtermCore(term);
  if (core?.scrollToBottom) {
    core.scrollToBottom(true);
  } else {
    term.scrollToBottom();
  }
}

function visibleContentSize(element: HTMLElement): {
  width: number;
  height: number;
} {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const paddingX =
    (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const paddingY =
    (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const borderX =
    (parseFloat(style.borderLeftWidth) || 0) +
    (parseFloat(style.borderRightWidth) || 0);
  const borderY =
    (parseFloat(style.borderTopWidth) || 0) +
    (parseFloat(style.borderBottomWidth) || 0);
  return {
    width: Math.max(0, rect.width - paddingX - borderX),
    height: Math.max(0, rect.height - paddingY - borderY),
  };
}

function fitXtermToContainer(term: XTerm, container: HTMLElement): void {
  const cell = xtermCellSize(term);
  if (!cell) return;

  // xterm rounds canvas dimensions to device pixels. A tiny gutter prevents
  // allocating a row/column that renders just outside the clipped host.
  const gutterPx = 2;
  const { width, height } = visibleContentSize(container);
  const cols = Math.max(2, Math.floor((width - gutterPx) / cell.width));
  const rows = Math.max(1, Math.floor((height - gutterPx) / cell.height));
  if (term.cols !== cols || term.rows !== rows) {
    term.resize(cols, rows);
    forceXtermCharMeasure(term);
  }
}

export function useXtermTerminal({
  tabId,
  attachToBackendTerminal = true,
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
  const initialThemeRef = React.useRef(resolvedTheme);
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

  const scrollToBottomAndFollow = React.useCallback((term: XTerm) => {
    forceXtermScrollToBottom(term);
  }, []);

  const markLoadingAfterSubmittedInput = React.useCallback((data: string) => {
    if (!/[\r\n]/.test(data)) return;
    const hasPendingAttention =
      activityStatusRef.current === "needs_attention" ||
      pendingAttentionRef.current;
    if (!hasPendingAttention) return;
    userRespondedRef.current = true;
    applyActivityStatus("loading");
    const term = termRef.current;
    if (term) {
      scrollToBottomAndFollow(term);
    }
  }, [applyActivityStatus, scrollToBottomAndFollow]);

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

  const attachTerminalId = attachToBackendTerminal
    ? backendTerminalId(tabId)
    : undefined;
  const write = React.useCallback((data: string | Uint8Array) => {
    const term = termRef.current;
    if (!term) return;
    // xterm tracks scroll lock via bufferService.isUserScrolling (set when the
    // user scrolls up). Do not force scroll-to-bottom here — that overrides
    // the lock and causes the viewport to bounce back on every PTY chunk.
    term.write(data);
  }, []);
  const { onReady, onData, onBinary, onResize, adapterRef } =
    useFlowstateTerminalAdapter(write, {
      cwd,
      attachTerminalId,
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
    const container = containerRef.current;
    if (!term || !container) return;
    if (container.getBoundingClientRect().width < 1) return;
    forceXtermCharMeasure(term);
    fitXtermToContainer(term, container);
    onResize(term.cols, term.rows);
  }, [onResize]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || !isTauri()) return;

    let disposed = false;
    const disposables: IDisposable[] = [];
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
      // Cursor Agent paints its composer with a truecolor dark background
      // but leaves the foreground at the terminal default. In light mode that
      // makes input text nearly black on black; let xterm repair only cells
      // whose foreground/background contrast is too low.
      minimumContrastRatio: 4.5,
      fontFamily:
        '"Flowstate Cascadia Mono NF", "Cascadia Mono NF", "Cascadia Mono", "Cascadia Code", monospace',
      theme: xtermTheme(initialThemeRef.current),
    });

    termRef.current = term;
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = "11";
    term.loadAddon(new WebLinksAddon());

    disposables.push(term.onData(onData));
    disposables.push(term.onBinary(onBinary));
    disposables.push(term.onResize(({ cols, rows }) => onResize(cols, rows)));
    disposables.push(term.onTitleChange((title) => onTitleChangeRef.current(title)));

    term.open(container);
    const webgl = new WebglAddon();
    term.loadAddon(webgl);

    fitAndResize();
    void document.fonts?.ready.then(() => {
      if (disposed) return;
      forceXtermCharMeasure(term);
      fitAndResize();
      term.refresh(0, term.rows - 1);
    });
    void onReady({
      element: term.element ?? container,
      cols: term.cols,
      rows: term.rows,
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
      getContainer: () => containerRef.current,
    });

    const unbindMetaKeys = bindTerminalMetaKeys({
      getContainer: () => containerRef.current,
      writeData: (data) => adapterRef.current?.handleData(data),
    });

    const unbindTextReplacement = bindTerminalTextReplacement({
      getContainer: () => containerRef.current,
      writeData: (data) => adapterRef.current?.handleData(data),
    });

    return () => {
      disposed = true;
      unbindPaste();
      unbindMetaKeys();
      unbindTextReplacement();
      for (const disposable of disposables) {
        disposable.dispose();
      }
      term.dispose();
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

    if (becameVisible && term) {
      fitAndResize();
      scrollToBottomAndFollow(term);
      term.refresh(0, term.rows - 1);
    }

    if (ready && becameVisible) {
      acknowledgeActivityOnView();
    }
    if (autoFocus && ready && isVisible && shouldAutoFocusTerminal()) {
      term?.focus();
    }

    wasTabVisibleRef.current = isVisible;
  }, [
    acknowledgeActivityOnView,
    autoFocus,
    fitAndResize,
    isVisible,
    ready,
    scrollToBottomAndFollow,
  ]);

  const terminal = !isTauri() ? null : (
    <div
      ref={containerRef}
      className="flowstate-terminal-container flowstate-terminal-host flowstate-xterm-container h-full min-h-0 w-full min-w-0"
    />
  );

  return { terminal, ready, error, adapterRef };
}
