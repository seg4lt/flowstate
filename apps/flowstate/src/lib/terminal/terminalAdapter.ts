import { useCallback, useEffect, useRef } from "react";
import {
  killPty,
  openPty,
  pastePty,
  resizePty,
  writePty,
  type PtyId,
} from "@/lib/api/pty";
import { buildPasteChunks } from "@/lib/terminal/pasteInput";
import { readClipboardText } from "@/lib/terminal/terminalClipboard";
import {
  TerminalOscParser,
  type TerminalOscEvent,
} from "@/lib/terminal/terminal-osc";
import { chunkHasActivityOsc } from "@/lib/terminal/terminal-activity";
import {
  measureTerminalDimensions,
  measureTerminalGrid,
  ResizeDebouncer,
  type ResizeRequest,
} from "@/lib/terminal/resizeSync";

export function resolvePasteOutcome(
  outcome: "text" | "forward_ctrl_v" | "empty",
  forwardCtrlVOnImageOnly: boolean,
): "handled" | "forward_ctrl_v" | "empty" {
  if (outcome === "text") {
    return "handled";
  }
  if (outcome === "forward_ctrl_v") {
    return forwardCtrlVOnImageOnly ? "forward_ctrl_v" : "empty";
  }
  return "empty";
}

export type TerminalWrite = (data: string | Uint8Array) => void;

export interface TerminalRendererHandle {
  element: HTMLElement;
  cols: number;
  rows: number;
  /** xterm's FitAddon already owns geometry; WTerm still needs DOM probing. */
  measureResize?: boolean;
}

export interface FlowstateTerminalAdapterOptions {
  cwd: string;
  /** When set, attach the UI stream to this backend terminal instead of spawning a new PTY. */
  attachTerminalId?: string;
  write: TerminalWrite;
  /** Parent pane — used to measure cols/rows (full width), not the wterm grid width. */
  getMeasureContainer?: () => HTMLElement | null;
  onExit: () => void;
  onPtyIdChange?: (ptyId: PtyId | null) => void;
  onUnread?: () => void;
  onTitle?: (title: string) => void;
  onOscEvents?: (events: TerminalOscEvent[]) => void;
  onVisibleTextOutput?: () => void;
  onUserInput?: (data: string) => void;
  onError?: (error: unknown) => void;
}

export class FlowstateTerminalAdapter {
  private readonly cwd: string;
  private readonly attachTerminalId?: string;
  private readonly write: TerminalWrite;
  private readonly getMeasureContainer?: () => HTMLElement | null;
  private readonly onExit: () => void;
  private readonly onPtyIdChange?: (ptyId: PtyId | null) => void;
  private readonly onUnread?: () => void;
  private readonly onTitle?: (title: string) => void;
  private readonly onOscEvents?: (events: TerminalOscEvent[]) => void;
  private readonly onVisibleTextOutput?: () => void;
  private readonly onUserInput?: (data: string) => void;
  private readonly onError?: (error: unknown) => void;
  private readonly oscParser = new TerminalOscParser();
  private readonly resizeDebouncer = new ResizeDebouncer();
  private ptyId: PtyId | null = null;
  private terminal: TerminalRendererHandle | null = null;
  private pendingResize: ResizeRequest | null = null;
  private lifecycleGeneration = 0;

  constructor(options: FlowstateTerminalAdapterOptions) {
    this.cwd = options.cwd;
    this.attachTerminalId = options.attachTerminalId;
    this.write = options.write;
    this.getMeasureContainer = options.getMeasureContainer;
    this.onExit = options.onExit;
    this.onPtyIdChange = options.onPtyIdChange;
    this.onUnread = options.onUnread;
    this.onTitle = options.onTitle;
    this.onOscEvents = options.onOscEvents;
    this.onVisibleTextOutput = options.onVisibleTextOutput;
    this.onUserInput = options.onUserInput;
    this.onError = options.onError;
  }

  get activePtyId(): PtyId | null {
    return this.ptyId;
  }

  async handleReady(terminal: TerminalRendererHandle): Promise<void> {
    this.terminal = terminal;
    if (this.ptyId != null) {
      return;
    }

    const readyGeneration = this.lifecycleGeneration;

    try {
      const container = this.getMeasureContainer?.() ?? null;
      const rect = terminal.element.getBoundingClientRect();
      const measured =
        terminal.measureResize !== false && container != null
          ? (measureTerminalGrid(container, terminal.element, {
              cols: terminal.cols,
              rows: terminal.rows,
            }) ??
            measureTerminalDimensions(terminal.element, {
              cols: terminal.cols,
              rows: terminal.rows,
            }))
          : terminal.measureResize !== false
            ? measureTerminalDimensions(terminal.element, {
                cols: terminal.cols,
                rows: terminal.rows,
              })
            : {
                cols: terminal.cols,
                rows: terminal.rows,
                pixelWidth: Math.floor(rect.width),
                pixelHeight: Math.floor(rect.height),
              };
      const createSize: ResizeRequest = {
        cols: measured.cols,
        rows: measured.rows,
        pixelWidth: measured.pixelWidth,
        pixelHeight: measured.pixelHeight,
      };

      const ptyId = await openPty({
        cols: createSize.cols,
        rows: createSize.rows,
        cwd: this.cwd.trim() || undefined,
        terminalId: this.attachTerminalId,
        onData: (bytes) => {
          if (readyGeneration !== this.lifecycleGeneration) {
            return;
          }
          if (this.ptyId !== ptyId) {
            return;
          }
          const { output, events } = this.oscParser.feed(new Uint8Array(bytes));
          this.dispatchOscEvents(events);
          if (output.length > 0) {
            this.write(output);
            this.onVisibleTextOutput?.();
            if (!chunkHasActivityOsc(events)) {
              this.onUnread?.();
            }
          }
        },
        onExit: () => {
          if (this.ptyId !== ptyId) {
            return;
          }
          this.ptyId = null;
          this.onPtyIdChange?.(null);
          this.onExit();
        },
      });

      if (readyGeneration !== this.lifecycleGeneration) {
        await killPty(ptyId);
        return;
      }

      this.ptyId = ptyId;
      this.onPtyIdChange?.(ptyId);
      this.resizeDebouncer.markApplied(createSize);

      const followUp = this.pendingResize ?? createSize;
      this.pendingResize = null;

      if (
        followUp.cols !== createSize.cols ||
        followUp.rows !== createSize.rows
      ) {
        await this.applyResize(followUp);
      }
    } catch (error) {
      if (readyGeneration !== this.lifecycleGeneration) {
        return;
      }
      this.reportError("Failed to create PTY session", error);
    }
  }

  handleData(data: string): void {
    const id = this.ptyId;
    if (id == null) {
      return;
    }
    this.onUserInput?.(data);
    void writePty(id, new TextEncoder().encode(data));
  }

  handleBinary(data: string): void {
    const id = this.ptyId;
    if (id == null) {
      return;
    }
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      bytes[i] = data.charCodeAt(i) & 0xff;
    }
    this.onUserInput?.(data);
    void writePty(id, bytes);
  }

  async handlePaste(text: string, bracketed = false): Promise<void> {
    const id = this.ptyId;
    if (id == null || !text) {
      return;
    }

    const sessionId = id;
    const chunks = buildPasteChunks(text, bracketed);

    try {
      for (const chunk of chunks) {
        if (this.ptyId !== sessionId) {
          return;
        }
        this.onUserInput?.(chunk);
        await writePty(sessionId, new TextEncoder().encode(chunk));
      }
    } catch (error) {
      this.reportError("Failed to paste into PTY", error);
    }
  }

  /** Cmd/Ctrl+V in the integrated terminal — OS clipboard → PTY. */
  async pasteFromClipboard(
    bracketed = false,
    options: { forwardCtrlVOnImageOnly?: boolean } = {},
  ): Promise<boolean> {
    const id = this.ptyId;
    if (id == null) {
      return false;
    }

    try {
      const action = resolvePasteOutcome(
        await pastePty(id, bracketed),
        options.forwardCtrlVOnImageOnly ?? false,
      );
      if (action === "handled") {
        return true;
      }
      if (action === "forward_ctrl_v") {
        this.onUserInput?.("\x16");
        await writePty(id, new Uint8Array([0x16]));
        return true;
      }
      return false;
    } catch (error) {
      console.warn("[terminal] native paste failed, trying web clipboard", error);
    }

    const text = await readClipboardText();
    if (!text) {
      return false;
    }

    await this.handlePaste(text, bracketed);
    return true;
  }

  handleResize(cols: number, rows: number): void {
    const element = this.terminal?.element;
    const container = this.getMeasureContainer?.() ?? null;
    const rect = element?.getBoundingClientRect();

    // WTerm: the React hook already ran measureTerminalGrid + viewport fitting.
    // Re-measuring here over-estimates rows and clips the last line on the PTY.
    const request: ResizeRequest =
      this.terminal?.measureResize === false
        ? {
            cols,
            rows,
            pixelWidth: rect ? Math.floor(rect.width) : 0,
            pixelHeight: element?.clientHeight ?? (rect ? Math.floor(rect.height) : 0),
          }
        : (() => {
            const measured =
              element && container
                ? (measureTerminalGrid(container, element, { cols, rows }) ??
                  measureTerminalDimensions(element, { cols, rows }))
                : element
                  ? measureTerminalDimensions(element, { cols, rows })
                  : {
                      cols,
                      rows,
                      pixelWidth: rect ? Math.floor(rect.width) : 0,
                      pixelHeight: rect ? Math.floor(rect.height) : 0,
                    };
            return {
              cols: measured.cols,
              rows: measured.rows,
              pixelWidth: measured.pixelWidth,
              pixelHeight: measured.pixelHeight,
            };
          })();

    if (this.ptyId == null) {
      this.pendingResize = request;
      return;
    }

    this.resizeDebouncer.schedule(request, (next) => {
      void this.applyResize(next);
    });
  }

  handleTitle(title: string): void {
    const trimmed = title.trim();
    if (trimmed) {
      this.onTitle?.(trimmed);
    }
  }

  private dispatchOscEvents(events: TerminalOscEvent[]): void {
    const activityEvents: TerminalOscEvent[] = [];
    for (const event of events) {
      if (event.type === "tab_title") {
        this.handleTitle(event.title);
      } else {
        activityEvents.push(event);
      }
    }
    if (activityEvents.length > 0) {
      this.onOscEvents?.(activityEvents);
    }
  }

  async destroy(): Promise<void> {
    this.lifecycleGeneration += 1;
    const id = this.ptyId;
    this.ptyId = null;
    this.onPtyIdChange?.(null);
    this.terminal = null;
    this.pendingResize = null;
    this.resizeDebouncer.clear();

    if (id != null) {
      await killPty(id).catch(() => {});
    }
  }

  private async applyResize(request: ResizeRequest): Promise<void> {
    const id = this.ptyId;
    if (id == null) {
      this.pendingResize = request;
      return;
    }

    try {
      await resizePty(id, request.cols, request.rows);
      this.resizeDebouncer.markApplied(request);
    } catch (error) {
      this.reportError("Failed to resize PTY session", error);
    }
  }

  private reportError(context: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[terminal] ${context}`, error);
    this.write(`\r\n\x1b[31m${context}: ${message}\x1b[0m\r\n`);
    this.onError?.(error);
  }
}

export function useFlowstateTerminalAdapter(
  write: TerminalWrite,
  options: {
    cwd: string;
    attachTerminalId?: string;
    getMeasureContainer?: () => HTMLElement | null;
    onExit: () => void;
    onPtyIdChange?: (ptyId: PtyId | null) => void;
    onUnread?: () => void;
    onTitle?: (title: string) => void;
    onOscEvents?: (events: TerminalOscEvent[]) => void;
    onVisibleTextOutput?: () => void;
    onUserInput?: (data: string) => void;
    onError?: (error: unknown) => void;
  },
) {
  const adapterRef = useRef<FlowstateTerminalAdapter | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    let writesEnabled = true;
    const adapter = new FlowstateTerminalAdapter({
      cwd: optionsRef.current.cwd,
      attachTerminalId: optionsRef.current.attachTerminalId,
      getMeasureContainer: () => optionsRef.current.getMeasureContainer?.() ?? null,
      write: (data) => {
        if (writesEnabled) {
          write(data);
        }
      },
      onExit: () => optionsRef.current.onExit(),
      onPtyIdChange: (ptyId) => optionsRef.current.onPtyIdChange?.(ptyId),
      onUnread: () => optionsRef.current.onUnread?.(),
      onTitle: (title) => optionsRef.current.onTitle?.(title),
      onOscEvents: (events) => optionsRef.current.onOscEvents?.(events),
      onVisibleTextOutput: () => optionsRef.current.onVisibleTextOutput?.(),
      onUserInput: (data) => optionsRef.current.onUserInput?.(data),
      onError: (error) => optionsRef.current.onError?.(error),
    });
    adapterRef.current = adapter;

    return () => {
      writesEnabled = false;
      void adapter.destroy();
      adapterRef.current = null;
    };
  }, [write, options.cwd, options.attachTerminalId]);

  const onReady = useCallback((terminal: TerminalRendererHandle) => {
    return adapterRef.current?.handleReady(terminal) ?? Promise.resolve();
  }, []);

  const onData = useCallback((data: string) => {
    adapterRef.current?.handleData(data);
  }, []);

  const onBinary = useCallback((data: string) => {
    adapterRef.current?.handleBinary(data);
  }, []);

  const onResize = useCallback((cols: number, rows: number) => {
    adapterRef.current?.handleResize(cols, rows);
  }, []);

  const onTitle = useCallback((title: string) => {
    adapterRef.current?.handleTitle(title);
  }, []);

  return { onReady, onData, onBinary, onResize, onTitle, adapterRef };
}
