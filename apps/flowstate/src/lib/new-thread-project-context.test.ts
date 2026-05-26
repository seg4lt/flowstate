import { describe, expect, it } from "vitest";
import { projectIdForNewThreadShortcut } from "./new-thread-project-context";
import { NO_PROJECT_KEY } from "@/stores/terminal-store";

function app(activeSessionId: string | null, projectId?: string | null) {
  return {
    activeSessionId,
    sessions: new Map(
      activeSessionId
        ? [[activeSessionId, { projectId: projectId ?? null }]]
        : [],
    ),
  };
}

describe("projectIdForNewThreadShortcut", () => {
  it("uses the active chat session project when there is no terminal route", () => {
    const projectId = projectIdForNewThreadShortcut(
      app("sess-1", "chat-project"),
      [],
      null,
    );
    expect(projectId).toBe("chat-project");
  });

  it("uses the active terminal thread project over stale active chat state", () => {
    const projectId = projectIdForNewThreadShortcut(
      app("sess-1", "chat-project"),
      [{ id: "term-1", projectKey: "terminal-project" }],
      "term-1",
    );
    expect(projectId).toBe("terminal-project");
  });

  it("returns undefined for NO_PROJECT_KEY terminal threads to create General", () => {
    const projectId = projectIdForNewThreadShortcut(
      app(null),
      [{ id: "term-1", projectKey: NO_PROJECT_KEY }],
      "term-1",
    );
    expect(projectId).toBeUndefined();
  });

  it("returns null when there is no usable shortcut context", () => {
    const projectId = projectIdForNewThreadShortcut(app(null), [], null);
    expect(projectId).toBeNull();
  });
});
