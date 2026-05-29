import * as React from "react";
import { useMatches } from "@tanstack/react-router";
import { Plus, X } from "lucide-react";
import { resolveTerminalWorkspace } from "@/lib/resolve-terminal-workspace";
import { samePath } from "@/lib/worktree-utils";
import { useApp } from "@/stores/app-store";
import {
  NO_PROJECT_KEY,
  selectDockOpen,
  useTerminal,
} from "@/stores/terminal-store";
import { TerminalTab } from "./TerminalTab";

const DOCK_MIN_HEIGHT = 120;
const DOCK_MAX_HEIGHT = 900;

function useTerminalWorkspace() {
  const { state: appState } = useApp();
  const { state: terminalState } = useTerminal();
  const matches = useMatches();

  let urlSessionId: string | null = null;
  let urlTerminalId: string | null = null;
  let urlProjectId: string | null = null;
  let browsePath: string | null = null;

  for (const m of matches) {
    const params = m.params as Record<string, string> | undefined;
    const search = m.search as Record<string, unknown> | undefined;
    if (params?.sessionId) {
      urlSessionId = params.sessionId;
      break;
    }
    if (params?.terminalId) {
      urlTerminalId = params.terminalId;
      break;
    }
    if (params?.projectId) {
      urlProjectId = params.projectId;
      break;
    }
    if (typeof search?.path === "string" && search.path.trim()) {
      browsePath = search.path;
    }
  }

  return resolveTerminalWorkspace(appState, {
    urlSessionId,
    urlTerminalId,
    urlProjectId,
    browsePath,
    terminalThreads: terminalState.terminalThreads,
  });
}

export function TerminalDock() {
  const { state, dispatch } = useTerminal();
  const { state: appState } = useApp();
  const { projectKey, cwd, resolved, sessionId } = useTerminalWorkspace();
  // Effective open flag for the current route: per-session override
  // if the user explicitly set one, otherwise the global default
  // (`defaultDockOpen`). Computed once so downstream reads stay
  // consistent across a single render.
  const dockOpen = selectDockOpen(state, sessionId);

  // Prune terminals for projects that no longer exist in app state
  // (user deleted the folder). Keeps NO_PROJECT_KEY alive. Previously
  // this effect also pruned a project whose last *active* session had
  // been archived/deleted — derived from `appState.sessions` membership
  // — but that was unsafe for two reasons:
  //
  //  1. Snapshots from the daemon are not transactionally complete:
  //     on reconnect / focus return the snapshot can briefly omit a
  //     session that's still very much alive, and pruning the project
  //     in that window kills every open PTY in the dock.
  //  2. Archived sessions can still own a useful workspace — the user
  //     might pop the dock and run a `git log` on the worktree without
  //     wanting their terminals nuked just because the chat thread
  //     was archived.
  //
  // Trust `appState.projects` membership as the sole authority for
  // "this project still exists." Per-session dock-open entries are
  // pruned against the current sessions set so we don't accumulate
  // stale booleans across hard deletes.
  //
  // Guards against transient daemon snapshots:
  //
  //  * `appState.ready` gate — during the bootstrap window before the
  //    welcome message arrives, `appState.projects` is empty even
  //    though projects exist. Pruning here would nuke every restored
  //    tab on app start.
  //  * empty-keep belt-and-braces — if the keep set is empty AND we
  //    have at least one project still in the terminal store, treat
  //    that as a partial / churning snapshot and skip the dispatch.
  //    A genuine "all projects deleted" event is rare and the next
  //    user interaction reconciles it; the false-positive case
  //    (reconnect dropping the projects list) is the bug we're
  //    fixing.
  React.useEffect(() => {
    if (!appState.ready) return;
    const keep = new Set(appState.projects.map((p) => p.projectId));
    if (keep.size === 0 && state.projects.size > 0) return;
    dispatch({ type: "prune_projects", keep });
    dispatch({
      type: "prune_sessions",
      keep: new Set(appState.sessions.keys()),
    });
  }, [
    appState.ready,
    appState.projects,
    appState.sessions,
    state.projects,
    dispatch,
  ]);

  const projectState = state.projects.get(projectKey);

  // Auto-open a first tab when the dock is shown for a project
  // that has none yet. Gated on `resolved` so we don't create a
  // throwaway $HOME shell during the brief window between mount
  // and the daemon snapshot arriving. Project routes additionally
  // wait until `cwd` is a real path: we freeze `tab.cwd` at creation
  // time and pass it straight into TerminalTab's effect, so a tab
  // born with an empty cwd would later see its prop change and
  // rebuild the terminal/PTY from scratch.
  //
  // We only auto-spawn on a false→true transition of `dockOpen` or
  // when the user switches into a project that has no tab pool yet.
  // We deliberately do NOT auto-spawn just because the current
  // project's tab list went empty — that path fires when close_tab
  // or prune_projects removes the last tab, and respawning there
  // would make it impossible for the user to actually close all
  // terminals (close_tab also folds the dock, but this guards the
  // prune_projects path and any future removal paths).
  const prevDockOpen = React.useRef(dockOpen);
  const prevProjectKey = React.useRef(projectKey);
  React.useEffect(() => {
    const justOpened = dockOpen && !prevDockOpen.current;
    const projectSwitched = projectKey !== prevProjectKey.current;
    prevDockOpen.current = dockOpen;
    prevProjectKey.current = projectKey;

    if (!dockOpen) return;
    if (!resolved) return;
    if (projectKey !== NO_PROJECT_KEY && !cwd) return;
    if (!justOpened && !projectSwitched) return;

    const targetCwd = cwd ?? "";
    const current = state.projects.get(projectKey);
    const matchingTab = targetCwd
      ? current?.tabs.find((tab) => samePath(tab.cwd, targetCwd))
      : undefined;

    if (matchingTab) {
      dispatch({
        type: "set_active_tab",
        projectKey,
        tabId: matchingTab.id,
      });
      return;
    }

    if (!current || current.tabs.length === 0 || justOpened || projectSwitched) {
      dispatch({
        type: "open_tab",
        projectKey,
        cwd: targetCwd,
      });
    }
  }, [dockOpen, resolved, projectKey, cwd, dispatch, state.projects]);

  const handleResize = React.useCallback(
    (startY: number, startHeight: number) => {
      function onMove(e: MouseEvent) {
        const delta = startY - e.clientY;
        const next = Math.max(
          DOCK_MIN_HEIGHT,
          Math.min(DOCK_MAX_HEIGHT, startHeight + delta),
        );
        dispatch({ type: "set_dock_height", height: next });
      }
      function onUp() {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [dispatch],
  );

  const activeTab = projectState?.tabs[projectState.activeTabIndex];

  // NB: we do NOT early-return on !dockOpen. Unmounting the subtree
  // would dispose every terminal instance and kill every PTY, which
  // violates the "background instances stay alive" requirement.
  // Instead we toggle `display` so React keeps the tab components
  // mounted; the WebGL addon is released via the isVisible prop
  // below so hidden tabs don't hold a GPU context.
  return (
    <div
      className="flowstate-terminal-dock terminal-chrome relative z-20 flex shrink-0 flex-col border-t border-border text-xs"
      style={{
        height: state.dockHeight,
        display: dockOpen ? "flex" : "none",
      }}
    >
      {/* Drag handle */}
      <div
        role="separator"
        aria-label="Resize terminal"
        className="absolute -top-[3px] left-0 right-0 h-[6px] cursor-row-resize hover:bg-primary/30"
        onMouseDown={(e) => {
          e.preventDefault();
          handleResize(e.clientY, state.dockHeight);
        }}
      />

      {/* Tab strip — terminal-chrome receives clicks over native Ghostty */}
      <div className="terminal-chrome flex h-8 shrink-0 items-center gap-0.5 border-b border-border bg-background px-1 text-muted-foreground">
        {projectState?.tabs.map((tab, idx) => {
          const active = idx === projectState.activeTabIndex;
          return (
            <div
              key={tab.id}
              className={`group/tab flex h-6 items-center gap-1 rounded-sm px-2 text-[11px] ${
                active
                  ? "bg-background text-foreground"
                  : "hover:bg-background/50"
              }`}
            >
              <button
                type="button"
                className="max-w-[160px] truncate"
                onClick={() =>
                  dispatch({
                    type: "set_active_tab",
                    projectKey,
                    tabId: tab.id,
                  })
                }
              >
                {tab.title}
              </button>
              <button
                type="button"
                aria-label="Close tab"
                className="opacity-0 hover:text-foreground group-hover/tab:opacity-100"
                onClick={() =>
                  dispatch({
                    type: "close_tab",
                    projectKey,
                    tabId: tab.id,
                  })
                }
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          aria-label="New terminal"
          className="flex h-6 w-6 items-center justify-center rounded-sm hover:bg-background/50"
          onClick={() =>
            dispatch({
              type: "open_tab",
              projectKey,
              cwd: cwd ?? "",
            })
          }
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="Hide terminal"
          className="flex h-6 w-6 items-center justify-center rounded-sm hover:bg-background/50"
          onClick={() =>
            dispatch({ type: "set_dock_open", open: false, sessionId })
          }
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Terminal grid area — ALL projects' tabs stay mounted so
          switching threads doesn't kill PTYs. Only the active
          project's active tab is visible; the rest use display:none
          (same pattern as inactive tabs within a single project). */}
      <div className="flowstate-terminal-dock-panel relative min-h-0 flex-1 overflow-hidden">
        {Array.from(state.projects.entries()).map(([pKey, pState]) => {
          const isActiveProject = pKey === projectKey;
          return pState.tabs.map((tab) => {
            const isActive = isActiveProject && tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                className="absolute inset-0 flex min-h-0 flex-col overflow-hidden"
                style={{ display: isActive ? "flex" : "none" }}
              >
                <TerminalTab
                  tabId={tab.id}
                  cwd={tab.cwd}
                  isVisible={dockOpen && isActive}
                  initialCommand={tab.initialCommand}
                  onTitleChange={(title) =>
                    dispatch({
                      type: "set_tab_title",
                      projectKey: pKey,
                      tabId: tab.id,
                      title,
                    })
                  }
                  onExit={() =>
                    dispatch({
                      type: "close_tab",
                      projectKey: pKey,
                      tabId: tab.id,
                    })
                  }
                  onNotificationChange={(notification) =>
                    dispatch({
                      type: "set_tab_notification",
                      projectKey: pKey,
                      tabId: tab.id,
                      notification,
                    })
                  }
                />
              </div>
            );
          });
        })}
      </div>
    </div>
  );
}
