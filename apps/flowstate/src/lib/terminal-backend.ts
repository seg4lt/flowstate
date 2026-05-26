/** Terminal render backend. Defaults to WASM (Ghostty VT in the webview). */
export type TerminalBackend = "wasm" | "native";
export type TerminalRenderer = "xterm" | "wterm";

export function getTerminalBackend(): TerminalBackend {
  const env = import.meta.env.VITE_TERMINAL_BACKEND;
  if (env === "native") return "native";
  return "wasm";
}

export function useWasmTerminal(): boolean {
  return getTerminalBackend() === "wasm";
}

export function getTerminalRenderer(): TerminalRenderer {
  const explicit = import.meta.env.VITE_TERMINAL_RENDERER;
  if (explicit === "wterm" || explicit === "xterm") {
    return explicit;
  }
  // WASM uses the Ghostty VT (@wterm/dom), which supports alternate-screen
  // TUIs and the Kitty keyboard protocol. xterm.js does not — interactive
  // `copilot` / `claude` enable enhanced keyboard mode and input breaks there
  // even though `copilot --help` (non-interactive) still works.
  if (getTerminalBackend() === "wasm") {
    return "wterm";
  }
  return "xterm";
}
