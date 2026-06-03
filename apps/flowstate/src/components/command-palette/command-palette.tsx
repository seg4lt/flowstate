import * as React from "react";
import { useNavigate, useLocation } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  Copy,
  FileCode2,
  FolderOpen,
  GitBranch,
  Layers,
  MessageSquare,
  Pencil,
  Plus,
  SquarePen,
  SquareTerminal,
  SplitSquareHorizontal,
  ToggleLeft,
  X,
} from "lucide-react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { useApp } from "@/stores/app-store";
import { useTerminal, NO_PROJECT_KEY } from "@/stores/terminal-store";
import { useDefaultProvider } from "@/hooks/use-default-provider";
import { startThreadOnProject } from "@/lib/start-thread";
import { toast } from "@/hooks/use-toast";
import { samePath } from "@/lib/worktree-utils";
import { gitWorktreeListQueryOptions, gitBranchQueryOptions } from "@/lib/queries";
import { CreateWorktreeDialog } from "@/components/project/create-worktree-dialog";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  OPEN_COMMAND_PALETTE_EVENT,
  COPY_TRANSCRIPT_EVENT,
  TOGGLE_DIFF_EVENT,
  TOGGLE_CONTEXT_EVENT,
  OPEN_CODE_VIEW_EVENT,
  OPEN_EDITOR_PICKER_EVENT,
  LAUNCH_DEFAULT_EDITOR_EVENT,
} from "@/lib/keyboard-shortcuts";
import {
  readDefaultStartupCommandId,
  readTerminalStartupCommands,
} from "@/lib/defaults-settings";
import type { GitWorktree } from "@/lib/api";
import type { ProjectRecord } from "@/lib/types";

// ─── helpers ────────────────────────────────────────────────────────

/** Display name for a project: user-set name → path basename → id. */
function projectName(
  project: ProjectRecord,
  displayName: string | null | undefined,
): string {
  if (displayName) return displayName;
  if (project.path) return project.path.split("/").pop() ?? project.path;
  return project.projectId.slice(0, 8);
}

/** Returns the most-recent session.updatedAt for sessions belonging to
 *  a project, used to sort projects by recency. */
function latestSessionTime(
  projectId: string,
  sessions: Map<string, import("@/lib/types").SessionSummary>,
): number {
  let best = 0;
  for (const s of sessions.values()) {
    if (s.projectId === projectId) {
      const t = new Date(s.updatedAt).getTime();
      if (t > best) best = t;
    }
  }
  return best;
}

// ─── per-project worktree sub-section ───────────────────────────────

interface ProjectActionsProps {
  project: ProjectRecord;
  displayName: string | null | undefined;
  isCurrent: boolean;
  onClose: () => void;
  onCreateWorktree: (project: ProjectRecord) => void;
}

function ProjectActions({
  project,
  displayName,
  isCurrent,
  onClose,
  onCreateWorktree,
}: ProjectActionsProps) {
  const { state, send, createProject, linkProjectWorktree } = useApp();
  const { dispatch: termDispatch } = useTerminal();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { defaultProvider, opensTerminal, loaded: defaultProviderLoaded } =
    useDefaultProvider();

  const projectPath = project.path ?? null;
  const label = projectName(project, displayName);

  // Fetch worktrees lazily (the palette is open = this mounts)
  const worktreeQuery = useQuery({
    ...gitWorktreeListQueryOptions(projectPath),
    enabled: !!projectPath,
  });
  const worktrees: GitWorktree[] = worktreeQuery.data ?? [];
  const hasWorktrees = worktrees.length > 1;

  const notify = React.useCallback((msg: string) => {
    toast({ description: msg, duration: 3000 });
  }, []);

  const navigateToSession = React.useCallback(
    (sessionId: string) => {
      navigate({ to: "/chat/$sessionId", params: { sessionId } });
    },
    [navigate],
  );

  async function openTerminalThread(cwd: string, title?: string) {
    const [commands, defaultId] = await Promise.all([
      readTerminalStartupCommands(),
      readDefaultStartupCommandId(),
    ]);
    const defaultCmd = commands.find((c) => c.id === defaultId);
    const id = crypto.randomUUID();
    termDispatch({
      type: "open_terminal_thread",
      id,
      projectKey: project.projectId,
      cwd,
      title: title ?? "Terminal",
      initialCommand: defaultCmd?.command,
    });
    void navigate({
      to: "/terminal/$terminalId",
      params: { terminalId: id },
    } as unknown as Parameters<typeof navigate>[0]);
  }

  async function handleNewChatThread() {
    onClose();
    await startThreadOnProject({
      projectId: project.projectId,
      defaultProvider,
      defaultProviderLoaded,
      send,
      navigate: navigateToSession,
      notify,
    });
  }

  async function handleNewTerminal() {
    onClose();
    await openTerminalThread(projectPath ?? "", "Terminal");
  }

  async function handleNewTerminalOnWorktree(wt: GitWorktree) {
    onClose();
    try {
      void queryClient.invalidateQueries({
        queryKey: ["git", "branch", wt.path],
      });
      const isMain = projectPath ? samePath(wt.path, projectPath) : false;
      let wtProjectId =
        state.projects.find((p) => samePath(p.path ?? "", wt.path))
          ?.projectId ?? null;

      if (!wtProjectId) {
        const name = wt.branch ?? "(worktree)";
        wtProjectId = await createProject(
          wt.path,
          name,
          isMain
            ? undefined
            : { parentProjectId: project.projectId, branch: wt.branch },
        );
      } else if (
        !isMain &&
        wtProjectId !== project.projectId &&
        !state.projectWorktrees.has(wtProjectId)
      ) {
        await linkProjectWorktree(wtProjectId, project.projectId, wt.branch);
      }

      const [commands, defaultId] = await Promise.all([
        readTerminalStartupCommands(),
        readDefaultStartupCommandId(),
      ]);
      const defaultCmd = commands.find((c) => c.id === defaultId);
      const id = crypto.randomUUID();
      termDispatch({
        type: "open_terminal_thread",
        id,
        projectKey: wtProjectId,
        cwd: wt.path,
        title: wt.branch ?? "Terminal",
        initialCommand: defaultCmd?.command,
      });
      void navigate({
        to: "/terminal/$terminalId",
        params: { terminalId: id },
      } as unknown as Parameters<typeof navigate>[0]);
    } catch (err) {
      toast({
        title: "Failed to open terminal",
        description: String(err),
        duration: 4000,
      });
    }
  }

  const groupHeading = isCurrent ? `${label} (current)` : label;

  return (
    <CommandGroup heading={groupHeading}>
      {!opensTerminal && (
        <CommandItem
          value={`new-chat-${project.projectId}`}
          keywords={["new", "chat", "thread", label]}
          onSelect={() => void handleNewChatThread()}
        >
          <SquarePen className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
          New chat thread
        </CommandItem>
      )}
      <CommandItem
        value={`new-terminal-${project.projectId}`}
        keywords={["new", "terminal", label]}
        onSelect={() => void handleNewTerminal()}
      >
        <SquareTerminal className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
        New terminal
      </CommandItem>
      {hasWorktrees &&
        worktrees
          .filter((wt) => projectPath && !samePath(wt.path, projectPath))
          .map((wt) => (
            <CommandItem
              key={wt.path}
              value={`new-terminal-worktree-${wt.path}`}
              keywords={["new", "terminal", "worktree", wt.branch ?? "", label]}
              onSelect={() => void handleNewTerminalOnWorktree(wt)}
            >
              <GitBranch className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
              New terminal on{" "}
              <span className="ml-1 font-mono text-xs">
                {wt.branch ?? "(detached)"}
              </span>
            </CommandItem>
          ))}
      {projectPath && (
        <CommandItem
          value={`new-worktree-${project.projectId}`}
          keywords={["new", "worktree", "branch", label]}
          onSelect={() => {
            onClose();
            onCreateWorktree(project);
          }}
        >
          <Plus className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
          New worktree…
        </CommandItem>
      )}
    </CommandGroup>
  );
}

// ─── main palette ───────────────────────────────────────────────────

export function CommandPalette() {
  const [open, setOpen] = React.useState(false);
  // 'commands' = normal palette; 'threads' = thread-chooser sub-page
  const [mode, setMode] = React.useState<"commands" | "threads">("commands");
  const location = useLocation();
  const navigate = useNavigate();
  const { state, send, createProject, linkProjectWorktree, renameSession } = useApp();
  const { state: termState, dispatch: termDispatch } = useTerminal();

  // Rename dialog state — lifted here so it survives palette close.
  const [pendingRename, setPendingRename] = React.useState<{
    type: "session" | "terminal";
    id: string;
    currentTitle: string;
  } | null>(null);
  const [renameValue, setRenameValue] = React.useState("");

  // Tracks which project's "New worktree…" was clicked. Set after the
  // palette closes so CreateWorktreeDialog can render independently.
  const [pendingWorktreeProject, setPendingWorktreeProject] =
    React.useState<ProjectRecord | null>(null);

  // Fetch current branch for the pending project (needed by the dialog).
  const pendingPath = pendingWorktreeProject?.path ?? null;
  const branchQuery = useQuery({
    ...gitBranchQueryOptions(pendingPath),
    enabled: !!pendingPath && pendingWorktreeProject !== null,
  });
  const currentBranch = branchQuery.data ?? "";

  // Open via keyboard shortcut event
  React.useEffect(() => {
    function handleOpen() {
      setOpen(true);
    }
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, handleOpen);
    return () =>
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, handleOpen);
  }, []);


  function close() {
    setOpen(false);
    setMode("commands");
  }

  // ── route detection (needed by rename handlers below) ─────────────
  const pathname = location.pathname;
  const chatMatch = pathname.match(/^\/chat\/(.+)$/);
  const terminalMatch = pathname.match(/^\/terminal\/(.+)$/);
  const activeSessionId = chatMatch ? chatMatch[1] : null;
  const activeTerminalId = terminalMatch ? terminalMatch[1] : null;
  const activeTerminalThread = activeTerminalId
    ? termState.terminalThreads.find((t) => t.id === activeTerminalId) ?? null
    : null;

  function handleCreateWorktree(project: ProjectRecord) {
    setPendingWorktreeProject(project);
  }

  function handleRenameThread() {
    if (!activeSessionId) return;
    const title =
      state.sessionDisplay.get(activeSessionId)?.title ??
      state.sessionDisplay.get(activeSessionId)?.lastTurnPreview?.slice(0, 60) ??
      "";
    close();
    setPendingRename({ type: "session", id: activeSessionId, currentTitle: title });
    setRenameValue(title);
  }

  function handleRenameTerminal() {
    if (!activeTerminalId || !activeTerminalThread) return;
    close();
    setPendingRename({
      type: "terminal",
      id: activeTerminalId,
      currentTitle: activeTerminalThread.title,
    });
    setRenameValue(activeTerminalThread.title);
  }

  async function submitRename() {
    if (!pendingRename) return;
    const trimmed = renameValue.trim();
    if (!trimmed) return;
    if (pendingRename.type === "session") {
      await renameSession(pendingRename.id, trimmed);
    } else {
      termDispatch({
        type: "rename_terminal_thread",
        id: pendingRename.id,
        title: trimmed,
      });
    }
    setPendingRename(null);
  }

  // All threads for the thread-chooser sub-page, sorted newest first.
  // Mirrors the sidebar: only include sessions/terminals from projects the
  // user explicitly configured (has a projectDisplay entry). Daemon-auto-
  // created projects (no display entry) are excluded — they may still appear
  // in state.projects but the user never consciously added them.
  const allThreads = React.useMemo(() => {
    const knownProjectIds = new Set(state.projects.map((p) => p.projectId));
    // Sidebar-visible projects: non-worktree root projects that have a
    // user-configured display entry.
    const worktreeIds = new Set(state.projectWorktrees.keys());
    const sidebarProjectIds = new Set(
      state.projects
        .filter((p) => !worktreeIds.has(p.projectId) && state.projectDisplay.has(p.projectId))
        .map((p) => p.projectId),
    );
    const terminalReplacedIds = new Set(
      termState.terminalThreads
        .map((t) => t.replacedSessionId)
        .filter((id): id is string => typeof id === "string"),
    );

    const sessions = [...state.sessions.values()]
      .filter((s) => {
        if (terminalReplacedIds.has(s.sessionId)) return false;
        if (s.projectId && !knownProjectIds.has(s.projectId)) return false;
        // Skip ghost sessions with no display data (never actually used)
        const disp = state.sessionDisplay.get(s.sessionId);
        if (!disp?.title && !disp?.lastTurnPreview) return false;
        // Roll up worktree sessions to their parent, then check that
        // the effective project is one the user explicitly added.
        const pid = s.projectId
          ? (state.projectWorktrees.get(s.projectId)?.parentProjectId ?? s.projectId)
          : null;
        if (pid && !sidebarProjectIds.has(pid)) return false;
        return true;
      })
      .map((s) => {
        const pid = s.projectId
          ? (state.projectWorktrees.get(s.projectId)?.parentProjectId ?? s.projectId)
          : null;
        return {
          kind: "session" as const,
          id: s.sessionId,
          title:
            state.sessionDisplay.get(s.sessionId)?.title ||
            state.sessionDisplay.get(s.sessionId)?.lastTurnPreview?.slice(0, 60) ||
            `Thread ${s.sessionId.slice(0, 8)}`,
          projectName: pid
            ? (state.projectDisplay.get(pid)?.name ?? "Untitled project")
            : "General",
          running: s.status === "running",
          awaitingInput: state.awaitingInputSessionIds.has(s.sessionId),
          pendingDone: state.doneSessionIds.has(s.sessionId),
          sortTs: new Date(s.updatedAt).getTime(),
        };
      });

    const terminals = [...termState.terminalThreads]
      .filter((t) => {
        if (t.projectKey === NO_PROJECT_KEY) return true;
        // Roll up worktree terminals to parent, then check sidebar membership
        const pid =
          state.projectWorktrees.get(t.projectKey)?.parentProjectId ?? t.projectKey;
        return sidebarProjectIds.has(pid);
      })
      .map((t) => ({
        kind: "terminal" as const,
        id: t.id,
        title: t.title,
        projectName: (() => {
          if (t.projectKey === NO_PROJECT_KEY) return "General";
          const pid =
            state.projectWorktrees.get(t.projectKey)?.parentProjectId ?? t.projectKey;
          return state.projectDisplay.get(pid)?.name ?? "Untitled project";
        })(),
        notification: t.notification,
        sortTs: new Date(t.createdAt).getTime(),
      }));

    return [...sessions, ...terminals].sort((a, b) => b.sortTs - a.sortTs);
  }, [
    state.sessions,
    state.sessionDisplay,
    state.projects,
    state.projectDisplay,
    state.projectWorktrees,
    state.awaitingInputSessionIds,
    state.doneSessionIds,
    termState.terminalThreads,
  ]);

  async function handleWorktreeCreated(wt: GitWorktree) {
    if (!pendingWorktreeProject) return;
    try {
      const parentId = pendingWorktreeProject.projectId;
      const parentPath = pendingWorktreeProject.path ?? "";
      const isMain = samePath(wt.path, parentPath);
      let wtProjectId =
        state.projects.find((p) => samePath(p.path ?? "", wt.path))
          ?.projectId ?? null;

      if (!wtProjectId) {
        const name = wt.branch ?? "(worktree)";
        wtProjectId = await createProject(
          wt.path,
          name,
          isMain ? undefined : { parentProjectId: parentId, branch: wt.branch },
        );
      } else if (
        !isMain &&
        wtProjectId !== parentId &&
        !state.projectWorktrees.has(wtProjectId)
      ) {
        await linkProjectWorktree(wtProjectId, parentId, wt.branch);
      }

      const [commands, defaultId] = await Promise.all([
        readTerminalStartupCommands(),
        readDefaultStartupCommandId(),
      ]);
      const defaultCmd = commands.find((c) => c.id === defaultId);
      const id = crypto.randomUUID();
      termDispatch({
        type: "open_terminal_thread",
        id,
        projectKey: wtProjectId,
        cwd: wt.path,
        title: wt.branch ?? "Terminal",
        initialCommand: defaultCmd?.command,
      });
      void navigate({
        to: "/terminal/$terminalId",
        params: { terminalId: id },
      } as unknown as Parameters<typeof navigate>[0]);
    } catch (err) {
      toast({
        title: "Failed to open terminal on worktree",
        description: String(err),
        duration: 4000,
      });
    } finally {
      setPendingWorktreeProject(null);
    }
  }

  // ── current thread actions ───────────────────────────────────────

  function handleArchive() {
    close();
    if (!activeSessionId) return;
    void send({ type: "archive_session", session_id: activeSessionId });
    void navigate({ to: "/" });
  }

  function handleOpenDiff() {
    close();
    window.dispatchEvent(new CustomEvent(TOGGLE_DIFF_EVENT));
  }

  function handleOpenEditor() {
    close();
    window.dispatchEvent(new CustomEvent(OPEN_EDITOR_PICKER_EVENT));
  }

  function handleLaunchEditor() {
    close();
    window.dispatchEvent(new CustomEvent(LAUNCH_DEFAULT_EDITOR_EVENT));
  }

  function handleOpenCodeView() {
    close();
    window.dispatchEvent(
      new CustomEvent(OPEN_CODE_VIEW_EVENT, { detail: { mode: "files" } }),
    );
  }

  function handleToggleContext() {
    close();
    window.dispatchEvent(new CustomEvent(TOGGLE_CONTEXT_EVENT));
  }

  function handleCopyTranscript() {
    close();
    window.dispatchEvent(new CustomEvent(COPY_TRANSCRIPT_EVENT));
  }

  function handleCloseTerminal() {
    close();
    if (!activeTerminalId) return;
    termDispatch({ type: "close_terminal_thread", id: activeTerminalId });
    void navigate({ to: "/" });
  }

  // ── project list (sorted by recency, current project first) ──────
  const currentProjectId = activeSessionId
    ? (state.sessions.get(activeSessionId)?.projectId ?? null)
    : activeTerminalThread?.projectKey !== NO_PROJECT_KEY
      ? (activeTerminalThread?.projectKey ?? null)
      : null;

  const sortedProjects = React.useMemo(() => {
    // Mirror the sidebar's filter: exclude worktree-child projects so
    // only top-level (visible) projects appear, just like the left bar.
    const worktreeIds = new Set(state.projectWorktrees.keys());
    return [...state.projects]
      .filter((p) => !worktreeIds.has(p.projectId))
      .sort((a, b) => {
        // Current project always first
        if (a.projectId === currentProjectId) return -1;
        if (b.projectId === currentProjectId) return 1;
        // Then by most-recent session
        const ta = latestSessionTime(a.projectId, state.sessions);
        const tb = latestSessionTime(b.projectId, state.sessions);
        return tb - ta;
      });
  }, [state.projects, state.projectWorktrees, state.sessions, currentProjectId]);

  // ── render ───────────────────────────────────────────────────────
  return (
    <>
      <CommandDialog open={open} onOpenChange={setOpen}>
      <Command
        filter={
          mode === "threads"
            ? (value, search) =>
                search === "" ||
                value.toLowerCase().includes(search.toLowerCase())
                  ? 1
                  : 0
            : undefined
        }
      >
        <CommandInput
          placeholder={mode === "threads" ? "Search threads…" : "Search commands…"}
          autoFocus
        />
        <CommandList>
          <CommandEmpty>
            {mode === "threads" ? "No threads found." : "No commands found."}
          </CommandEmpty>

          {mode === "threads" ? (
            /* ── Thread chooser sub-page ── */
            <CommandGroup heading="All threads">
              <CommandItem
                value="__back__"
                onSelect={() => setMode("commands")}
              >
                <ArrowLeft className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                Back to commands
              </CommandItem>
              {allThreads.map((thread) => (
                <CommandItem
                  key={thread.id}
                  value={thread.title}
                  onSelect={() => {
                    close();
                    if (thread.kind === "session") {
                      void navigate({
                        to: "/chat/$sessionId",
                        params: { sessionId: thread.id },
                      });
                    } else {
                      void navigate({
                        to: "/terminal/$terminalId",
                        params: { terminalId: thread.id },
                      } as unknown as Parameters<typeof navigate>[0]);
                    }
                  }}
                >
                  {thread.kind === "session" ? (
                    <MessageSquare className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <SquareTerminal className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="flex-1 truncate">{thread.title}</span>
                  {/* Status badges — mirrors sidebar thread-item priority */}
                  {thread.kind === "session" && thread.awaitingInput && (
                    <span className="ml-2 shrink-0 rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:bg-blue-900/40 dark:text-blue-400">
                      Needs Input
                    </span>
                  )}
                  {thread.kind === "session" && !thread.awaitingInput && thread.pendingDone && (
                    <span className="ml-2 shrink-0 rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-600 dark:bg-green-900/40 dark:text-green-400">
                      Done
                    </span>
                  )}
                  {thread.kind === "session" && thread.running && !thread.awaitingInput && !thread.pendingDone && (
                    <span className="ml-2 shrink-0 rounded-full bg-yellow-100 px-1.5 py-0.5 text-[10px] font-medium text-yellow-700 dark:bg-yellow-900/40 dark:text-yellow-400">
                      Running
                    </span>
                  )}
                  {thread.kind === "terminal" && thread.notification === "unread" && (
                    <span className="ml-2 shrink-0 rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:bg-blue-900/40 dark:text-blue-400">
                      Unread
                    </span>
                  )}
                  {thread.kind === "terminal" && thread.notification === "done" && (
                    <span className="ml-2 shrink-0 rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-600 dark:bg-green-900/40 dark:text-green-400">
                      Done
                    </span>
                  )}
                  {thread.kind === "terminal" && thread.notification === "loading" && (
                    <span className="ml-2 shrink-0 rounded-full bg-yellow-100 px-1.5 py-0.5 text-[10px] font-medium text-yellow-700 dark:bg-yellow-900/40 dark:text-yellow-400">
                      Loading
                    </span>
                  )}
                  <span className="ml-2 shrink-0 text-xs text-muted-foreground">
                    {thread.projectName}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : (
            <>
              {/* ── Navigate ── always visible */}
              <CommandGroup heading="Navigate">
                <CommandItem
                  value="browse-threads"
                  keywords={["switch", "browse", "threads", "navigate", "all"]}
                  onSelect={() => setMode("threads")}
                >
                  <MessageSquare className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                  Browse all threads…
                </CommandItem>
              </CommandGroup>

              {/* ── Current thread actions ── */}
              {activeSessionId && (
                <CommandGroup heading="Current thread">
                  <CommandItem
                    value="rename-thread"
                    keywords={["rename", "title", "name", "thread"]}
                    onSelect={handleRenameThread}
                  >
                    <Pencil className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Rename thread…
                  </CommandItem>
                  <CommandItem
                    value="archive-thread"
                    keywords={["archive", "close", "exit", "thread"]}
                    onSelect={handleArchive}
                  >
                    <Archive className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Archive thread
                  </CommandItem>
                  <CommandItem
                    value="open-diff"
                    keywords={["diff", "changes", "git"]}
                    onSelect={handleOpenDiff}
                  >
                    <SplitSquareHorizontal className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Toggle diff panel
                  </CommandItem>
                  <CommandItem
                    value="open-editor"
                    keywords={["editor", "open", "vscode", "cursor"]}
                    onSelect={handleOpenEditor}
                  >
                    <FolderOpen className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Open in editor…
                  </CommandItem>
                  <CommandItem
                    value="launch-editor"
                    keywords={["editor", "launch", "default"]}
                    onSelect={handleLaunchEditor}
                  >
                    <FileCode2 className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Launch default editor
                  </CommandItem>
                  <CommandItem
                    value="open-code-view"
                    keywords={["files", "code", "explorer", "search"]}
                    onSelect={handleOpenCodeView}
                  >
                    <Layers className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Open code view
                  </CommandItem>
                  <CommandItem
                    value="toggle-context"
                    keywords={["context", "tokens", "usage"]}
                    onSelect={handleToggleContext}
                  >
                    <ToggleLeft className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Toggle context panel
                  </CommandItem>
                  <CommandItem
                    value="copy-transcript"
                    keywords={["copy", "transcript", "export", "clipboard"]}
                    onSelect={handleCopyTranscript}
                  >
                    <Copy className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Copy transcript
                  </CommandItem>
                </CommandGroup>
              )}

              {/* ── Current terminal actions ── */}
              {activeTerminalId && (
                <CommandGroup heading="Current terminal">
                  <CommandItem
                    value="rename-terminal"
                    keywords={["rename", "title", "name", "terminal"]}
                    onSelect={handleRenameTerminal}
                  >
                    <Pencil className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Rename terminal…
                  </CommandItem>
                  <CommandItem
                    value="close-terminal"
                    keywords={["close", "exit", "terminal"]}
                    onSelect={handleCloseTerminal}
                  >
                    <X className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                    Close terminal
                  </CommandItem>
                </CommandGroup>
              )}

              {(activeSessionId || activeTerminalId) && <CommandSeparator />}

              {/* ── New thread per project ── */}
              {sortedProjects.map((project) => (
                <ProjectActions
                  key={project.projectId}
                  project={project}
                  displayName={
                    state.projectDisplay.get(project.projectId)?.name ?? null
                  }
                  isCurrent={project.projectId === currentProjectId}
                  onClose={close}
                  onCreateWorktree={handleCreateWorktree}
                />
              ))}

              {/* ── General (no project) bucket ── */}
              <GeneralActions onClose={close} />
            </>
          )}
        </CommandList>
      </Command>
    </CommandDialog>

    {/* ── CreateWorktreeDialog ── */}
    {pendingWorktreeProject?.path && (
      <CreateWorktreeDialog
        open={pendingWorktreeProject !== null}
        onOpenChange={(o) => {
          if (!o) setPendingWorktreeProject(null);
        }}
        projectPath={pendingWorktreeProject.path}
        currentBranch={currentBranch}
        onCreated={(wt) => void handleWorktreeCreated(wt)}
      />
    )}

    {/* ── Rename dialog ── */}
    <Dialog
      open={pendingRename !== null}
      onOpenChange={(o) => {
        if (!o) setPendingRename(null);
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {pendingRename?.type === "session"
              ? "Rename thread"
              : "Rename terminal"}
          </DialogTitle>
        </DialogHeader>
        <Input
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submitRename();
          }}
          autoFocus
          placeholder="New name…"
        />
        <DialogFooter>
          <Button variant="ghost" onClick={() => setPendingRename(null)}>
            Cancel
          </Button>
          <Button onClick={() => void submitRename()} disabled={!renameValue.trim()}>
            Rename
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}

// ─── General (folder-less) new thread ───────────────────────────────

function GeneralActions({ onClose }: { onClose: () => void }) {
  const { send } = useApp();
  const { dispatch: termDispatch } = useTerminal();
  const navigate = useNavigate();
  const { defaultProvider, opensTerminal, loaded: defaultProviderLoaded } =
    useDefaultProvider();

  const notify = React.useCallback((msg: string) => {
    toast({ description: msg, duration: 3000 });
  }, []);

  async function handleNewChatThread() {
    onClose();
    await startThreadOnProject({
      projectId: undefined,
      defaultProvider,
      defaultProviderLoaded,
      send,
      navigate: (sessionId) =>
        navigate({ to: "/chat/$sessionId", params: { sessionId } }),
      notify,
    });
  }

  async function handleNewTerminal() {
    onClose();
    const [commands, defaultId] = await Promise.all([
      readTerminalStartupCommands(),
      readDefaultStartupCommandId(),
    ]);
    const defaultCmd = commands.find((c) => c.id === defaultId);
    const id = crypto.randomUUID();
    termDispatch({
      type: "open_terminal_thread",
      id,
      projectKey: NO_PROJECT_KEY,
      cwd: "",
      title: "Terminal",
      initialCommand: defaultCmd?.command,
    });
    void navigate({
      to: "/terminal/$terminalId",
      params: { terminalId: id },
    } as unknown as Parameters<typeof navigate>[0]);
  }

  return (
    <CommandGroup heading="General">
      {!opensTerminal && (
        <CommandItem
          value="new-chat-general"
          keywords={["new", "chat", "thread", "general"]}
          onSelect={() => void handleNewChatThread()}
        >
          <SquarePen className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
          New chat thread
        </CommandItem>
      )}
      <CommandItem
        value="new-terminal-general"
        keywords={["new", "terminal", "general"]}
        onSelect={() => void handleNewTerminal()}
      >
        <SquareTerminal className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
        New terminal
      </CommandItem>
    </CommandGroup>
  );
}
