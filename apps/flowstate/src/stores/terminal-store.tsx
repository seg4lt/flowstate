import * as React from "react";

// Integrated-terminal state. Scope: the dock's OPEN flag is now
// per-session (each thread independently remembers whether its
// dock is up), with a global fallback (`defaultDockOpen`) used by
// screens that have no active session (home, project view). Height
// stays global (persists to localStorage). The tab set is keyed by
// dock pool id (`sessionId` on thread routes, else `projectKey` on
// home/project screens) so each thread keeps its own dock tabs. A
// folder-less session uses NO_PROJECT_KEY.
//
// The store owns tab METADATA only — WASM terminals (Ghostty VT + Rust PTY)
// are mounted by TerminalTab. Background tabs stay mounted but hidden via
// mounted but `display:none`, which lets the terminal renderer's built-in
// IntersectionObserver skip painting them. The PTY reader keeps
// running on the Rust side regardless, so a long `cargo build`
// doesn't freeze when the user switches to a sibling tab.
//
// All projects' tabs stay mounted (hidden via display:none) so
// switching threads/projects doesn't kill PTYs. Tabs are pruned
// when a project is deleted or its last active session is
// archived/deleted (see TerminalDock's prune_projects effect).

export const NO_PROJECT_KEY = "__none__";

/** Per-tab notification state surfaced in the sidebar.
 *  - "loading": terminal reported progress / still starting.
 *  - "unread":  PTY data arrived while the tab was hidden — "Needs Review".
 *  - "done":    The shell process exited.
 *  - null:      Idle / no notification to show. */
export type TerminalNotification = "loading" | "unread" | "done" | null;

export interface TerminalTab {
  /** Stable local id for React keys and store lookups. */
  id: string;
  /** Absolute path the shell was started in; also the dock title. */
  cwd: string;
  /** Display title — starts from cwd basename, shell may overwrite
   *  via OSC 2 (TerminalTab dispatches `set_tab_title` on change). */
  title: string;
  /** Sidebar notification badge state. */
  notification: TerminalNotification;
  /** Optional shell command written to the PTY immediately after it
   *  starts (e.g. "npm run dev\r"). Sent once and never repeated. */
  initialCommand?: string;
}

/** A full-screen terminal that occupies the main content area like a
 *  chat thread. Distinct from dock `TerminalTab` entries — these get
 *  their own `/terminal/$id` route, appear in the sidebar alongside
 *  threads, and are closed by the user (not pruned by project). */
export interface TerminalThread {
  id: string;
  /** Stable creation timestamp used for initial sidebar ordering. */
  createdAt: string;
  /** Runtime PTY id backing this terminal, once the renderer has attached. */
  ptyId?: string;
  /** Project this terminal was opened in, or NO_PROJECT_KEY for General. */
  projectKey: string;
  /** Working directory the shell was started in. */
  cwd: string;
  /** Display title shown in the sidebar. */
  title: string;
  /** True after the user explicitly renames the terminal. Shell OSC
   *  title updates should not overwrite that manual label. */
  titleLocked: boolean;
  /** Sidebar notification badge state. */
  notification: TerminalNotification;
  /** Chat session this terminal destructively replaced, if any. */
  replacedSessionId?: string;
  /** Captured sidebar sort order from the replaced chat row. */
  sortOrder?: number | null;
  /** Set when an agent opened this terminal via `terminal_open`. */
  agentSessionId?: string;
  /** Optional shell command written to the PTY immediately after it
   *  starts (e.g. "npm run dev\r"). Sent once and never repeated. */
  initialCommand?: string;
  /** True when this row was restored from durable UI state. */
  restored?: boolean;
}

export interface TerminalArchive {
  id: string;
  title: string;
  projectKey: string;
  cwd: string;
  markdown: string;
  archivedAt: string;
}

interface ProjectTerminalState {
  tabs: TerminalTab[];
  activeTabIndex: number;
}

interface TerminalState {
  /** Global fallback for screens without an active session (home,
   *  /browse, project view). Persisted under DOCK_OPEN_KEY, so
   *  "dock was up when I last quit" still round-trips across app
   *  restarts on the home screen. */
  defaultDockOpen: boolean;
  /** Per-session dock open flag. When an entry exists it is the
   *  authoritative answer for that session (explicit user choice);
   *  when absent, the session is treated as closed. `defaultDockOpen`
   *  only applies to session-less screens (see `selectDockOpen`), so
   *  a new thread never auto-inherits an "open" state the user set
   *  elsewhere. In-memory only — restart loses per-session flags,
   *  which matches the "transient UI" scope. */
  dockOpenBySession: Map<string, boolean>;
  dockHeight: number;
  projects: Map<string, ProjectTerminalState>;
  /** Full-screen terminal threads — each has its own route. */
  terminalThreads: TerminalThread[];
  /** Read-only markdown snapshots of terminal threads. */
  archivedTerminalThreads: TerminalArchive[];
}

type TerminalAction =
  | { type: "toggle_dock"; sessionId: string | null }
  | { type: "set_dock_open"; open: boolean; sessionId: string | null }
  | { type: "set_dock_height"; height: number }
  | { type: "open_tab"; projectKey: string; cwd: string; initialCommand?: string }
  | { type: "close_tab"; projectKey: string; tabId: string }
  | { type: "set_active_tab"; projectKey: string; tabId: string }
  | { type: "set_tab_title"; projectKey: string; tabId: string; title: string }
  | { type: "set_tab_notification"; projectKey: string; tabId: string; notification: TerminalNotification }
  | { type: "prune_projects"; keep: Set<string> }
  | { type: "prune_sessions"; keep: Set<string> }
  | { type: "open_terminal_thread"; id: string; projectKey: string; cwd: string; title: string; initialCommand?: string; replacedSessionId?: string; sortOrder?: number | null; agentSessionId?: string }
  | { type: "close_terminal_thread"; id: string }
  | { type: "archive_terminal_thread"; id: string; archive: TerminalArchive }
  | { type: "delete_terminal_archive"; id: string }
  | { type: "set_terminal_thread_pty_id"; id: string; ptyId: string | null }
  | { type: "set_terminal_thread_title"; id: string; title: string }
  | { type: "rename_terminal_thread"; id: string; title: string }
  | { type: "set_terminal_thread_notification"; id: string; notification: TerminalNotification }
  | { type: "set_terminal_thread_sort_orders"; orders: Record<string, number> };

const DOCK_OPEN_KEY = "flowstate:terminal-dock-open";
const DOCK_HEIGHT_KEY = "flowstate:terminal-dock-height";
const TERMINAL_THREADS_KEY = "flowstate:terminal-threads";
const TERMINAL_ARCHIVES_KEY = "flowstate:terminal-archives";
const DOCK_DEFAULT_HEIGHT = 320;
const DOCK_MIN_HEIGHT = 120;
const DOCK_MAX_HEIGHT = 900;

function readTerminalThreads(): TerminalThread[] {
  try {
    const raw = window.localStorage.getItem(TERMINAL_THREADS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): TerminalThread[] => {
      if (
        !item ||
        typeof item.id !== "string" ||
        typeof item.projectKey !== "string" ||
        typeof item.cwd !== "string"
      ) {
        return [];
      }
      return [
        {
          id: item.id,
          createdAt:
            typeof item.createdAt === "string" &&
            !Number.isNaN(new Date(item.createdAt).getTime())
              ? item.createdAt
              : new Date(0).toISOString(),
          projectKey: item.projectKey,
          cwd: item.cwd,
          title: typeof item.title === "string" && item.title.trim()
            ? item.title
            : basename(item.cwd) || "Terminal",
          titleLocked: item.titleLocked === true,
          // A restored terminal starts a fresh PTY when TerminalTab mounts.
          notification: null,
          replacedSessionId:
            typeof item.replacedSessionId === "string"
              ? item.replacedSessionId
              : undefined,
          sortOrder:
            typeof item.sortOrder === "number" || item.sortOrder === null
              ? item.sortOrder
              : undefined,
          agentSessionId:
            typeof item.agentSessionId === "string"
              ? item.agentSessionId
              : undefined,
          initialCommand:
            typeof item.initialCommand === "string"
              ? item.initialCommand
              : undefined,
          restored: true,
        },
      ];
    });
  } catch {
    return [];
  }
}

function readTerminalArchives(): TerminalArchive[] {
  try {
    const raw = window.localStorage.getItem(TERMINAL_ARCHIVES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): TerminalArchive[] => {
      if (
        !item ||
        typeof item.id !== "string" ||
        typeof item.title !== "string" ||
        typeof item.projectKey !== "string" ||
        typeof item.cwd !== "string" ||
        typeof item.markdown !== "string" ||
        typeof item.archivedAt !== "string"
      ) {
        return [];
      }
      return [
        {
          id: item.id,
          title: item.title,
          projectKey: item.projectKey,
          cwd: item.cwd,
          markdown: item.markdown,
          archivedAt: item.archivedAt,
        },
      ];
    });
  } catch {
    return [];
  }
}

function readInitial(): TerminalState {
  // Persisting `defaultDockOpen` is safe: TerminalDock's auto-spawn
  // effect is gated on a false→true transition of `dockOpen` or a
  // project switch, so a restored "open" on launch won't resurrect
  // a throwaway shell — the dock just appears empty until the user
  // hits the "+" button or toggles it closed.
  let defaultDockOpen = false;
  let dockHeight = DOCK_DEFAULT_HEIGHT;
  try {
    defaultDockOpen = window.localStorage.getItem(DOCK_OPEN_KEY) === "1";
    const saved = window.localStorage.getItem(DOCK_HEIGHT_KEY);
    if (saved) {
      const parsed = Number.parseInt(saved, 10);
      if (!Number.isNaN(parsed)) {
        dockHeight = Math.max(
          DOCK_MIN_HEIGHT,
          Math.min(DOCK_MAX_HEIGHT, parsed),
        );
      }
    }
  } catch {
    // localStorage can throw in private mode; stick with defaults.
  }
  return {
    defaultDockOpen,
    dockOpenBySession: new Map(),
    dockHeight,
    projects: new Map(),
    terminalThreads: readTerminalThreads(),
    archivedTerminalThreads: readTerminalArchives(),
  };
}

/**
 * Resolve the effective dock-open flag for a given session. When
 * sessionId is null (home / project page / any route without an
 * active session) callers get the global default. When an entry
 * exists in the per-session map it's the authoritative answer for
 * that thread. Sessions without an explicit choice default to
 * closed — the global `defaultDockOpen` is intentionally NOT used
 * as a fallback here, so a fresh thread (or any thread after a
 * reload, since per-session state is in-memory only) never inherits
 * an "open" state the user never asked for on that thread.
 */
export function selectDockOpen(
  state: TerminalState,
  sessionId: string | null,
): boolean {
  if (sessionId === null) return state.defaultDockOpen;
  const sessionValue = state.dockOpenBySession.get(sessionId);
  return sessionValue ?? false;
}

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function terminalReducer(
  state: TerminalState,
  action: TerminalAction,
): TerminalState {
  switch (action.type) {
    case "toggle_dock": {
      if (action.sessionId === null) {
        return { ...state, defaultDockOpen: !state.defaultDockOpen };
      }
      // Toggle relative to the effective value — if the session
      // has no override, flip the global default for this session
      // (which is what the user sees, so it's what "toggle" must
      // act on).
      const current = selectDockOpen(state, action.sessionId);
      const dockOpenBySession = new Map(state.dockOpenBySession);
      dockOpenBySession.set(action.sessionId, !current);
      return { ...state, dockOpenBySession };
    }
    case "set_dock_open": {
      if (action.sessionId === null) {
        return { ...state, defaultDockOpen: action.open };
      }
      const dockOpenBySession = new Map(state.dockOpenBySession);
      dockOpenBySession.set(action.sessionId, action.open);
      return { ...state, dockOpenBySession };
    }
    case "set_dock_height":
      return {
        ...state,
        dockHeight: Math.max(
          DOCK_MIN_HEIGHT,
          Math.min(DOCK_MAX_HEIGHT, action.height),
        ),
      };
    case "open_tab": {
      // Refuse to create a project-scoped tab without a resolved
      // path. An empty cwd flows into TerminalTab as a prop, and
      // because the tab's stored cwd is frozen at creation, a later
      // resolution would make the prop change and re-spawn the pty.
      // NO_PROJECT_KEY intentionally stores "" — the Rust side
      // treats that as $HOME (see pty.rs open()).
      if (action.projectKey !== NO_PROJECT_KEY && !action.cwd) {
        return state;
      }
      const projects = new Map(state.projects);
      const current = projects.get(action.projectKey) ?? {
        tabs: [],
        activeTabIndex: 0,
      };
      const title = basename(action.cwd) || "shell";
      const newTab: TerminalTab = {
        id: crypto.randomUUID(),
        cwd: action.cwd,
        title,
        notification: null,
        initialCommand: action.initialCommand,
      };
      projects.set(action.projectKey, {
        tabs: [...current.tabs, newTab],
        activeTabIndex: current.tabs.length,
      });
      return { ...state, projects };
    }
    case "close_tab": {
      const current = state.projects.get(action.projectKey);
      if (!current) return state;
      const idx = current.tabs.findIndex((t) => t.id === action.tabId);
      if (idx === -1) return state;
      const tabs = current.tabs.filter((_, i) => i !== idx);
      const projects = new Map(state.projects);
      let defaultDockOpen = state.defaultDockOpen;
      let dockOpenBySession = state.dockOpenBySession;
      if (tabs.length === 0) {
        projects.delete(action.projectKey);
        // If no project has any tabs left, fold the dock everywhere.
        // The auto-spawn guard in TerminalDock would already block a
        // resurrect, but folding gives the user the "close all = dock
        // hides" gesture from the pre-per-session model. We clear
        // both the global default and any per-session overrides so
        // no stale "open" override resurrects the empty dock when
        // the user navigates between threads.
        if (projects.size === 0) {
          defaultDockOpen = false;
          dockOpenBySession = new Map();
        }
      } else {
        const activeTabIndex = Math.min(
          current.activeTabIndex > idx
            ? current.activeTabIndex - 1
            : current.activeTabIndex,
          tabs.length - 1,
        );
        projects.set(action.projectKey, { tabs, activeTabIndex });
      }
      return { ...state, projects, defaultDockOpen, dockOpenBySession };
    }
    case "set_active_tab": {
      const current = state.projects.get(action.projectKey);
      if (!current) return state;
      const idx = current.tabs.findIndex((t) => t.id === action.tabId);
      if (idx === -1 || idx === current.activeTabIndex) return state;
      const projects = new Map(state.projects);
      projects.set(action.projectKey, { ...current, activeTabIndex: idx });
      return { ...state, projects };
    }
    case "set_tab_notification": {
      const current = state.projects.get(action.projectKey);
      if (!current) return state;
      const idx = current.tabs.findIndex((t) => t.id === action.tabId);
      if (idx === -1) return state;
      if (current.tabs[idx].notification === action.notification) return state;
      const tabs = current.tabs.slice();
      tabs[idx] = { ...tabs[idx], notification: action.notification };
      const projects = new Map(state.projects);
      projects.set(action.projectKey, { ...current, tabs });
      return { ...state, projects };
    }
    case "set_tab_title": {
      const current = state.projects.get(action.projectKey);
      if (!current) return state;
      const idx = current.tabs.findIndex((t) => t.id === action.tabId);
      if (idx === -1) return state;
      const tabs = current.tabs.slice();
      tabs[idx] = { ...tabs[idx], title: action.title };
      const projects = new Map(state.projects);
      projects.set(action.projectKey, { ...current, tabs });
      return { ...state, projects };
    }
    case "prune_projects": {
      // Fast path: every existing key is either NO_PROJECT_KEY or in
      // `keep`, so nothing would be dropped. Returning `state` here is
      // critical for the snapshot path — TerminalDock re-fires this
      // dispatch on every snapshot, and if we returned a new state
      // object whenever the keep set merely *re-equals* the current
      // membership we'd notify every consumer for no reason.
      let allKept = true;
      for (const key of state.projects.keys()) {
        if (key !== NO_PROJECT_KEY && !action.keep.has(key)) {
          allKept = false;
          break;
        }
      }
      if (allKept) return state;
      const projects = new Map<string, ProjectTerminalState>();
      for (const [key, val] of state.projects) {
        if (key === NO_PROJECT_KEY || action.keep.has(key)) {
          projects.set(key, val);
        }
      }
      return { ...state, projects };
    }
    case "prune_sessions": {
      // Same logic as prune_projects: bail on a no-op so we don't
      // churn TerminalProvider's context value on every snapshot.
      let allKept = true;
      for (const sid of state.dockOpenBySession.keys()) {
        if (!action.keep.has(sid)) {
          allKept = false;
          break;
        }
      }
      if (allKept) return state;
      const dockOpenBySession = new Map<string, boolean>();
      for (const [sid, open] of state.dockOpenBySession) {
        if (action.keep.has(sid)) dockOpenBySession.set(sid, open);
      }
      return { ...state, dockOpenBySession };
    }
    case "open_terminal_thread": {
      if (state.terminalThreads.some((t) => t.id === action.id)) {
        return state;
      }
      const thread: TerminalThread = {
        id: action.id,
        createdAt: new Date().toISOString(),
        projectKey: action.projectKey,
        cwd: action.cwd,
        title: action.title,
        titleLocked: false,
        notification: null,
        replacedSessionId: action.replacedSessionId,
        sortOrder: action.sortOrder,
        agentSessionId: action.agentSessionId,
        initialCommand: action.initialCommand,
      };
      return { ...state, terminalThreads: [...state.terminalThreads, thread] };
    }
    case "close_terminal_thread":
      return {
        ...state,
        terminalThreads: state.terminalThreads.filter((t) => t.id !== action.id),
      };
    case "archive_terminal_thread":
      return {
        ...state,
        terminalThreads: state.terminalThreads.filter((t) => t.id !== action.id),
        archivedTerminalThreads: [
          action.archive,
          ...state.archivedTerminalThreads.filter(
            (archive) => archive.id !== action.archive.id,
          ),
        ],
      };
    case "delete_terminal_archive":
      return {
        ...state,
        archivedTerminalThreads: state.archivedTerminalThreads.filter(
          (archive) => archive.id !== action.id,
        ),
      };
    case "set_terminal_thread_pty_id":
      return {
        ...state,
        terminalThreads: state.terminalThreads.map((t) =>
          t.id === action.id ? { ...t, ptyId: action.ptyId ?? undefined } : t,
        ),
      };
    case "set_terminal_thread_title":
      return {
        ...state,
        terminalThreads: state.terminalThreads.map((t) =>
          t.id === action.id && !t.titleLocked
            ? { ...t, title: action.title }
            : t,
        ),
      };
    case "rename_terminal_thread": {
      const title = action.title.trim();
      if (!title) return state;
      return {
        ...state,
        terminalThreads: state.terminalThreads.map((t) =>
          t.id === action.id ? { ...t, title, titleLocked: true } : t,
        ),
      };
    }
    case "set_terminal_thread_notification":
      return {
        ...state,
        terminalThreads: state.terminalThreads.map((t) =>
          t.id === action.id ? { ...t, notification: action.notification } : t,
        ),
      };
    case "set_terminal_thread_sort_orders":
      return {
        ...state,
        terminalThreads: state.terminalThreads.map((t) =>
          Object.prototype.hasOwnProperty.call(action.orders, t.id)
            ? { ...t, sortOrder: action.orders[t.id] }
            : t,
        ),
      };
    default:
      return state;
  }
}

interface TerminalContextValue {
  state: TerminalState;
  dispatch: React.Dispatch<TerminalAction>;
}

const TerminalContext = React.createContext<TerminalContextValue | null>(null);

export function TerminalProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = React.useReducer(terminalReducer, undefined, readInitial);

  // Only the global default is persisted. Per-session overrides
  // are intentionally in-memory (they clear on reload), so we
  // don't accumulate one localStorage key per session the user
  // has ever opened.
  React.useEffect(() => {
    try {
      window.localStorage.setItem(
        DOCK_OPEN_KEY,
        state.defaultDockOpen ? "1" : "0",
      );
    } catch {
      // ignore
    }
  }, [state.defaultDockOpen]);

  React.useEffect(() => {
    try {
      window.localStorage.setItem(DOCK_HEIGHT_KEY, String(state.dockHeight));
    } catch {
      // ignore
    }
  }, [state.dockHeight]);

  React.useEffect(() => {
    try {
      window.localStorage.setItem(
        TERMINAL_THREADS_KEY,
        JSON.stringify(
          state.terminalThreads.map(
            ({
              id,
              createdAt,
              projectKey,
              cwd,
              title,
              titleLocked,
              replacedSessionId,
              sortOrder,
              agentSessionId,
            }) => ({
              id,
              createdAt,
              projectKey,
              cwd,
              title,
              titleLocked,
              replacedSessionId,
              sortOrder,
              agentSessionId,
            }),
          ),
        ),
      );
    } catch {
      // ignore
    }
  }, [state.terminalThreads]);

  React.useEffect(() => {
    try {
      window.localStorage.setItem(
        TERMINAL_ARCHIVES_KEY,
        JSON.stringify(state.archivedTerminalThreads),
      );
    } catch {
      // ignore
    }
  }, [state.archivedTerminalThreads]);

  const value = React.useMemo(() => ({ state, dispatch }), [state]);
  return (
    <TerminalContext.Provider value={value}>{children}</TerminalContext.Provider>
  );
}

export function useTerminal(): TerminalContextValue {
  const ctx = React.useContext(TerminalContext);
  if (!ctx) throw new Error("useTerminal must be used within TerminalProvider");
  return ctx;
}
