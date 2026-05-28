import { invoke } from "@tauri-apps/api/core";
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
 * Forward Shift+Enter, Cmd+Backspace, Opt+Arrow, and Cmd+Arrow to the PTY via
 * a window capture-phase listener (the same reliable approach used by
 * bindTerminalPaste).
 *
 * - Shift+Enter  → `\x1b\r`  (ESC + CR — new line without submit in AI CLI tools)
 * - Cmd+Backspace → `\x15`   (Ctrl+U — kill to beginning of line in readline)
 * - Opt+Left     → `\x1bb`   (Alt+b — backward word in readline)
 * - Opt+Right    → `\x1bf`   (Alt+f — forward word in readline)
 * - Cmd+Left     → `\x01`    (Ctrl+A — beginning of line in readline)
 * - Cmd+Right    → `\x05`    (Ctrl+E — end of line in readline)
 *
 * WKWebView (Tauri) intercepts these key combos before xterm.js can handle
 * them. Using a capture-phase window listener grabs them first.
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

    // Cmd+Backspace — kill to beginning of line (readline Ctrl+U).
    if (e.key === "Backspace" && e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      binding.writeData("\x15");
      return;
    }

    // Opt+Left — backward word (readline Alt+b).
    if (e.key === "ArrowLeft" && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      binding.writeData("\x1bb");
      return;
    }

    // Opt+Right — forward word (readline Alt+f).
    if (e.key === "ArrowRight" && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      binding.writeData("\x1bf");
      return;
    }

    // Cmd+Left — beginning of line (readline Ctrl+A).
    if (e.key === "ArrowLeft" && e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      binding.writeData("\x01");
      return;
    }

    // Cmd+Right — end of line (readline Ctrl+E).
    if (e.key === "ArrowRight" && e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      binding.writeData("\x05");
      return;
    }
  };

  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}

export interface TerminalTextReplacementBinding {
  /** Container element for this terminal instance. Used to scope the listener. */
  getContainer: () => HTMLElement | null;
  /** Called with the PTY byte sequence to write. */
  writeData: (data: string) => void;
}

// Module-level cache so we only invoke the Tauri command once across all terminals.
let replacementsCache: Map<string, string> | null = null;
let replacementsLoading: Promise<Map<string, string>> | null = null;

async function loadReplacements(): Promise<Map<string, string>> {
  if (replacementsCache) return replacementsCache;
  if (replacementsLoading) return replacementsLoading;

  replacementsLoading = invoke<Array<{ shortcut: string; phrase: string }>>(
    "get_text_replacements",
  )
    .then((items) => {
      const map = new Map<string, string>();
      for (const { shortcut, phrase } of items) {
        if (shortcut) map.set(shortcut, phrase);
      }
      replacementsCache = map;
      return map;
    })
    .catch(() => {
      replacementsCache = new Map();
      return replacementsCache;
    });

  return replacementsLoading;
}

// Trigger characters that end a word and potentially fire a text replacement.
// Space is the primary trigger; we also handle Enter (user submits mid-word).
const WORD_BOUNDARY_KEYS = new Set([" ", "Enter"]);

/**
 * Support macOS Text Replacements (System Settings → Keyboard → Text
 * Replacements) inside the xterm.js terminal.
 *
 * The `beforeinput insertReplacementText` DOM event never fires in WKWebView
 * for xterm.js terminals because xterm constantly resets its hidden textarea,
 * preventing macOS from tracking typed characters.
 *
 * Instead we:
 * 1. Load the user's text-replacement list from macOS via a Tauri command.
 * 2. Maintain a rolling word buffer (reset on whitespace / navigation / mods).
 * 3. On space or Enter, check whether the buffer matches any shortcut.
 *    If it does, suppress the keydown event and write backspaces + replacement
 *    + the trigger character to the PTY ourselves.
 */
export function bindTerminalTextReplacement(
  binding: TerminalTextReplacementBinding,
): () => void {
  // Start loading immediately so replacements are ready before first keystroke.
  void loadReplacements();

  let wordBuffer = "";

  const onKeyDown = (e: KeyboardEvent) => {
    const container = binding.getContainer();
    if (!container?.contains(document.activeElement)) return;

    // Reset on modifier combos — these don't produce printable text.
    if (e.metaKey || e.ctrlKey) {
      wordBuffer = "";
      return;
    }

    if (WORD_BOUNDARY_KEYS.has(e.key) && wordBuffer.length > 0 && replacementsCache) {
      const phrase = replacementsCache.get(wordBuffer);
      if (phrase !== undefined) {
        e.preventDefault();
        e.stopPropagation();
        const backspaces = "\x7f".repeat(wordBuffer.length);
        // Append the trigger character after the replacement, matching macOS behaviour.
        const trigger = e.key === "Enter" ? "\r" : " ";
        binding.writeData(backspaces + phrase + trigger);
        wordBuffer = "";
        return;
      }
    }

    // Maintain the buffer.
    if (e.key === "Backspace") {
      wordBuffer = wordBuffer.slice(0, -1);
    } else if (
      e.key === "Delete" ||
      e.key === "Escape" ||
      e.key === "Tab" ||
      e.key.startsWith("Arrow")
    ) {
      wordBuffer = "";
    } else if (WORD_BOUNDARY_KEYS.has(e.key)) {
      wordBuffer = ""; // no replacement matched
    } else if (e.key.length === 1) {
      wordBuffer += e.key;
    }
  };

  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
