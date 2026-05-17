import { describe, expect, it } from "vitest";
import type { TerminalOscEvent } from "./terminal-osc";
import { parseOscPayload } from "./terminal-osc";
import {
  activityToNotification,
  clearActivityOnView,
  eventSignalsAttention,
  fromBell,
  fromNotification,
  fromProgress,
  fromSubmittedInput,
  fromVisibleOutput,
  reduceOscEventsToActivity,
} from "./terminal-activity";

describe("terminal activity status", () => {
  it("maps progress to loading and sidebar spinner", () => {
    expect(fromProgress(3, "idle")).toBe("loading");
    expect(activityToNotification("loading")).toBe("loading");
  });

  it("resumes loading after needs_attention (Zed)", () => {
    expect(fromProgress(3, "needs_attention")).toBe("loading");
  });

  it("maps progress clear after loading to done", () => {
    expect(fromProgress(0, "loading")).toBe("completed");
    expect(activityToNotification("completed")).toBe("done");
  });

  it("maps progress clear after needs_attention to done (Zed)", () => {
    expect(fromProgress(0, "needs_attention")).toBe("completed");
  });

  it("maps progress pause to needs_attention", () => {
    expect(fromProgress(4, "loading")).toBe("needs_attention");
    expect(activityToNotification("needs_attention")).toBe("unread");
  });

  it("suppresses generic attention notify from idle (shell startup — no active session)", () => {
    expect(
      fromNotification("Claude Code", "Waiting for input", "idle"),
    ).toBe("idle");
  });

  it("allows explicit permission notify from idle to trigger needs_attention", () => {
    expect(
      fromNotification("Claude Code", "Allow this action?", "idle"),
    ).toBe("needs_attention");
  });

  it("suppresses stale 'Waiting for input' notify when already loading (cross-chunk stale)", () => {
    expect(
      fromNotification("Claude Code", "Waiting for input", "loading"),
    ).toBe("loading");
  });

  it("promotes Copilot waiting-for-input while loading to needs_attention", () => {
    expect(
      fromNotification("GitHub Copilot", "Waiting for input", "loading"),
    ).toBe("needs_attention");
    expect(
      reduceOscEventsToActivity(
        [
          { type: "progress", state: 3 },
          { type: "notify", title: "GitHub Copilot", body: "Waiting for input" },
        ],
        "loading",
      ),
    ).toBe("needs_attention");
  });

  it("maps Copilot progress pause (9;4;4) to needs_attention", () => {
    expect(fromProgress(4, "loading")).toBe("needs_attention");
    expect(parseOscPayload("9;4;4;0;GitHub Copilot")).toEqual([
      { type: "progress", state: 4, percent: 0, label: "GitHub Copilot" },
    ]);
  });

  it("suppresses stale 'Waiting for input' notify after progress clear (done)", () => {
    expect(
      fromNotification("Claude Code", "Waiting for input", "completed"),
    ).toBe("completed");
    expect(activityToNotification("completed")).toBe("done");
  });

  it("allows explicit permission notify from completed to trigger needs_attention", () => {
    expect(
      fromNotification("Claude Code", "Allow this action?", "completed"),
    ).toBe("needs_attention");
  });

  it("promotes loading to needs_attention for a new explicit permission notify", () => {
    expect(
      fromNotification("Claude Code", "Allow this action?", "loading"),
    ).toBe("needs_attention");
  });

  it("detects completion in iTerm OSC 9 notify (Zed fixture)", () => {
    expect(fromNotification(undefined, "Task done", "loading")).toBe(
      "completed",
    );
  });

  it("detects Codex completion and approval OSC 9 notifications", () => {
    expect(fromNotification(undefined, "Agent turn complete", "loading")).toBe(
      "completed",
    );
    expect(
      fromNotification(undefined, "Approval requested: git status", "loading"),
    ).toBe("needs_attention");
  });

  it("ignores non-attention notify during loading", () => {
    expect(fromNotification(undefined, "Thinking...", "loading")).toBe(
      "loading",
    );
  });

  it("maps bell during loading to needs_attention", () => {
    expect(fromBell("loading")).toBe("needs_attention");
  });

  it("ignores bell from idle (no active session — shell startup beeps)", () => {
    expect(fromBell("idle")).toBe("idle");
  });

  it("preserves needs_attention on repeat bell", () => {
    expect(fromBell("needs_attention")).toBe("needs_attention");
  });

  it("keeps completed on bell after progress clear (Copilot completion beep)", () => {
    expect(fromBell("completed")).toBe("completed");
  });

  it("maps stale waiting-for-input after needs_attention to done", () => {
    expect(
      fromNotification("GitHub Copilot", "Waiting for input", "needs_attention"),
    ).toBe("completed");
    expect(activityToNotification("completed")).toBe("done");
  });

  it("marks submitted input after attention as loading", () => {
    expect(fromSubmittedInput("yes\r", "needs_attention")).toBe("loading");
    expect(fromSubmittedInput("yes", "needs_attention")).toBe(
      "needs_attention",
    );
    expect(fromSubmittedInput("ls\r", "idle")).toBe("idle");
  });

  it("marks visible text output after attention as loading", () => {
    expect(fromVisibleOutput("needs_attention")).toBe("loading");
    expect(fromVisibleOutput("idle")).toBe("idle");
    expect(fromVisibleOutput("loading")).toBe("loading");
  });

  it("marks done when stale waiting-for-input follows user answer (Copilot)", () => {
    const events: TerminalOscEvent[] = [
      { type: "notify", title: "GitHub Copilot", body: "Waiting for input" },
    ];
    expect(reduceOscEventsToActivity(events, "needs_attention")).toBe("completed");
    expect(fromVisibleOutput("needs_attention")).toBe("loading");
  });

  it("resumes loading when stale attention notify trails progress in the same chunk", () => {
    const events: TerminalOscEvent[] = [
      { type: "progress", state: 3 },
      { type: "notify", title: "Claude Code", body: "Waiting for input" },
    ];
    expect(reduceOscEventsToActivity(events, "needs_attention")).toBe("loading");
  });

  it("keeps loading when progress and bell arrive in one chunk", () => {
    const events: TerminalOscEvent[] = [
      { type: "bell" },
      { type: "progress", state: 3 },
    ];
    expect(reduceOscEventsToActivity(events, "idle")).toBe("loading");
    expect(eventSignalsAttention({ type: "bell" }, events)).toBe(false);
  });

  it("resumes loading after needs_attention when progress restarts", () => {
    expect(fromProgress(3, "needs_attention")).toBe("loading");
    const events: TerminalOscEvent[] = [{ type: "progress", state: 3 }];
    expect(reduceOscEventsToActivity(events, "needs_attention")).toBe("loading");
  });

  it("resumes loading even if stale attention notify is in the same chunk", () => {
    const events: TerminalOscEvent[] = [
      { type: "notify", title: "Claude Code", body: "Waiting for input" },
      { type: "progress", state: 3 },
    ];
    expect(reduceOscEventsToActivity(events, "needs_attention")).toBe("loading");
  });

  it("keeps needs_attention when a new permission follows resumed progress", () => {
    const events: TerminalOscEvent[] = [
      { type: "progress", state: 3 },
      { type: "notify", title: "Claude Code", body: "Allow this action?" },
    ];
    expect(reduceOscEventsToActivity(events, "needs_attention")).toBe(
      "needs_attention",
    );
  });

  it("promotes to needs_attention when permission notify arrives during loading", () => {
    const events: TerminalOscEvent[] = [
      { type: "notify", title: "Claude Code", body: "Waiting for input" },
      { type: "progress", state: 3 },
    ];
    // Zed: progress after notify wins in stream order.
    expect(reduceOscEventsToActivity(events, "loading")).toBe("loading");
  });

  it("promotes to needs_attention when progress precedes permission notify", () => {
    const events: TerminalOscEvent[] = [
      { type: "progress", state: 3 },
      { type: "notify", title: "Claude Code", body: "Allow this action?" },
    ];
    expect(reduceOscEventsToActivity(events, "loading")).toBe("needs_attention");
  });

  it("keeps done when progress clear and bell arrive in one chunk", () => {
    const events: TerminalOscEvent[] = [
      { type: "progress", state: 0 },
      { type: "bell" },
    ];
    expect(reduceOscEventsToActivity(events, "loading")).toBe("completed");
    expect(activityToNotification("completed")).toBe("done");
  });

  it("applies progress clear after notify in one chunk", () => {
    const events: TerminalOscEvent[] = [
      { type: "notify", body: "Waiting for input" },
      { type: "progress", state: 0 },
    ];
    expect(reduceOscEventsToActivity(events, "loading")).toBe("completed");
  });
});

describe("clearActivityOnView", () => {
  it("preserves loading when user focuses the terminal tab", () => {
    expect(clearActivityOnView("loading")).toBe("loading");
    expect(activityToNotification("loading")).toBe("loading");
  });

  it("preserves needs_attention when user focuses the terminal tab", () => {
    expect(clearActivityOnView("needs_attention")).toBe("needs_attention");
    expect(activityToNotification("needs_attention")).toBe("unread");
  });

  it("clears done when user focuses the terminal tab", () => {
    expect(clearActivityOnView("completed")).toBe("idle");
  });
});
