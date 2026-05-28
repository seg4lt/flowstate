/** Terminal render backend. Defaults to WASM for the Tauri PTY bridge. */
export type TerminalBackend = "wasm" | "native";

export function getTerminalBackend(): TerminalBackend {
  const env = import.meta.env.VITE_TERMINAL_BACKEND;
  if (env === "native") return "native";
  return "wasm";
}

export function useWasmTerminal(): boolean {
  return getTerminalBackend() === "wasm";
}
