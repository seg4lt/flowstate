/** Streaming OSC/BEL parser for integrated-terminal PTY output.
 *
 * Intercepts agent-specific sequences (ConEmu 9;4 progress, iTerm2 OSC 9
 * notify, Ghostty 777, Kitty 99, tmux DCS-wrapped OSC 9, BEL) before they
 * reach the terminal renderer. Window title sequences (OSC 0/1/2) pass through
 * for Ghostty to render. */

export type ProgressState = 0 | 1 | 2 | 3 | 4;

export type TerminalOscEvent =
  | { type: "progress"; state: ProgressState; percent?: number; label?: string }
  | { type: "notify"; title?: string; body: string }
  | { type: "bell" }
  | { type: "tab_title"; title: string };

const ESC = 0x1b;
const BEL = 0x07;
/** Max OSC payload bytes before truncation (matches vte). */
const MAX_OSC_RAW = 1024;

type ParserMode = "normal" | "escape" | "osc" | "osc_st" | "dcs" | "dcs_st";

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function joinOscParams(parts: string[]): string {
  return parts.join(";").trim();
}

/** OSC 0/1/2 — let Ghostty handle titles. */
function shouldPassThroughOsc(payload: string): boolean {
  return /^[012];/.test(payload);
}

function isOscC0Ignored(byte: number): boolean {
  return (
    (byte >= 0x00 && byte <= 0x06) ||
    (byte >= 0x08 && byte <= 0x17) ||
    byte === 0x19 ||
    (byte >= 0x1c && byte <= 0x1f)
  );
}

export function parseOscPayload(payload: string): TerminalOscEvent[] {
  const parts = payload.split(";");

  // ConEmu / Windows Terminal progress — must beat generic OSC 9 notify.
  if (parts[0] === "9" && parts[1] === "4" && parts.length >= 3) {
    const stateRaw = Number.parseInt(parts[2] ?? "", 10);
    if (stateRaw >= 0 && stateRaw <= 4) {
      const percentRaw = parts[3] ? Number.parseInt(parts[3], 10) : Number.NaN;
      const label = joinOscParams(parts.slice(4));
      return [
        {
          type: "progress",
          state: stateRaw as ProgressState,
          percent: Number.isFinite(percentRaw)
            ? Math.min(100, Math.max(0, percentRaw))
            : undefined,
          label: label.length > 0 ? unquote(label) : undefined,
        },
      ];
    }
  }

  if (parts[0] === "9" && parts[1] === "3" && parts.length >= 3) {
    const title = unquote(joinOscParams(parts.slice(2)));
    if (title.length > 0) return [{ type: "tab_title", title }];
    return [];
  }

  // ConEmu sleep / messagebox / cwd — strip, do not act.
  if (
    parts[0] === "9" &&
    parts[1] != null &&
    parts[1].length === 1 &&
    /^\d$/.test(parts[1]) &&
    parts[1] !== "4"
  ) {
    return [];
  }

  // iTerm2-style notify: OSC 9;message (body may contain semicolons).
  if (parts[0] === "9" && parts.length >= 2) {
    const body = unquote(joinOscParams(parts.slice(1)));
    if (body.length > 0) return [{ type: "notify", body }];
    return [];
  }

  if (parts[0] === "777" && parts[1] === "notify") {
    const title = parts[2] ? unquote(parts[2]) : undefined;
    const body = joinOscParams(parts.slice(3));
    if (title || body) {
      return [{ type: "notify", title, body: body || title || "" }];
    }
    return [];
  }

  if (parts[0] === "99") {
    const hasOptions = parts[1]?.includes("=") ?? false;
    const title = unquote(
      hasOptions ? (parts[2] ?? "") : (parts[1] ?? ""),
    );
    const body = unquote(
      hasOptions ? joinOscParams(parts.slice(3)) : joinOscParams(parts.slice(2)),
    );
    const message = body || title;
    if (!message) return [];
    return [{ type: "notify", title: title || undefined, body: message }];
  }

  return [];
}

export class TerminalOscParser {
  private mode: ParserMode = "normal";
  private oscPayload: number[] = [];
  private oscTerminator: typeof BEL | typeof ESC = BEL;
  private dcsPayload: number[] = [];
  private output: number[] = [];

  feed(input: Uint8Array): { output: Uint8Array; events: TerminalOscEvent[] } {
    const events: TerminalOscEvent[] = [];
    for (let i = 0; i < input.length; i++) {
      this.processByte(input[i]!, events);
    }
    const out =
      this.output.length === 0 ? new Uint8Array(0) : Uint8Array.from(this.output);
    this.output = [];
    return { output: out, events };
  }

  private processByte(byte: number, events: TerminalOscEvent[]): void {
    switch (this.mode) {
      case "normal":
        if (byte === ESC) {
          this.mode = "escape";
        } else if (byte === BEL) {
          events.push({ type: "bell" });
          this.output.push(byte);
        } else {
          this.output.push(byte);
        }
        return;
      case "escape":
        if (byte === 0x5d) {
          this.mode = "osc";
          this.oscPayload = [];
        } else if (byte === 0x50) {
          this.mode = "dcs";
          this.dcsPayload = [];
        } else if (byte === 0x5c) {
          this.mode = "normal";
        } else {
          this.output.push(ESC, byte);
          this.mode = "normal";
        }
        return;
      case "osc":
        if (byte === BEL) {
          this.oscTerminator = BEL;
          this.finishOsc(events);
        } else if (byte === ESC) {
          this.oscTerminator = ESC;
          this.finishOsc(events);
          this.mode = "osc_st";
        } else if (isOscC0Ignored(byte)) {
          return;
        } else if (this.oscPayload.length < MAX_OSC_RAW) {
          this.oscPayload.push(byte);
        }
        return;
      case "osc_st":
        if (byte === 0x5c) {
          this.mode = "normal";
        } else {
          this.output.push(ESC, byte);
          this.mode = "normal";
        }
        return;
      case "dcs":
        if (byte === ESC) {
          this.mode = "dcs_st";
        } else if (this.dcsPayload.length < MAX_OSC_RAW) {
          this.dcsPayload.push(byte);
        }
        return;
      case "dcs_st":
        if (byte === 0x5c) {
          this.finishDcs(events);
        } else {
          if (this.dcsPayload.length < MAX_OSC_RAW) {
            this.dcsPayload.push(ESC, byte);
          }
          this.mode = "dcs";
        }
        return;
      default:
        return;
    }
  }

  private finishOsc(events: TerminalOscEvent[]): void {
    const payload = new TextDecoder().decode(new Uint8Array(this.oscPayload));
    if (shouldPassThroughOsc(payload)) {
      this.output.push(ESC, 0x5d, ...this.oscPayload);
      if (this.oscTerminator === BEL) {
        this.output.push(BEL);
      } else {
        this.output.push(ESC, 0x5c);
      }
    } else {
      events.push(...parseOscPayload(payload));
    }
    this.mode = "normal";
    this.oscPayload = [];
  }

  private finishDcs(events: TerminalOscEvent[]): void {
    const parsed = parseTmuxDcsOsc9(this.dcsPayload);
    if (parsed != null) {
      events.push(...parsed);
    } else {
      this.output.push(ESC, 0x50, ...this.dcsPayload, ESC, 0x5c);
    }
    this.mode = "normal";
    this.dcsPayload = [];
  }
}

function parseTmuxDcsOsc9(payload: number[]): TerminalOscEvent[] | null {
  const prefix = new TextEncoder().encode("tmux;");
  if (payload.length <= prefix.length) return null;
  for (let i = 0; i < prefix.length; i++) {
    if (payload[i] !== prefix[i]) return null;
  }

  const unescaped: number[] = [];
  for (let i = prefix.length; i < payload.length; i++) {
    const byte = payload[i]!;
    if (byte === ESC && payload[i + 1] === ESC) {
      unescaped.push(ESC);
      i++;
    } else {
      unescaped.push(byte);
    }
  }

  if (unescaped[0] !== ESC || unescaped[1] !== 0x5d) return null;
  const terminator = unescaped.indexOf(BEL, 2);
  if (terminator === -1) return null;

  const body = unescaped.slice(2, terminator);
  const payloadText = new TextDecoder().decode(new Uint8Array(body));
  return parseOscPayload(payloadText);
}
