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
  return import.meta.env.VITE_TERMINAL_RENDERER === "wterm" ? "wterm" : "xterm";
}
