import { Channel, invoke } from "@tauri-apps/api/core";

// Integrated terminal — PTY control plane. Frontend pairs this
// with the Ghostty-backed WASM terminal on the render side. `openPty` creates a shell
// child and returns the backend terminal id; the provided onEvent channel
// multiplexes raw byte output and the lifecycle exit notification
// in source order. All the other helpers take that id as the first
// arg.
export type PtyId = string;

/** Multiplexed channel payload for a live PTY session. Mirrors
 *  `pty::PtyEvent` on the Rust side (serde-tagged with `kind`). */
export type PtyEvent =
  | { kind: "data"; bytes: number[] }
  | { kind: "exit"; code: number | null };

export interface OpenPtyOptions {
  cols: number;
  rows: number;
  cwd?: string;
  shell?: string;
  /** Attach to an existing backend terminal (agent `terminal_open`). */
  terminalId?: string;
  /** Fires for every byte-chunk emitted by the shell. */
  onData: (bytes: number[]) => void;
  /** Fires once when the shell process exits (clean `exit`, signal,
   *  or external kill). The dock uses this to auto-close the tab. */
  onExit: (code: number | null) => void;
}

export function openPty(opts: OpenPtyOptions): Promise<PtyId> {
  const channel = new Channel<PtyEvent>();
  channel.onmessage = (event) => {
    if (event.kind === "data") {
      opts.onData(event.bytes);
    } else {
      opts.onExit(event.code);
    }
  };
  return invoke<PtyId>("pty_open", {
    cols: opts.cols,
    rows: opts.rows,
    cwd: opts.cwd ?? null,
    shell: opts.shell ?? null,
    terminalId: opts.terminalId ?? null,
    onEvent: channel,
  });
}

export function writePty(id: PtyId, data: Uint8Array): Promise<void> {
  return invoke<void>("pty_write", { id, data: Array.from(data) });
}

export function readPtyTranscript(id: PtyId): Promise<string> {
  return invoke<string>("pty_read_transcript", { id });
}

export type PtyPasteOutcome = "text" | "forward_ctrl_v" | "empty";

/** Read OS clipboard and write into the PTY (Tauri native path). */
export function pastePty(
  id: PtyId,
  bracketed: boolean,
): Promise<PtyPasteOutcome> {
  return invoke<PtyPasteOutcome>("pty_paste_text", { id, bracketed });
}

export function resizePty(
  id: PtyId,
  cols: number,
  rows: number,
): Promise<void> {
  return invoke<void>("pty_resize", { id, cols, rows });
}

export function pausePty(id: PtyId): Promise<void> {
  return invoke<void>("pty_pause", { id });
}

export function resumePty(id: PtyId): Promise<void> {
  return invoke<void>("pty_resume", { id });
}

export function killPty(id: PtyId): Promise<void> {
  return invoke<void>("pty_kill", { id });
}
