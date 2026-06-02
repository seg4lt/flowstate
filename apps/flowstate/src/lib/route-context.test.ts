import { describe, expect, it } from "vitest";
import {
  dockPoolKey,
  routeDockScopeIdFromPathname,
  terminalThreadDockKey,
} from "./route-context";
import { NO_PROJECT_KEY } from "@/stores/terminal-store";

describe("dockPoolKey", () => {
  it("uses session id on thread routes", () => {
    expect(dockPoolKey("sess-a", "proj-1")).toBe("sess-a");
    expect(dockPoolKey(terminalThreadDockKey("term-1"), "proj-1")).toBe(
      "terminal:term-1",
    );
  });

  it("falls back to project key when there is no session", () => {
    expect(dockPoolKey(null, "proj-1")).toBe("proj-1");
    expect(dockPoolKey(null, NO_PROJECT_KEY)).toBe(NO_PROJECT_KEY);
  });
});

describe("routeDockScopeIdFromPathname", () => {
  it("maps terminal routes to terminal dock keys", () => {
    expect(routeDockScopeIdFromPathname("/terminal/abc")).toBe("terminal:abc");
  });
});
