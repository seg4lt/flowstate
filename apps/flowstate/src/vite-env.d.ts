/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_TERMINAL_BACKEND?: "wasm" | "native";
  readonly VITE_TERMINAL_RENDERER?: "xterm" | "wterm";
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
