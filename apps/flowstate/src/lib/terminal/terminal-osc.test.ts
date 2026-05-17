import { describe, expect, it } from "vitest";
import { TerminalOscParser, parseOscPayload } from "./terminal-osc";

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function feedWhole(parser: TerminalOscParser, s: string) {
  return parser.feed(enc(s));
}

function feedSplit(parser: TerminalOscParser, s: string, splitAt: number) {
  const bytes = enc(s);
  const first = parser.feed(bytes.slice(0, splitAt));
  const second = parser.feed(bytes.slice(splitAt));
  return {
    output: concat(first.output, second.output),
    events: [...first.events, ...second.events],
  };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

describe("parseOscPayload", () => {
  it("parses OSC 9;4 progress and clear", () => {
    expect(parseOscPayload("9;4;3")).toEqual([{ type: "progress", state: 3 }]);
    expect(parseOscPayload("9;4;1;50")).toEqual([
      { type: "progress", state: 1, percent: 50 },
    ]);
    expect(parseOscPayload("9;4;0")).toEqual([{ type: "progress", state: 0 }]);
  });

  it("does not treat 9;4;0 as notify", () => {
    const events = parseOscPayload("9;4;0");
    expect(events).toEqual([{ type: "progress", state: 0 }]);
    expect(events.some((e) => e.type === "notify")).toBe(false);
  });

  it("parses ConEmu tab title", () => {
    expect(parseOscPayload('9;3;"my title"')).toEqual([
      { type: "tab_title", title: "my title" },
    ]);
  });

  it("parses Copilot-style ConEmu progress signals", () => {
    expect(parseOscPayload("9;4;3;25;GitHub Copilot")).toEqual([
      { type: "progress", state: 3, percent: 25, label: "GitHub Copilot" },
    ]);
    expect(parseOscPayload("9;4;0;100;GitHub Copilot")).toEqual([
      { type: "progress", state: 0, percent: 100, label: "GitHub Copilot" },
    ]);
  });

  it("parses iTerm2 OSC 9 notify", () => {
    expect(parseOscPayload("9;Task done")).toEqual([
      { type: "notify", body: "Task done" },
    ]);
  });

  it("parses Codex OSC 9 notifications", () => {
    expect(parseOscPayload("9;Approval requested: sed -n ...")).toEqual([
      { type: "notify", body: "Approval requested: sed -n ..." },
    ]);
    expect(parseOscPayload("9;Agent turn complete")).toEqual([
      { type: "notify", body: "Agent turn complete" },
    ]);
  });

  it("parses Kitty OSC 99 notify (Zed fixture)", () => {
    expect(
      parseOscPayload("99;i=1:d=0;Claude Code;Waiting for input"),
    ).toEqual([
      {
        type: "notify",
        title: "Claude Code",
        body: "Waiting for input",
      },
    ]);
  });

  it("parses OSC 777 notify with semicolons in body", () => {
    expect(parseOscPayload("777;notify;Claude Code;Waiting for input")).toEqual([
      {
        type: "notify",
        title: "Claude Code",
        body: "Waiting for input",
      },
    ]);
    expect(parseOscPayload("777;notify;Title;Body;extra")).toEqual([
      { type: "notify", title: "Title", body: "Body;extra" },
    ]);
  });
});

describe("TerminalOscParser", () => {
  it("passes through OSC 0 title sequences", () => {
    const parser = new TerminalOscParser();
    const seq = "\x1b]0;window title\x07hello";
    const { output, events } = feedWhole(parser, seq);
    expect(events).toEqual([]);
    expect(new TextDecoder().decode(output)).toBe("\x1b]0;window title\x07hello");
  });

  it("strips OSC 9;4 progress", () => {
    const parser = new TerminalOscParser();
    const { output, events } = feedWhole(parser, "\x1b]9;4;3\x07ok");
    expect(events).toEqual([{ type: "progress", state: 3 }]);
    expect(new TextDecoder().decode(output)).toBe("ok");
  });

  it("strips OSC 9 notify", () => {
    const parser = new TerminalOscParser();
    const { output, events } = feedWhole(parser, "\x1b]9;Needs review\x07");
    expect(events).toEqual([{ type: "notify", body: "Needs review" }]);
    expect(output.length).toBe(0);
  });

  it("emits bell but keeps BEL in output", () => {
    const parser = new TerminalOscParser();
    const { output, events } = feedWhole(parser, "a\x07b");
    expect(events).toEqual([{ type: "bell" }]);
    expect(Array.from(output)).toEqual([0x61, 0x07, 0x62]);
  });

  it("handles OSC split across PTY chunks", () => {
    const parser = new TerminalOscParser();
    const seq = "\x1b]9;4;1;50\x07done";
    const { output, events } = feedSplit(parser, seq, 4);
    expect(events).toEqual([{ type: "progress", state: 1, percent: 50 }]);
    expect(new TextDecoder().decode(output)).toBe("done");
  });

  it("handles ST-terminated OSC 777", () => {
    const parser = new TerminalOscParser();
    const { output, events } = feedWhole(
      parser,
      "\x1b]777;notify;Hi;There\x1b\\",
    );
    expect(events).toEqual([{ type: "notify", title: "Hi", body: "There" }]);
    expect(output.length).toBe(0);
  });

  it("handles ST-terminated OSC with unicode title (Zed fixture)", () => {
    const parser = new TerminalOscParser();
    const { output, events } = feedWhole(parser, "\x1b]2;\xe6\x9c\xab\x1b\\");
    expect(events).toEqual([]);
    expect(new TextDecoder().decode(output)).toBe("\x1b]2;\xe6\x9c\xab\x1b\\");
  });

  it("strips Codex tmux DCS-wrapped OSC 9 notifications", () => {
    const parser = new TerminalOscParser();
    const { output, events } = feedWhole(
      parser,
      "\x1bPtmux;\x1b\x1b]9;Approval requested: git status\x07\x1b\\after",
    );
    expect(events).toEqual([
      { type: "notify", body: "Approval requested: git status" },
    ]);
    expect(new TextDecoder().decode(output)).toBe("after");
  });

  it("passes through non-tmux DCS payloads", () => {
    const parser = new TerminalOscParser();
    const seq = "\x1bPabc\x1b\\ok";
    const { output, events } = feedWhole(parser, seq);
    expect(events).toEqual([]);
    expect(new TextDecoder().decode(output)).toBe(seq);
  });
});
