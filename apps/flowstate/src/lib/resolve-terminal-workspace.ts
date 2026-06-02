import type { SessionSummary } from "@/lib/generated/types";
import { terminalThreadDockKey } from "@/lib/route-context";
import { samePath, normPath } from "@/lib/worktree-utils";
import { NO_PROJECT_KEY } from "@/stores/terminal-store";

export interface TerminalWorkspaceContext {
  projectKey: string;
  cwd: string | null;
  resolved: boolean;
  sessionId: string | null;
}

interface ProjectRecord {
  projectId: string;
  path?: string | null;
}

interface AppSlice {
  ready: boolean;
  activeSessionId: string | null;
  sessions: Map<string, SessionSummary>;
  archivedSessions: SessionSummary[];
  projects: ProjectRecord[];
}

interface TerminalThreadRecord {
  id: string;
  projectKey: string;
  cwd: string;
}

function findSession(
  app: AppSlice,
  sessionId: string,
): SessionSummary | undefined {
  return (
    app.sessions.get(sessionId) ??
    app.archivedSessions.find((s) => s.sessionId === sessionId)
  );
}

function projectForSession(
  app: AppSlice,
  session: SessionSummary,
): ProjectRecord | undefined {
  if (!session.projectId) return undefined;
  return app.projects.find((p) => p.projectId === session.projectId);
}

function projectByPath(
  app: AppSlice,
  path: string,
): ProjectRecord | undefined {
  return app.projects.find((p) => samePath(p.path, path));
}

function parentProjectForPath(
  app: AppSlice,
  path: string,
): ProjectRecord | undefined {
  const normalized = normPath(path);
  if (!normalized) return undefined;
  return app.projects.find((p) => {
    const base = normPath(p.path);
    if (!base || samePath(base, normalized)) return false;
    return (
      normalized.startsWith(`${base}/`) || normalized.startsWith(`${base}\\`)
    );
  });
}

function workspaceFromBrowse(
  app: AppSlice,
  browsePath: string,
): TerminalWorkspaceContext {
  const cwd = normPath(browsePath);
  if (!cwd) {
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: app.ready,
      sessionId: null,
    };
  }

  const exact = projectByPath(app, cwd);
  if (exact) {
    return {
      projectKey: exact.projectId,
      cwd: exact.path ?? cwd,
      resolved: app.ready,
      sessionId: null,
    };
  }

  const parent = parentProjectForPath(app, cwd);
  if (parent) {
    return {
      projectKey: parent.projectId,
      cwd,
      resolved: app.ready,
      sessionId: null,
    };
  }

  return {
    projectKey: NO_PROJECT_KEY,
    cwd,
    resolved: app.ready,
    sessionId: null,
  };
}

function workspaceFromSession(
  app: AppSlice,
  sessionId: string,
): TerminalWorkspaceContext {
  if (!app.ready) {
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: false,
      sessionId,
    };
  }

  const session = findSession(app, sessionId);
  if (!session) {
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: false,
      sessionId,
    };
  }

  if (!session.projectId) {
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: true,
      sessionId,
    };
  }

  const project = projectForSession(app, session);
  if (!project) {
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: true,
      sessionId,
    };
  }

  return {
    projectKey: project.projectId,
    cwd: project.path ?? null,
    resolved: true,
    sessionId,
  };
}

function workspaceFromProjectId(
  app: AppSlice,
  projectId: string,
): TerminalWorkspaceContext {
  if (!app.ready) {
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: false,
      sessionId: null,
    };
  }

  const project = app.projects.find((p) => p.projectId === projectId);
  if (!project) {
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: true,
      sessionId: null,
    };
  }

  return {
    projectKey: project.projectId,
    cwd: project.path ?? null,
    resolved: true,
    sessionId: null,
  };
}

function workspaceFromTerminalThread(
  terminalThreads: TerminalThreadRecord[],
  terminalId: string,
): TerminalWorkspaceContext | null {
  const thread = terminalThreads.find((t) => t.id === terminalId);
  if (!thread) return null;
  return {
    projectKey: thread.projectKey,
    cwd: thread.cwd || null,
    resolved: true,
    sessionId: terminalThreadDockKey(terminalId),
  };
}

/**
 * Resolve which project tab pool and cwd the bottom terminal dock should
 * use for the user's current UI context (route, active thread, browse path).
 */
export function resolveTerminalWorkspace(
  app: AppSlice,
  opts: {
    urlSessionId: string | null;
    urlTerminalId: string | null;
    urlProjectId: string | null;
    browsePath: string | null;
    terminalThreads: TerminalThreadRecord[];
  },
): TerminalWorkspaceContext {
  const browse = normPath(opts.browsePath);
  if (browse) {
    return workspaceFromBrowse(app, browse);
  }

  if (opts.urlTerminalId) {
    const terminalWorkspace = workspaceFromTerminalThread(
      opts.terminalThreads,
      opts.urlTerminalId,
    );
    if (terminalWorkspace) return terminalWorkspace;
    return {
      projectKey: NO_PROJECT_KEY,
      cwd: null,
      resolved: false,
      sessionId: terminalThreadDockKey(opts.urlTerminalId),
    };
  }

  if (opts.urlSessionId) {
    return workspaceFromSession(app, opts.urlSessionId);
  }

  if (app.activeSessionId) {
    return workspaceFromSession(app, app.activeSessionId);
  }

  if (opts.urlProjectId) {
    return workspaceFromProjectId(app, opts.urlProjectId);
  }

  return {
    projectKey: NO_PROJECT_KEY,
    cwd: null,
    resolved: app.ready,
    sessionId: null,
  };
}
