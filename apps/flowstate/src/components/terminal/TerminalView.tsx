import * as React from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Archive,
  Check,
  ChevronDown,
  Code,
  Compass,
  Copy,
  Diff,
  ExternalLink,
  FolderOpen,
  Pin,
  PinOff,
  SquareTerminal,
  Terminal,
  X,
} from "lucide-react";
import { useTerminal, NO_PROJECT_KEY } from "@/stores/terminal-store";
import { useApp } from "@/stores/app-store";
import { SidebarTrigger, useSidebar } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import {
  PanelDragHandle,
  PANEL_RESIZE_HANDLE_WIDTH_PX,
} from "@/components/ui/panel-drag-handle";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  DiffPanelHost,
  type DiffPanelHostApi,
  DIFF_MIN_WIDTH,
  DIFF_WIDTH_KEY,
} from "@/components/chat/diff-panel-host";
import { CodeView, type SearchMode } from "@/components/code/code-view";
import { cn } from "@/lib/utils";
import { gitRootQueryOptions } from "@/lib/queries";
import {
  TOGGLE_CODE_VIEW_EVENT,
  TOGGLE_DIFF_EVENT,
  OPEN_CODE_VIEW_EVENT,
  LAUNCH_DEFAULT_EDITOR_EVENT,
  OPEN_EDITOR_PICKER_EVENT,
} from "@/lib/keyboard";
import {
  isMacOS,
  isPopoutWindow,
  popoutTerminalThread,
  readPopoutPinPref,
  setPopoutPinned,
  POPOUT_PIN_CHANGED_EVENT,
} from "@/lib/popout";
import { toast } from "@/hooks/use-toast";
import { openInEditor } from "@/lib/api";
import {
  loadDefaultEditorId,
  saveDefaultEditorId,
  useEditorChoices,
  type EditorChoice,
} from "@/lib/editor-commands";
import { readPtyTranscript } from "@/lib/api/pty";
import type { AggregatedFileDiff } from "@/lib/git-diff-stream";
import { useCopy } from "@/hooks/use-copy";
import { TerminalReviewCommentsBar } from "./terminal-review-comments";
import { terminalThreadToMarkdown } from "@/lib/terminal-archive";

interface TerminalViewProps {
  terminalId: string;
}

const CODE_VIEW_WIDTH_KEY = "flowstate:code-view-width";
const CODE_VIEW_MIN_WIDTH = 480;
const CODE_VIEW_DEFAULT_WIDTH = 720;
const TERMINAL_PANEL_MIN_REMAINING_WIDTH = 240;

const terminalDiffOpen = new Map<string, boolean>();
const terminalCodeViewOpen = new Map<string, boolean>();

function readStoredPanelWidth(
  key: string,
  minWidth: number,
  defaultWidth: number,
): number {
  try {
    const saved = window.localStorage.getItem(key);
    if (saved) {
      const parsed = Number.parseInt(saved, 10);
      if (Number.isFinite(parsed) && parsed >= minWidth) {
        return parsed;
      }
    }
  } catch {
    /* storage may be unavailable */
  }
  return defaultWidth;
}

function sumDiffStats(diffs: AggregatedFileDiff[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const diff of diffs) {
    additions += diff.additions;
    deletions += diff.deletions;
  }
  return { additions, deletions };
}

function compactPath(path: string | null | undefined): string | null {
  const trimmed = path?.trim();
  if (!trimmed) return null;
  const homeMatch = trimmed.match(/^\/Users\/([^/]+)(\/.*)?$/);
  if (homeMatch) return `~${homeMatch[2] ?? ""}`;
  return trimmed;
}

export function TerminalView({ terminalId }: TerminalViewProps) {
  const { state: appState } = useApp();
  const { state, dispatch } = useTerminal();
  const navigate = useNavigate();
  const { state: sidebarState } = useSidebar();
  const headerRef = React.useRef<HTMLElement | null>(null);
  const splitContainerRef = React.useRef<HTMLDivElement | null>(null);
  const diffPanelRef = React.useRef<DiffPanelHostApi | null>(null);
  const inPopout = React.useMemo(() => isPopoutWindow(), []);
  const copy = useCopy();
  const showMacTrafficSpacer =
    isMacOS() && (inPopout || sidebarState === "collapsed");
  const [copyingTranscript, setCopyingTranscript] = React.useState(false);
  const [archivingTerminal, setArchivingTerminal] = React.useState(false);

  const [pinned, setPinned] = React.useState<boolean>(() =>
    readPopoutPinPref(),
  );
  React.useEffect(() => {
    function onPinChanged(e: Event) {
      const detail = (e as CustomEvent<{ enabled: boolean }>).detail;
      setPinned(
        detail && typeof detail.enabled === "boolean"
          ? detail.enabled
          : readPopoutPinPref(),
      );
    }
    window.addEventListener(POPOUT_PIN_CHANGED_EVENT, onPinChanged);
    return () =>
      window.removeEventListener(POPOUT_PIN_CHANGED_EVENT, onPinChanged);
  }, []);

  const handleTogglePin = React.useCallback(async () => {
    const next = !pinned;
    setPinned(next);
    try {
      await setPopoutPinned(next);
    } catch {
      setPinned(pinned);
    }
  }, [pinned]);

  const handlePopout = React.useCallback(async () => {
    try {
      await popoutTerminalThread(terminalId);
    } catch (err) {
      toast({
        description: `Could not pop out terminal: ${String(err)}`,
        duration: 4000,
      });
    }
  }, [terminalId]);

  const thread = state.terminalThreads.find((t) => t.id === terminalId);

  const handleCopyTranscript = React.useCallback(async () => {
    if (!thread) {
      toast({ description: "Terminal not found.", duration: 3000 });
      return;
    }
    const ptyId =
      thread.ptyId ?? (thread.id.startsWith("term_") ? thread.id : null);
    if (!ptyId) {
      toast({ description: "Terminal is still starting.", duration: 3000 });
      return;
    }
    setCopyingTranscript(true);
    try {
      const transcript = await readPtyTranscript(ptyId);
      if (!transcript) {
        toast({ description: "Terminal transcript is empty.", duration: 3000 });
        return;
      }
      await copy(transcript, "Terminal transcript copied");
    } catch (err) {
      toast({
        title: "Copy failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCopyingTranscript(false);
    }
  }, [copy, thread]);

  function handleClose() {
    dispatch({ type: "close_terminal_thread", id: terminalId });
    void navigate({ to: "/" });
  }

  async function handleArchive() {
    if (!thread || archivingTerminal) return;
    const ptyId =
      thread.ptyId ?? (thread.id.startsWith("term_") ? thread.id : null);
    setArchivingTerminal(true);
    try {
      const archivedAt = new Date().toISOString();
      const transcript = ptyId ? await readPtyTranscript(ptyId) : "";
      const archiveId = crypto.randomUUID();
      dispatch({
        type: "archive_terminal_thread",
        id: terminalId,
        archive: {
          id: archiveId,
          title: thread.title || "Terminal",
          projectKey: thread.projectKey,
          cwd: thread.cwd,
          archivedAt,
          markdown: terminalThreadToMarkdown({
            thread,
            transcript,
            archivedAt,
          }),
        },
      });
      toast({ description: "Terminal archived.", duration: 2500 });
      void navigate({
        to: "/terminal-archive/$archiveId",
        params: { archiveId },
      });
    } catch (err) {
      toast({
        title: "Archive failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setArchivingTerminal(false);
    }
  }

  const title = thread?.title ?? "Terminal";
  const cwdLabel = compactPath(thread?.cwd);

  const commentSessionId = React.useMemo(() => {
    const replaced = thread?.replacedSessionId;
    if (replaced && appState.sessions.has(replaced)) return replaced;
    return terminalId;
  }, [thread?.replacedSessionId, appState.sessions, terminalId]);

  const resolvedProjectPath = React.useMemo(() => {
    if (!thread) return null;
    if (thread.projectKey !== NO_PROJECT_KEY) {
      const project = appState.projects.find(
        (p) => p.projectId === thread.projectKey,
      );
      if (project?.path) return project.path;
    }
    return thread.cwd || null;
  }, [thread, appState.projects]);

  const gitRootQuery = useQuery(gitRootQueryOptions(resolvedProjectPath));
  const projectPath = gitRootQuery.data ?? resolvedProjectPath;

  const [diffOpen, setDiffOpen] = React.useState(
    () => terminalDiffOpen.get(terminalId) ?? false,
  );
  const [diffFullscreen, setDiffFullscreen] = React.useState(false);
  const [diffSideWidth, setDiffSideWidth] = React.useState(() =>
    readStoredPanelWidth(DIFF_WIDTH_KEY, DIFF_MIN_WIDTH, 560),
  );

  const [codeViewOpen, setCodeViewOpen] = React.useState(
    () => terminalCodeViewOpen.get(terminalId) ?? false,
  );
  const [codeViewFullscreen, setCodeViewFullscreen] = React.useState(false);
  const [codeViewWidth, setCodeViewWidth] = React.useState(() =>
    readStoredPanelWidth(
      CODE_VIEW_WIDTH_KEY,
      CODE_VIEW_MIN_WIDTH,
      CODE_VIEW_DEFAULT_WIDTH,
    ),
  );
  const [codeViewSearchRequest, setCodeViewSearchRequest] = React.useState<{
    mode: SearchMode;
  } | null>(null);
  const codeViewOpenFileTokenRef = React.useRef(0);
  const [codeViewOpenFileRequest, setCodeViewOpenFileRequest] = React.useState<{
    path: string;
    token: number;
  } | null>(null);

  const setDiffOpenPersisted = React.useCallback(
    (value: React.SetStateAction<boolean>) => {
      setDiffOpen((prev) => {
        const next = typeof value === "function" ? value(prev) : value;
        if (next) terminalDiffOpen.set(terminalId, true);
        else terminalDiffOpen.delete(terminalId);
        return next;
      });
    },
    [terminalId],
  );

  const setCodeViewOpenPersisted = React.useCallback(
    (value: React.SetStateAction<boolean>) => {
      setCodeViewOpen((prev) => {
        const next = typeof value === "function" ? value(prev) : value;
        if (next) terminalCodeViewOpen.set(terminalId, true);
        else terminalCodeViewOpen.delete(terminalId);
        return next;
      });
    },
    [terminalId],
  );

  const [headerDiffs, setHeaderDiffs] = React.useState<AggregatedFileDiff[]>(
    [],
  );

  React.useEffect(() => {
    setDiffOpen(terminalDiffOpen.get(terminalId) ?? false);
    setCodeViewOpen(terminalCodeViewOpen.get(terminalId) ?? false);
    setDiffFullscreen(false);
    setCodeViewFullscreen(false);
    setCodeViewSearchRequest(null);
    setCodeViewOpenFileRequest(null);
    setHeaderDiffs([]);
  }, [terminalId]);

  const toggleDiff = React.useCallback(() => {
    setDiffOpenPersisted((v) => {
      if (!v) {
        diffPanelRef.current?.activate();
        diffPanelRef.current?.refresh({ force: true });
        setCodeViewOpenPersisted(false);
        setCodeViewFullscreen(false);
        setCodeViewSearchRequest(null);
      } else {
        setDiffFullscreen(false);
      }
      return !v;
    });
  }, [setDiffOpenPersisted, setCodeViewOpenPersisted]);

  const toggleCodeView = React.useCallback(() => {
    setCodeViewOpenPersisted((v) => {
      if (!v) {
        setDiffOpenPersisted(false);
        setDiffFullscreen(false);
        diffPanelRef.current?.close();
        setCodeViewSearchRequest(null);
      } else {
        setCodeViewFullscreen(false);
        setCodeViewSearchRequest(null);
      }
      return !v;
    });
  }, [setCodeViewOpenPersisted, setDiffOpenPersisted]);

  const handleOpenFileFromDiff = React.useCallback(
    (path: string) => {
      setDiffOpenPersisted(false);
      setDiffFullscreen(false);
      diffPanelRef.current?.close();
      setCodeViewOpenPersisted(true);
      setCodeViewOpenFileRequest({
        path,
        token: ++codeViewOpenFileTokenRef.current,
      });
    },
    [setDiffOpenPersisted, setCodeViewOpenPersisted],
  );

  React.useEffect(() => {
    window.addEventListener(TOGGLE_DIFF_EVENT, toggleDiff);
    return () => window.removeEventListener(TOGGLE_DIFF_EVENT, toggleDiff);
  }, [toggleDiff]);

  React.useEffect(() => {
    window.addEventListener(TOGGLE_CODE_VIEW_EVENT, toggleCodeView);
    return () =>
      window.removeEventListener(TOGGLE_CODE_VIEW_EVENT, toggleCodeView);
  }, [toggleCodeView]);

  React.useEffect(() => {
    function onOpenCodeView(e: Event) {
      const detail = (e as CustomEvent<{ mode?: SearchMode }>).detail;
      const mode: SearchMode = detail?.mode ?? "files";
      setCodeViewOpenPersisted(true);
      setDiffOpenPersisted(false);
      setDiffFullscreen(false);
      diffPanelRef.current?.close();
      setCodeViewSearchRequest({ mode });
    }
    window.addEventListener(OPEN_CODE_VIEW_EVENT, onOpenCodeView);
    return () =>
      window.removeEventListener(OPEN_CODE_VIEW_EVENT, onOpenCodeView);
  }, [setCodeViewOpenPersisted, setDiffOpenPersisted]);

  React.useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || !e.shiftKey) return;
      if (codeViewOpen) {
        e.preventDefault();
        setCodeViewFullscreen((v) => !v);
      } else if (diffOpen) {
        e.preventDefault();
        setDiffFullscreen((v) => !v);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [codeViewOpen, diffOpen]);

  const sidePanelRight = React.useMemo(() => {
    if (diffFullscreen || codeViewFullscreen) return 0;
    // Include the drag handle — the PTY overlay (z-10) otherwise
    // covers the w-1 separator and blocks resize drags.
    if (diffOpen) return diffSideWidth + PANEL_RESIZE_HANDLE_WIDTH_PX;
    if (codeViewOpen) return codeViewWidth + PANEL_RESIZE_HANDLE_WIDTH_PX;
    return 0;
  }, [
    diffOpen,
    codeViewOpen,
    diffFullscreen,
    codeViewFullscreen,
    diffSideWidth,
    codeViewWidth,
  ]);

  React.useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty(
      "--terminal-thread-panel-right",
      `${sidePanelRight}px`,
    );
    document.body.classList.toggle(
      "terminal-panel-fullscreen",
      diffFullscreen || codeViewFullscreen,
    );
    return () => {
      root.style.removeProperty("--terminal-thread-panel-right");
      document.body.classList.remove("terminal-panel-fullscreen");
    };
  }, [sidePanelRight, diffFullscreen, codeViewFullscreen]);

  const { additions, deletions } = sumDiffStats(headerDiffs);
  const hasDiffChanges = headerDiffs.length > 0;

  const [editorMenuOpen, setEditorMenuOpen] = React.useState(false);
  const [defaultEditorId, setDefaultEditorId] = React.useState<string | null>(
    () => loadDefaultEditorId(),
  );
  const editorChoices = useEditorChoices();
  const defaultEditor = React.useMemo<EditorChoice | null>(() => {
    if (!defaultEditorId) return null;
    return editorChoices.find((e) => e.id === defaultEditorId) ?? null;
  }, [defaultEditorId, editorChoices]);

  const launchEditor = React.useCallback(
    async (editor: EditorChoice) => {
      if (!projectPath) {
        toast({
          description: "This terminal has no working directory to open.",
          duration: 3000,
        });
        return;
      }
      try {
        await openInEditor(editor.command, projectPath);
      } catch (err) {
        toast({
          description: `Could not launch ${editor.label}: ${String(err)}`,
          duration: 4000,
        });
      }
    },
    [projectPath],
  );

  const handlePickEditor = React.useCallback(
    (editor: EditorChoice) => {
      setDefaultEditorId(editor.id);
      saveDefaultEditorId(editor.id);
      void launchEditor(editor);
    },
    [launchEditor],
  );

  React.useEffect(() => {
    function onOpenPicker() {
      setEditorMenuOpen(true);
    }
    window.addEventListener(OPEN_EDITOR_PICKER_EVENT, onOpenPicker);
    return () =>
      window.removeEventListener(OPEN_EDITOR_PICKER_EVENT, onOpenPicker);
  }, []);

  React.useEffect(() => {
    function onLaunch() {
      if (!defaultEditor) {
        toast({
          description:
            "Pick a default editor from the Open menu first, then Cmd+O will use it.",
          duration: 4000,
        });
        return;
      }
      void launchEditor(defaultEditor);
    }
    window.addEventListener(LAUNCH_DEFAULT_EDITOR_EVENT, onLaunch);
    return () =>
      window.removeEventListener(LAUNCH_DEFAULT_EDITOR_EVENT, onLaunch);
  }, [defaultEditor, launchEditor]);

  React.useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const root = document.documentElement;

    const updateHeaderHeight = () => {
      root.style.setProperty(
        "--terminal-thread-header-height",
        `${header.getBoundingClientRect().height}px`,
      );
    };

    updateHeaderHeight();
    const observer = new ResizeObserver(updateHeaderHeight);
    observer.observe(header);
    window.addEventListener("resize", updateHeaderHeight);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updateHeaderHeight);
      root.style.removeProperty("--terminal-thread-header-height");
    };
  }, []);

  React.useEffect(() => {
    document.body.classList.add("terminal-thread-route-active");
    return () => {
      document.body.classList.remove("terminal-thread-route-active");
    };
  }, [terminalId]);

  return (
    <div className="terminal-thread-outlet flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header
        ref={headerRef}
        data-tauri-drag-region
        className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2 text-sm"
      >
        {showMacTrafficSpacer && (
          <div className="w-16 shrink-0" data-tauri-drag-region />
        )}
        {!inPopout && <SidebarTrigger />}
        <div
          data-tauri-drag-region
          className="flex min-w-0 flex-1 items-center gap-2"
        >
          <SquareTerminal
            data-tauri-drag-region
            className="ml-1 size-3.5 shrink-0 text-muted-foreground"
          />
          <span
            data-tauri-drag-region
            className="min-w-0 truncate font-medium select-none"
          >
            {title}
          </span>
          {cwdLabel && (
            <span
              data-tauri-drag-region
              className="hidden min-w-0 max-w-[45%] items-center gap-1 truncate text-xs text-muted-foreground select-none sm:inline-flex"
              title={thread?.cwd}
            >
              <FolderOpen className="h-3 w-3 shrink-0" />
              <span className="truncate">{cwdLabel}</span>
            </span>
          )}
        </div>
        <div
          className="ml-auto flex items-center gap-0.5"
          data-tauri-drag-region={false}
        >
          <Button
            variant="outline"
            size="xs"
            disabled
            title="Agent context is only available on chat threads"
          >
            <Compass className="h-3 w-3" />
          </Button>
          <Button
            variant={diffOpen ? "secondary" : "outline"}
            size="xs"
            onClick={toggleDiff}
            onMouseEnter={
              diffOpen ? undefined : () => diffPanelRef.current?.activate()
            }
            onFocus={
              diffOpen ? undefined : () => diffPanelRef.current?.activate()
            }
            disabled={!projectPath}
            aria-pressed={diffOpen}
            title={
              !projectPath
                ? "No git project path for this terminal"
                : diffOpen
                  ? "Hide diff panel"
                  : "Show git diff for this project"
            }
          >
            <Diff className="h-3 w-3" />
            {hasDiffChanges && (
              <>
                <span className="tabular-nums text-green-600 dark:text-green-400">
                  +{additions}
                </span>
                <span className="tabular-nums text-red-600 dark:text-red-400">
                  −{deletions}
                </span>
              </>
            )}
          </Button>
          <Button
            variant="secondary"
            size="icon-xs"
            aria-pressed
            title="This is the active terminal thread"
          >
            <Terminal className="h-3 w-3" />
          </Button>
          {inPopout ? (
            <Button
              variant={pinned ? "secondary" : "outline"}
              size="icon-xs"
              onClick={handleTogglePin}
              aria-pressed={pinned}
              title={
                pinned
                  ? "Unpin — window returns to normal z-order"
                  : "Pin — keep this window above other apps"
              }
            >
              {pinned ? (
                <PinOff className="h-3 w-3" />
              ) : (
                <Pin className="h-3 w-3" />
              )}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="icon-xs"
              onClick={handlePopout}
              title="Pop out this terminal into its own window"
            >
              <ExternalLink className="h-3 w-3" />
            </Button>
          )}
          <Button
            variant={codeViewOpen ? "secondary" : "outline"}
            size="icon-xs"
            onClick={toggleCodeView}
            disabled={!projectPath}
            aria-pressed={codeViewOpen}
            title={
              !projectPath
                ? "No project path for code view"
                : codeViewOpen
                  ? "Hide code view panel"
                  : "Show code view panel"
            }
          >
            <Code className="h-3 w-3" />
          </Button>
          <Button
            variant="outline"
            size="icon-xs"
            onClick={handleCopyTranscript}
            disabled={!thread || copyingTranscript}
            title="Copy terminal transcript"
            aria-label="Copy terminal transcript"
          >
            <Copy className="h-3 w-3" />
          </Button>
          <Button
            variant="outline"
            size="icon-xs"
            onClick={() => void handleArchive()}
            disabled={!thread || archivingTerminal}
            title="Archive terminal"
            aria-label="Archive terminal"
          >
            <Archive className="h-3 w-3" />
          </Button>
          <DropdownMenu open={editorMenuOpen} onOpenChange={setEditorMenuOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                title={
                  defaultEditor
                    ? `Open working directory in ${defaultEditor.label}`
                    : "Pick an editor to open this terminal's working directory"
                }
                disabled={!projectPath}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-[min(var(--radius-md),10px)] border border-border bg-background px-1.5 text-xs font-medium hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50 dark:border-input dark:bg-input/30 dark:hover:bg-input/50"
              >
                <FolderOpen className="h-3 w-3" />
                <ChevronDown className="h-3 w-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[160px]">
              {editorChoices.map((editor) => {
                const isDefault = defaultEditorId === editor.id;
                return (
                  <DropdownMenuItem
                    key={editor.id}
                    onClick={() => handlePickEditor(editor)}
                    className="flex items-center justify-between gap-2"
                  >
                    <span>{editor.label}</span>
                    {isDefault && (
                      <Check className="h-3 w-3 text-muted-foreground" />
                    )}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="outline"
            size="icon-xs"
            onClick={handleClose}
            title="Delete terminal"
            aria-label="Delete terminal"
          >
            <X className="h-3 w-3" />
          </Button>
        </div>
      </header>

      <div
        ref={splitContainerRef}
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        {/* Spacer for the PTY region — pointer-events-none so clicks reach
            TerminalThreadsHost (z-10) underneath. Without this, this flex
            child sits above the shell and eats all mouse/keyboard focus. */}
        <div
          className={cn(
            "pointer-events-none min-h-0 min-w-0 flex-1",
            (diffFullscreen || codeViewFullscreen) && "hidden",
          )}
          aria-hidden
        />

        <div
          className={cn(
            "relative flex min-h-0 shrink-0",
            diffOpen && "z-20",
          )}
        >
          <DiffPanelHost
            ref={diffPanelRef}
            sessionId={commentSessionId}
            projectPath={projectPath}
            containerRef={splitContainerRef}
            open={diffOpen}
            onOpenChange={setDiffOpenPersisted}
            fullscreen={diffFullscreen}
            onFullscreenChange={setDiffFullscreen}
            onWidthChange={setDiffSideWidth}
            onDiffsChange={setHeaderDiffs}
            minRemainingWidth={TERMINAL_PANEL_MIN_REMAINING_WIDTH}
            footer={
              <TerminalReviewCommentsBar
                sessionId={commentSessionId}
                showWhenEmpty
              />
            }
            onOpenFile={handleOpenFileFromDiff}
          />
        </div>

        {codeViewOpen && (
          <div
            className={cn(
              "relative z-20 flex min-h-0 min-w-0",
              codeViewFullscreen ? "flex-1" : "shrink-0",
            )}
          >
            {!codeViewFullscreen && (
              <PanelDragHandle
                containerRef={splitContainerRef}
                width={codeViewWidth}
                onResize={setCodeViewWidth}
                storageKey={CODE_VIEW_WIDTH_KEY}
                minWidth={CODE_VIEW_MIN_WIDTH}
                minRemainingWidth={TERMINAL_PANEL_MIN_REMAINING_WIDTH}
                ariaLabel="Resize code view panel"
              />
            )}
            <aside
              className={cn(
                "flex min-h-0 min-w-0 flex-col overflow-hidden border-l border-border bg-background",
                codeViewFullscreen ? "flex-1" : "shrink-0",
              )}
              style={codeViewFullscreen ? undefined : { width: codeViewWidth }}
            >
              <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                <CodeView
                  projectPath={projectPath ?? undefined}
                  sessionId={commentSessionId}
                  embedded
                  onClose={() => {
                    setCodeViewOpenPersisted(false);
                    setCodeViewFullscreen(false);
                    setCodeViewSearchRequest(null);
                  }}
                  isFullscreen={codeViewFullscreen}
                  onToggleFullscreen={() => setCodeViewFullscreen((v) => !v)}
                  searchRequest={codeViewSearchRequest}
                  openFileRequest={codeViewOpenFileRequest}
                />
              </div>
              <TerminalReviewCommentsBar
                sessionId={commentSessionId}
                showWhenEmpty
              />
            </aside>
          </div>
        )}
      </div>

      {!thread && (
        <div className="pointer-events-none absolute inset-x-0 top-8 flex items-center justify-center text-sm text-muted-foreground">
          Terminal not found.
        </div>
      )}
    </div>
  );
}
