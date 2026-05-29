import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { GitBranch, Loader2, Plus, SquarePen, SquareTerminal } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useApp } from "@/stores/app-store";
import { useTerminal } from "@/stores/terminal-store";
import type { GitWorktree } from "@/lib/api";
import {
  gitWorktreeListQueryOptions,
  gitBranchQueryOptions,
} from "@/lib/queries";
import { CreateWorktreeDialog } from "@/components/project/create-worktree-dialog";
import { samePath } from "@/lib/worktree-utils";
import { toast } from "@/hooks/use-toast";
import { useDefaultProvider } from "@/hooks/use-default-provider";
import { startThreadOnProject } from "@/lib/start-thread";
import { useSuppressSidebarDrag } from "./drag-suppression";
import {
  readDefaultStartupCommandId,
  readTerminalStartupCommands,
} from "@/lib/defaults-settings";

interface WorktreeAwareNewThreadProps {
  projectId: string;
  projectPath: string | undefined;
}

/**
 * Sidebar "new thread" pencil button. Provider selection has been
 * deferred to the chat view's toolbar, so this dropdown's only job now is to
 * pick where the new thread runs:
 *
 *   - On the main project's directory.
 *   - On a specific git worktree.
 *   - On a brand-new worktree.
 */
export function WorktreeAwareNewThread({
  projectId,
  projectPath,
}: WorktreeAwareNewThreadProps) {
  if (!projectPath) {
    return <DirectDraftButton projectId={projectId} />;
  }

  return (
    <WorktreeDropdownInner projectId={projectId} projectPath={projectPath} />
  );
}

function DirectDraftButton({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const { send } = useApp();
  const { dispatch: termDispatch } = useTerminal();
  const { defaultProvider, opensTerminal, loaded: defaultProviderLoaded } =
    useDefaultProvider();
  const notify = React.useCallback((message: string) => {
    toast({ title: "New thread", description: message, duration: 4000 });
  }, []);

  async function openDefaultTerminal() {
    const [commands, defaultId] = await Promise.all([
      readTerminalStartupCommands(),
      readDefaultStartupCommandId(),
    ]);
    const defaultCmd = commands.find((c) => c.id === defaultId);
    const id = crypto.randomUUID();
    termDispatch({
      type: "open_terminal_thread",
      id,
      projectKey: projectId,
      cwd: "",
      title: "Terminal",
      initialCommand: defaultCmd?.command,
    });
    void navigate({ to: "/terminal/$terminalId", params: { terminalId: id } });
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/project:opacity-100"
          onClick={(e) => e.stopPropagation()}
          aria-label="New thread or terminal"
        >
          <SquarePen className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem
          onClick={() => {
            if (opensTerminal) {
              void openDefaultTerminal();
              return;
            }
            void startThreadOnProject({
              projectId,
              defaultProvider,
              defaultProviderLoaded,
              send,
              navigate: (sessionId) =>
                navigate({
                  to: "/chat/$sessionId",
                  params: { sessionId },
                }),
              notify,
            });
          }}
        >
          {opensTerminal ? (
            <SquareTerminal className="mr-2 h-3.5 w-3.5" />
          ) : (
            <SquarePen className="mr-2 h-3.5 w-3.5" />
          )}
          {opensTerminal ? "New terminal" : "New thread"}
        </DropdownMenuItem>
        {!opensTerminal && (
          <DropdownMenuItem
            onClick={() => void openDefaultTerminal()}
          >
            <SquareTerminal className="mr-2 h-3.5 w-3.5" />
            New terminal
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WorktreeDropdownInner({
  projectId,
  projectPath,
}: {
  projectId: string;
  projectPath: string;
}) {
  const [open, setOpen] = React.useState(false);
  const [createWtOpen, setCreateWtOpen] = React.useState(false);
  useSuppressSidebarDrag(createWtOpen);

  const { state, send, createProject, linkProjectWorktree } = useApp();
  const { dispatch: termDispatch } = useTerminal();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { defaultProvider, opensTerminal, loaded: defaultProviderLoaded } =
    useDefaultProvider();
  const notify = React.useCallback((message: string) => {
    toast({ title: "New thread", description: message, duration: 4000 });
  }, []);
  const navigateToSession = React.useCallback(
    (sessionId: string) => {
      navigate({ to: "/chat/$sessionId", params: { sessionId } });
    },
    [navigate],
  );

  const refreshBranchAsync = React.useCallback(
    (path: string) => {
      void queryClient.invalidateQueries({
        queryKey: ["git", "branch", path],
      });
    },
    [queryClient],
  );

  const worktreeQuery = useQuery({
    ...gitWorktreeListQueryOptions(projectPath),
    enabled: open,
  });
  const worktrees = worktreeQuery.data ?? [];
  const hasMultipleWorktrees = worktrees.length > 1;

  const branchQuery = useQuery({
    ...gitBranchQueryOptions(projectPath),
    enabled: createWtOpen,
  });
  const currentBranch = branchQuery.data ?? "";

  const startThreadOnWorktree = React.useCallback(
    async (wt: GitWorktree) => {
      try {
        refreshBranchAsync(wt.path);
        const isMain = samePath(wt.path, projectPath);
        let wtProjectId =
          state.projects.find((p) => samePath(p.path, wt.path))?.projectId ??
          null;

        if (!wtProjectId) {
          const name = wt.branch ?? "(worktree)";
          wtProjectId = await createProject(
            wt.path,
            name,
            isMain
              ? undefined
              : { parentProjectId: projectId, branch: wt.branch },
          );
        } else if (
          !isMain &&
          wtProjectId !== projectId &&
          !state.projectWorktrees.has(wtProjectId)
        ) {
          await linkProjectWorktree(wtProjectId, projectId, wt.branch);
        }

        await startThreadOnProject({
          projectId: wtProjectId,
          defaultProvider,
          defaultProviderLoaded,
          send,
          navigate: navigateToSession,
          notify,
        });
      } catch (err) {
        toast({
          title: "Failed to open new thread",
          description: String(err),
          duration: 4000,
        });
      }
    },
    [
      projectPath,
      projectId,
      state.projects,
      state.projectWorktrees,
      createProject,
      linkProjectWorktree,
      refreshBranchAsync,
      defaultProvider,
      defaultProviderLoaded,
      send,
      navigateToSession,
      notify,
    ],
  );

  function startThreadOnMain() {
    refreshBranchAsync(projectPath);
    if (opensTerminal) {
      openTerminalOnMain();
      return;
    }
    void startThreadOnProject({
      projectId,
      defaultProvider,
      defaultProviderLoaded,
      send,
      navigate: navigateToSession,
      notify,
    });
  }

  function openTerminalOnMain() {
    setOpen(false);
    void (async () => {
      const [commands, defaultId] = await Promise.all([
        readTerminalStartupCommands(),
        readDefaultStartupCommandId(),
      ]);
      const defaultCmd = commands.find((c) => c.id === defaultId);
      termDispatch({ type: "set_dock_open", open: true, sessionId: null });
      termDispatch({
        type: "open_tab",
        projectKey: projectId,
        cwd: projectPath,
        initialCommand: defaultCmd?.command,
      });
    })();
  }

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/project:opacity-100"
            onClick={(e) => e.stopPropagation()}
          >
            <SquarePen className="h-3.5 w-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {worktreeQuery.isLoading && (
            <DropdownMenuLabel className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              Loading worktrees...
            </DropdownMenuLabel>
          )}

          {worktreeQuery.isError && (
            <>
              <DropdownMenuLabel className="text-xs text-destructive">
                {(worktreeQuery.error as Error).message}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  setOpen(false);
                  startThreadOnMain();
                }}
              >
                <SquarePen className="mr-2 h-3.5 w-3.5" />
                New thread on main
              </DropdownMenuItem>
            </>
          )}

          {!worktreeQuery.isLoading &&
            !worktreeQuery.isError &&
            !hasMultipleWorktrees && (
              <>
                <DropdownMenuItem
                  onClick={() => {
                    setOpen(false);
                    startThreadOnMain();
                  }}
                >
                  <SquarePen className="mr-2 h-3.5 w-3.5" />
                  New thread
                </DropdownMenuItem>
                <DropdownMenuItem onClick={openTerminalOnMain}>
                  <SquareTerminal className="mr-2 h-3.5 w-3.5" />
                  New terminal
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => {
                    setOpen(false);
                    setCreateWtOpen(true);
                  }}
                >
                  <Plus className="mr-2 h-3.5 w-3.5" />
                  Create worktree...
                </DropdownMenuItem>
              </>
            )}

          {!worktreeQuery.isLoading &&
            !worktreeQuery.isError &&
            hasMultipleWorktrees && (
              <>
                <DropdownMenuLabel className="text-xs text-muted-foreground">
                  Pick a worktree
                </DropdownMenuLabel>
                {worktrees.map((wt) => {
                  const isMain = samePath(wt.path, projectPath);
                  const label = wt.branch ?? "(detached)";
                  return (
                    <DropdownMenuItem
                      key={wt.path}
                      onClick={() => {
                        setOpen(false);
                        void startThreadOnWorktree(wt);
                      }}
                    >
                      <GitBranch className="mr-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="flex-1 truncate">{label}</span>
                      {isMain && (
                        <span className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[9px] font-normal uppercase tracking-wide text-muted-foreground">
                          main
                        </span>
                      )}
                    </DropdownMenuItem>
                  );
                })}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={openTerminalOnMain}>
                  <SquareTerminal className="mr-2 h-3.5 w-3.5" />
                  New terminal
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => {
                    setOpen(false);
                    setCreateWtOpen(true);
                  }}
                >
                  <Plus className="mr-2 h-3.5 w-3.5" />
                  Create worktree...
                </DropdownMenuItem>
              </>
            )}
        </DropdownMenuContent>
      </DropdownMenu>

      <CreateWorktreeDialog
        open={createWtOpen}
        onOpenChange={setCreateWtOpen}
        projectPath={projectPath}
        currentBranch={currentBranch}
        onCreated={(wt) => {
          void startThreadOnWorktree(wt);
        }}
      />
    </>
  );
}
