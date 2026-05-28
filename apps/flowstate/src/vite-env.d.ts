/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_TERMINAL_BACKEND?: "wasm" | "native";
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
