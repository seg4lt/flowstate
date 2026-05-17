#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PKG="$ROOT/packages/ghostty-vt-wasm"
GHOSTTY_PKG="$PKG/node_modules/@wterm/ghostty"

if [[ ! -d "$GHOSTTY_PKG" ]]; then
  echo "Run pnpm install in packages/ghostty-vt-wasm first." >&2
  exit 1
fi

echo "Rebuilding ghostty-vt.wasm via @wterm/ghostty (requires Zig 0.15.x)..."
pnpm --dir "$GHOSTTY_PKG" rebuild-wasm

WASM_SRC="$GHOSTTY_PKG/wasm/ghostty-vt.wasm"
WASM_DST="$PKG/ghostty-vt.wasm"

if [[ -f "$WASM_SRC" ]]; then
  cp "$WASM_SRC" "$WASM_DST"
  echo "Copied to $WASM_DST"
  ls -la "$WASM_DST"
else
  echo "Build did not produce $WASM_SRC" >&2
  exit 1
fi
