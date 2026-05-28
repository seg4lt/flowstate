import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { isTerminalFocused } from "@/lib/terminal-focus";

function isPasteShortcut(event: KeyboardEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    event.key.toLowerCase() === "v"
  );
}

function isPlainCtrlVPasteShortcut(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "v"
  );
}

/** Explicit terminal paste (axmux uses Ctrl+Shift+V; we also bind Cmd/Ctrl+V). */
export function isExplicitTerminalPasteShortcut(event: KeyboardEvent): boolean {
  return (
    event.shiftKey &&
    !event.altKey &&
    event.ctrlKey &&
    !event.metaKey &&
    event.key.toLowerCase() === "v"
  );
}

export async function readClipboardText(): Promise<string | null> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      const text = await navigator.clipboard.readText();
      if (text.length > 0) {
        return text;
      }
    } catch {
      // WKWebView may deny async clipboard read; fall through to Tauri plugin.
    }
  }

  try {
    const text = await readText();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

export interface TerminalPasteBinding {
  getBracketedPaste: () => boolean;
  paste: (
    bracketed: boolean,
    options?: { forwardCtrlVOnImageOnly?: boolean },
  ) => Promise<void>;
  /** When provided, paste only fires when the active element is inside this
   *  container. This prevents a Cmd+V from broadcasting to every open terminal
   *  when multiple instances each register their own window listener. */
  getContainer?: () => HTMLElement | null;
}

/**
 * Integrated terminals do not get “free” paste like chat inputs: the shell only
 * sees bytes we write to the PTY. WKWebView often drops `clipboardData` on the
 * hidden textarea paste event, so we route ⌘V / Ctrl+V to `pasteFromClipboard`
 * (native OS read via Tauri, then PTY write).
 */
export function bindTerminalPaste(binding: TerminalPasteBinding): () => void {
  const runPaste = (forwardCtrlVOnImageOnly: boolean) => {
    const bracketed = binding.getBracketedPaste();
    void binding.paste(bracketed, { forwardCtrlVOnImageOnly });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Scope paste to this specific terminal container when one is provided.
    // Without this check every open terminal fires when any terminal is focused
    // because isTerminalFocused() only tests for the class, not the instance.
    const container = binding.getContainer?.();
    if (container) {
      if (!container.contains(document.activeElement)) return;
    } else if (!isTerminalFocused()) {
      return;
    }
    if (!isPasteShortcut(e) && !isExplicitTerminalPasteShortcut(e)) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    runPaste(isPlainCtrlVPasteShortcut(e));
  };

  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}

export interface TerminalMetaKeyBinding {
  /** Returns the container element for this terminal instance. Only fires
   *  when the active element is inside this container. */
  getContainer: () => HTMLElement | null;
  /** Called with the PTY byte sequence to write for the matched key combo. */
  writeData: (data: string) => void;
}

/**
 * Forward Shift+Enter and Cmd+Backspace to the PTY via a window capture-phase
 * listener (the same reliable approach used by bindTerminalPaste).
 *
 * - Shift+Enter → `\x1b\r`  (ESC + CR — what Zed sends; widely understood by
 *   AI CLI tools like claude, copilot, codex as "new line without submitting")
 * - Cmd+Backspace → `\x1b[127;9u` (kitty: Meta+Backspace, modifier=9)
 *
 * xterm.js maps Shift+Enter to plain `\r` (same as Enter) so the distinction is
 * lost. Using a capture-phase window listener intercepts the key before xterm
 * processes it.
 */
export function bindTerminalMetaKeys(binding: TerminalMetaKeyBinding): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.type !== "keydown") return;
    const container = binding.getContainer();
    if (!container?.contains(document.activeElement)) return;

    // Shift+Enter — new line without submit in AI CLI tools.
    if (e.key === "Enter" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      binding.writeData("\x1b\r");
      return;
    }

    // Cmd+Backspace — delete to beginning of line / word in AI CLI tools.
    if (e.key === "Backspace" && e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      binding.writeData("\x1b[127;9u");
    }
  };

  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
