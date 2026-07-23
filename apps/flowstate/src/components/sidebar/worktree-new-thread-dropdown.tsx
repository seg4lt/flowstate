import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { GitBranch, Loader2, Plus, SquareTerminal } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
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
import { useSuppressSidebarDrag } from "./drag-suppression";
import {
  openDefaultTerminalThread,
  openTerminalThread,
} from "@/lib/open-terminal-thread";
import { TerminalQuickCommandItems } from "@/components/terminal/terminal-quick-command-items";
import type { TerminalStartupCommand } from "@/lib/defaults-settings";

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
  const { dispatch: termDispatch } = useTerminal();

  async function openDefaultTerminal() {
    await openDefaultTerminalThread({
      dispatch: termDispatch,
      projectKey: projectId,
      cwd: "",
      title: "Terminal",
      navigate: (terminalId) =>
        void navigate({ to: "/terminal/$terminalId", params: { terminalId } }),
    });
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/project:opacity-100"
          onClick={(e) => e.stopPropagation()}
          aria-label="New terminal"
        >
          <SquareTerminal className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem
          onClick={() => void openDefaultTerminal()}
        >
          <SquareTerminal className="mr-2 h-3.5 w-3.5" />
          New terminal
        </DropdownMenuItem>
        <TerminalQuickCommandItems
          onSelect={(entry) => {
            openTerminalThread({
              dispatch: termDispatch,
              projectKey: projectId,
              cwd: "",
              title: entry.name,
              initialCommand: entry.command,
              navigate: (terminalId) =>
                void navigate({
                  to: "/terminal/$terminalId",
                  params: { terminalId },
                }),
            });
          }}
        />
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

  const { state, createProject, linkProjectWorktree } = useApp();
  const { dispatch: termDispatch } = useTerminal();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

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
    async (wt: GitWorktree, startup?: TerminalStartupCommand) => {
      try {
        setOpen(false);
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

        const terminalArgs = {
          dispatch: termDispatch,
          projectKey: wtProjectId,
          cwd: wt.path,
          title: startup?.name ?? wt.branch ?? "Terminal",
          navigate: (terminalId: string) =>
            void navigate({
              to: "/terminal/$terminalId",
              params: { terminalId },
            }),
        };
        if (startup) {
          openTerminalThread({
            ...terminalArgs,
            initialCommand: startup.command,
          });
        } else {
          await openDefaultTerminalThread(terminalArgs);
        }
      } catch (err) {
        toast({
          title: "Failed to open terminal",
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
      termDispatch,
      navigate,
    ],
  );

  function startThreadOnMain() {
    refreshBranchAsync(projectPath);
    openTerminalOnMain();
  }

  function openTerminalOnMain() {
    setOpen(false);
    void (async () => {
      await openDefaultTerminalThread({
        dispatch: termDispatch,
        projectKey: projectId,
        cwd: projectPath,
        title: "Terminal",
        navigate: (terminalId) =>
          void navigate({ to: "/terminal/$terminalId", params: { terminalId } }),
      });
    })();
  }

  function openQuickCommandOnMain(name: string, command: string) {
    setOpen(false);
    openTerminalThread({
      dispatch: termDispatch,
      projectKey: projectId,
      cwd: projectPath,
      title: name,
      initialCommand: command,
      navigate: (terminalId) =>
        void navigate({
          to: "/terminal/$terminalId",
          params: { terminalId },
        }),
    });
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
            <SquareTerminal className="h-3.5 w-3.5" />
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
                <SquareTerminal className="mr-2 h-3.5 w-3.5" />
                New terminal on main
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
                  <SquareTerminal className="mr-2 h-3.5 w-3.5" />
                  New terminal
                </DropdownMenuItem>
                <TerminalQuickCommandItems
                  onSelect={(entry) =>
                    openQuickCommandOnMain(entry.name, entry.command)
                  }
                />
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
                    <DropdownMenuSub key={wt.path}>
                      <DropdownMenuSubTrigger>
                        <GitBranch className="mr-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="flex-1 truncate">{label}</span>
                        {isMain && (
                          <span className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[9px] font-normal uppercase tracking-wide text-muted-foreground">
                            main
                          </span>
                        )}
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="w-56">
                        <DropdownMenuItem
                          onClick={() => void startThreadOnWorktree(wt)}
                        >
                          <SquareTerminal className="mr-2 h-3.5 w-3.5" />
                          New terminal
                        </DropdownMenuItem>
                        <TerminalQuickCommandItems
                          onSelect={(entry) =>
                            void startThreadOnWorktree(wt, entry)
                          }
                        />
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  );
                })}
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
