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
    if (!isTerminalFocused()) {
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
