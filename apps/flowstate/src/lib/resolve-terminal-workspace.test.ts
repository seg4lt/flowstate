import { describe, expect, it } from "vitest";
import { resolveTerminalWorkspace } from "./resolve-terminal-workspace";
import { NO_PROJECT_KEY } from "@/stores/terminal-store";
import { terminalThreadDockKey } from "@/lib/route-context";
import type { SessionSummary } from "@/lib/generated/types";

function app(overrides: {
  ready?: boolean;
  activeSessionId?: string | null;
  sessions?: Map<string, SessionSummary>;
  projects?: Array<{ projectId: string; path?: string | null }>;
}) {
  return {
    ready: overrides.ready ?? true,
    activeSessionId: overrides.activeSessionId ?? null,
    sessions: overrides.sessions ?? new Map(),
    archivedSessions: [],
    projects: overrides.projects ?? [],
  };
}

describe("resolveTerminalWorkspace", () => {
  it("uses the session project path for chat threads (including worktrees)", () => {
    const wtProjectId = "wt-proj";
    const sessionId = "sess-1";
    const ctx = resolveTerminalWorkspace(
      app({
        projects: [
          { projectId: "parent", path: "/repo" },
          { projectId: wtProjectId, path: "/repo/.worktrees/feature" },
        ],
        sessions: new Map([
          [
            sessionId,
            {
              sessionId,
              provider: "claude",
              status: "ready",
              createdAt: "",
              updatedAt: "",
              turnCount: 0,
              projectId: wtProjectId,
            },
          ],
        ]),
      }),
      {
        urlSessionId: sessionId,
        urlTerminalId: null,
        urlProjectId: null,
        browsePath: null,
        terminalThreads: [],
      },
    );
    expect(ctx.projectKey).toBe(wtProjectId);
    expect(ctx.cwd).toBe("/repo/.worktrees/feature");
    expect(ctx.resolved).toBe(true);
  });

  it("falls back to activeSessionId when the route has no session param", () => {
    const sessionId = "sess-2";
    const ctx = resolveTerminalWorkspace(
      app({
        activeSessionId: sessionId,
        projects: [{ projectId: "p1", path: "/my/project" }],
        sessions: new Map([
          [
            sessionId,
            {
              sessionId,
              provider: "codex",
              status: "ready",
              createdAt: "",
              updatedAt: "",
              turnCount: 0,
              projectId: "p1",
            },
          ],
        ]),
      }),
      {
        urlSessionId: null,
        urlTerminalId: null,
        urlProjectId: null,
        browsePath: null,
        terminalThreads: [],
      },
    );
    expect(ctx.cwd).toBe("/my/project");
    expect(ctx.sessionId).toBe(sessionId);
  });

  it("prefers browse path over active session", () => {
    const ctx = resolveTerminalWorkspace(
      app({
        activeSessionId: "sess-x",
        projects: [{ projectId: "parent", path: "/repo" }],
        sessions: new Map([
          [
            "sess-x",
            {
              sessionId: "sess-x",
              provider: "claude",
              status: "ready",
              createdAt: "",
              updatedAt: "",
              turnCount: 0,
              projectId: "parent",
            },
          ],
        ]),
      }),
      {
        urlSessionId: null,
        urlTerminalId: null,
        urlProjectId: null,
        browsePath: "/repo/.worktrees/feature",
        terminalThreads: [],
      },
    );
    expect(ctx.cwd).toBe("/repo/.worktrees/feature");
    expect(ctx.projectKey).toBe("parent");
  });

  it("opens browse folders without a registered project under NO_PROJECT_KEY", () => {
    const ctx = resolveTerminalWorkspace(app({}), {
      urlSessionId: null,
      urlTerminalId: null,
      urlProjectId: null,
      browsePath: "/tmp/sandbox",
      terminalThreads: [],
    });
    expect(ctx.projectKey).toBe(NO_PROJECT_KEY);
    expect(ctx.cwd).toBe("/tmp/sandbox");
  });

  it("uses the terminal thread cwd on terminal routes", () => {
    const ctx = resolveTerminalWorkspace(
      app({
        activeSessionId: "stale-chat",
        projects: [{ projectId: "p1", path: "/repo" }],
        sessions: new Map([
          [
            "stale-chat",
            {
              sessionId: "stale-chat",
              provider: "codex",
              status: "ready",
              createdAt: "",
              updatedAt: "",
              turnCount: 0,
              projectId: "other",
            },
          ],
        ]),
      }),
      {
        urlSessionId: null,
        urlTerminalId: "term-1",
        urlProjectId: null,
        browsePath: null,
        terminalThreads: [
          { id: "term-1", projectKey: "p1", cwd: "/repo/.worktrees/feature" },
        ],
      },
    );
    expect(ctx.projectKey).toBe("p1");
    expect(ctx.cwd).toBe("/repo/.worktrees/feature");
    expect(ctx.sessionId).toBe(terminalThreadDockKey("term-1"));
    expect(ctx.resolved).toBe(true);
  });

  it("uses NO_PROJECT_KEY terminal thread cwd on unregistered terminal routes", () => {
    const ctx = resolveTerminalWorkspace(app({}), {
      urlSessionId: null,
      urlTerminalId: "term-general",
      urlProjectId: null,
      browsePath: null,
      terminalThreads: [
        { id: "term-general", projectKey: NO_PROJECT_KEY, cwd: "/tmp/sandbox" },
      ],
    });
    expect(ctx.projectKey).toBe(NO_PROJECT_KEY);
    expect(ctx.cwd).toBe("/tmp/sandbox");
    expect(ctx.sessionId).toBe(terminalThreadDockKey("term-general"));
  });

  it("prefers browse path over terminal routes", () => {
    const ctx = resolveTerminalWorkspace(
      app({ projects: [{ projectId: "parent", path: "/repo" }] }),
      {
        urlSessionId: null,
        urlTerminalId: "term-1",
        urlProjectId: null,
        browsePath: "/repo/subdir",
        terminalThreads: [
          { id: "term-1", projectKey: "other", cwd: "/other" },
        ],
      },
    );
    expect(ctx.projectKey).toBe("parent");
    expect(ctx.cwd).toBe("/repo/subdir");
  });
});
