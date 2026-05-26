import { describe, expect, it } from "vitest";
import { resolveTerminalWorkspace } from "./resolve-terminal-workspace";
import { NO_PROJECT_KEY } from "@/stores/terminal-store";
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
      { urlSessionId: sessionId, urlProjectId: null, browsePath: null },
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
      { urlSessionId: null, urlProjectId: null, browsePath: null },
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
        urlProjectId: null,
        browsePath: "/repo/.worktrees/feature",
      },
    );
    expect(ctx.cwd).toBe("/repo/.worktrees/feature");
    expect(ctx.projectKey).toBe("parent");
  });

  it("opens browse folders without a registered project under NO_PROJECT_KEY", () => {
    const ctx = resolveTerminalWorkspace(app({}), {
      urlSessionId: null,
      urlProjectId: null,
      browsePath: "/tmp/sandbox",
    });
    expect(ctx.projectKey).toBe(NO_PROJECT_KEY);
    expect(ctx.cwd).toBe("/tmp/sandbox");
  });
});
