import { describe, expect, it } from "vitest";
import { resolvePasteOutcome } from "./terminalAdapter";

describe("resolvePasteOutcome", () => {
  it("treats native text paste as handled", () => {
    expect(resolvePasteOutcome("text", false)).toBe("handled");
    expect(resolvePasteOutcome("text", true)).toBe("handled");
  });

  it("forwards plain Ctrl+V for image-only clipboard content", () => {
    expect(resolvePasteOutcome("forward_ctrl_v", true)).toBe("forward_ctrl_v");
  });

  it("does not forward image-only clipboard content for other paste shortcuts", () => {
    expect(resolvePasteOutcome("forward_ctrl_v", false)).toBe("empty");
  });

  it("leaves empty clipboard content empty", () => {
    expect(resolvePasteOutcome("empty", false)).toBe("empty");
    expect(resolvePasteOutcome("empty", true)).toBe("empty");
  });
});
