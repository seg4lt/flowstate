import * as React from "react";
import { Terminal, useTerminal } from "@wterm/react";
import type { WTerm } from "@wterm/dom";
import { useTheme } from "@/hooks/use-theme";
import {
  measureTerminalGrid,
  prepareTerminalElement,
  resetTerminalViewportScroll,
  rowsAfterViewportOverflowCheck,
  type TerminalDimensions,
} from "@/lib/terminal/resizeSync";
import {
  captureTerminalScroll,
  restoreTerminalScroll,
} from "@/lib/terminal/terminalScroll";
import { useFlowstateTerminalAdapter } from "@/lib/terminal/terminalAdapter";
import { patchWTermClipboard } from "@/lib/terminal/terminalClipboard";
import { shouldAutoFocusTerminal } from "@/lib/terminal-focus";
import { toast } from "@/hooks/use-toast";
import {
  activityToNotification,
  applyOscEventsInOrder,
  clearActivityOnView,
  type TerminalActivityStatus,
} from "@/lib/terminal/terminal-activity";
import {
  bindWTermScrollGuard,
  bindWTermWheelScroll,
  measureRowHeight,
  stickWTermToBottom,
} from "@/lib/wterm-dom-patches";

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface UseWTermTerminalOptions {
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

export interface UseWTermTerminalResult {
  terminal: React.ReactNode;
  ready: boolean;
  error: string | null;
}

function backendTerminalId(tabId?: string): string | undefined {
  return tabId?.startsWith("term_") ? tabId : undefined;
}

export function useWTermTerminal({
  tabId,
  cwd,
  isVisible,
  autoFocus = true,
  onTitleChange,
  onExit,
  onPtyIdChange,
  onNotificationChange,
}: UseWTermTerminalOptions): UseWTermTerminalResult {
  const [ready, setReady] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [grid, setGrid] = React.useState({ cols: 80, rows: 24 });
  const { resolvedTheme } = useTheme();
  const { ref, write, focus, resize } = useTerminal();

  const containerRef = React.useRef<HTMLDivElement>(null);
  const onTitleChangeRef = React.useRef(onTitleChange);
  const onExitRef = React.useRef(onExit);
  const onNotificationChangeRef = React.useRef(onNotificationChange);
  const isVisibleRef = React.useRef(isVisible);
  const savedScrollTopRef = React.useRef(0);
  const wasTabVisibleRef = React.useRef(isVisible);
  const rowHeightRef = React.useRef(17);
  const unbindScrollRef = React.useRef<(() => void) | null>(null);
  const unbindWheelRef = React.useRef<(() => void) | null>(null);
  const unbindPasteRef = React.useRef<(() => void) | null>(null);
  const activityStatusRef = React.useRef<TerminalActivityStatus>("idle");
  /** True after OSC set needs_attention — survives tab focus so answer → loading works. */
  const pendingAttentionRef = React.useRef(false);
  /** True after the user submits an answer (Enter) — gates agent output → loading. */
  const userRespondedRef = React.useRef(false);
  isVisibleRef.current = isVisible;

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
    const wt = ref.current?.instance;
    if (wt) {
      stickWTermToBottom(wt);
    }
  }, [applyActivityStatus, ref]);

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

  React.useEffect(() => {
    onTitleChangeRef.current = onTitleChange;
  }, [onTitleChange]);
  React.useEffect(() => {
    onExitRef.current = onExit;
  }, [onExit]);
  React.useEffect(() => {
    onNotificationChangeRef.current = onNotificationChange;
  }, [onNotificationChange]);
  React.useEffect(() => {
    isVisibleRef.current = isVisible;
  }, [isVisible]);

  const applyGridResize = React.useCallback(
    (wt: WTerm): TerminalDimensions | null => {
      const container = containerRef.current;
      if (!container) return null;

      const measured = measureTerminalGrid(container, wt.element, {
        cols: wt.cols,
        rows: wt.rows,
      });
      if (!measured) return null;

      const cols = measured.cols;
      const rows = measured.rows;

      if (cols !== wt.cols || rows !== wt.rows) {
        resize(cols, rows);
        setGrid({ cols, rows });
      }
      resetTerminalViewportScroll(wt.element);
      return { cols, rows, pixelWidth: measured.pixelWidth, pixelHeight: measured.pixelHeight };
    },
    [resize],
  );

  const attachTerminalId = backendTerminalId(tabId);
  const { onReady, onData, onResize: ptyResize, onTitle, adapterRef } =
    useFlowstateTerminalAdapter(write, {
      cwd,
      attachTerminalId,
      getMeasureContainer: () => containerRef.current,
      onExit: () => onExitRef.current(),
      onPtyIdChange,
      onTitle: (title) => onTitleChangeRef.current(title),
      onOscEvents: (events) => {
        const next = applyOscEventsInOrder(
          events,
          activityStatusRef.current,
        );
        applyActivityStatus(next);
        const attention = [...events].reverse().find(
          (event) =>
            event.type === "notify" || event.type === "bell",
        );
        const needsAttention =
          next === "needs_attention" || next === "error";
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

  const onResize = React.useCallback(
    (cols: number, rows: number) => {
      const el = ref.current?.instance?.element;
      let fittedRows = rows;
      if (el) {
        fittedRows = rowsAfterViewportOverflowCheck(el, rows);
        if (fittedRows !== rows) {
          resize(cols, fittedRows);
          setGrid({ cols, rows: fittedRows });
        }
        resetTerminalViewportScroll(el);
      }
      ptyResize(cols, fittedRows);
    },
    [ptyResize, resize, ref],
  );

  const syncContainerSize = React.useCallback(() => {
    const wt = ref.current?.instance;
    if (!wt?.element) return;

    const runFitPass = () => {
      const inst = ref.current?.instance;
      if (!inst?.element) return;
      const measured = applyGridResize(inst);
      if (measured) {
        onResize(measured.cols, measured.rows);
      }
      rowHeightRef.current = measureRowHeight(inst.element);
    };

    runFitPass();
    // After paint: only correct if the last line still clips the bottom.
    requestAnimationFrame(() => {
      const inst = ref.current?.instance;
      if (!inst?.element) return;
      const corrected = rowsAfterViewportOverflowCheck(inst.element, inst.rows);
      if (corrected !== inst.rows) {
        resize(inst.cols, corrected);
        setGrid({ cols: inst.cols, rows: corrected });
        onResize(inst.cols, corrected);
      }
      resetTerminalViewportScroll(inst.element);
    });
  }, [applyGridResize, onResize, ref, resize]);

  const handleReady = React.useCallback(
    async (wt: WTerm) => {
      const element = wt.element;
      prepareTerminalElement(element);

      // Size to the dock pane *before* opening the PTY (wterm element is only as wide as its col count).
      const initialMeasured = applyGridResize(wt);
      if (initialMeasured) {
        onResize(initialMeasured.cols, initialMeasured.rows);
      }

      await onReady({
        element: wt.element,
        cols: wt.cols,
        rows: wt.rows,
        measureResize: false,
      });

      unbindPasteRef.current?.();
      unbindPasteRef.current = patchWTermClipboard(wt, {
        getBracketedPaste: () => ref.current?.instance?.bridge?.bracketedPaste() ?? false,
        paste: async (bracketed, options) => {
          await adapterRef.current?.pasteFromClipboard(bracketed, options);
        },
      });
      rowHeightRef.current = measureRowHeight(element);
      unbindScrollRef.current?.();
      unbindWheelRef.current?.();
      unbindScrollRef.current = bindWTermScrollGuard(wt, element);
      unbindWheelRef.current = bindWTermWheelScroll(wt, element, () => rowHeightRef.current);

      const readyMeasured = applyGridResize(wt);
      if (readyMeasured) {
        onResize(readyMeasured.cols, readyMeasured.rows);
      }

      element.classList.toggle("theme-light", resolvedTheme === "light");
      setReady(true);
      // Clear the initial "loading" store notification set at tab creation.
      applyActivityStatus("idle");
      if (autoFocus && isVisibleRef.current && shouldAutoFocusTerminal()) {
        focus();
      }
    },
    [applyActivityStatus, applyGridResize, autoFocus, focus, onReady, onResize, resolvedTheme],
  );

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || !ready) return;

    const wt = ref.current?.instance;
    wt?.element.classList.toggle("theme-light", resolvedTheme === "light");

    const observer = new ResizeObserver(() => {
      syncContainerSize();
    });
    observer.observe(container);
    syncContainerSize();
    return () => observer.disconnect();
  }, [ready, ref, resolvedTheme, syncContainerSize]);

  React.useEffect(() => {
    const element = ref.current?.instance?.element;
    const wasVisible = wasTabVisibleRef.current;
    const becameVisible = isVisible && !wasVisible;

    if (element) {
      if (!isVisible && wasVisible) {
        savedScrollTopRef.current = captureTerminalScroll(element);
      }
      if (becameVisible) {
        restoreTerminalScroll(element, savedScrollTopRef.current);
        syncContainerSize();
      }
    }

    if (ready && becameVisible) {
      acknowledgeActivityOnView();
    }
    if (autoFocus && ready && isVisible && shouldAutoFocusTerminal()) {
      focus();
    }

    wasTabVisibleRef.current = isVisible;
  }, [acknowledgeActivityOnView, autoFocus, focus, isVisible, ready, ref, syncContainerSize]);

  React.useEffect(() => {
    return () => {
      unbindPasteRef.current?.();
      unbindPasteRef.current = null;
      unbindScrollRef.current?.();
      unbindWheelRef.current?.();
      unbindScrollRef.current = null;
      unbindWheelRef.current = null;
    };
  }, [ref]);

  const terminal = !isTauri() ? null : (
    <div
      ref={containerRef}
      className="flowstate-terminal-container h-full min-h-0 w-full min-w-0"
    >
      <Terminal
        ref={ref as React.Ref<import("@wterm/react").TerminalHandle>}
        cols={grid.cols}
        rows={grid.rows}
        theme={resolvedTheme === "light" ? "light" : undefined}
        className="flowstate-terminal-host h-full min-h-0 w-full outline-none"
        autoResize={false}
        cursorBlink
        onReady={handleReady}
        onData={onData}
        onResize={onResize}
        onTitle={onTitle}
        style={{ height: "100%" }}
      />
    </div>
  );

  return { terminal, ready, error };
}
