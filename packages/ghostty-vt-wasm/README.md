# ghostty-vt-wasm

Maintainer helper to rebuild the Ghostty VT WASM binary shipped by npm [`@wterm/ghostty`](https://github.com/vercel-labs/wterm/tree/main/packages/@wterm/ghostty).

Flowstate uses the prebuilt WASM from that package (via `@wterm/dom`’s default `WasmBridge`). You only need this script when patching wterm’s ghostty zig build or debugging scrollback WASM exports.

## Rebuild

Requires [Zig 0.15.x](https://ziglang.org/download/) (matches wterm’s ghostty pin).

```bash
# From repo root — installs @wterm/ghostty in apps/terminal-harness if needed
./packages/ghostty-vt-wasm/scripts/rebuild-wasm.sh
```

Output is copied to `packages/ghostty-vt-wasm/ghostty-vt.wasm` for inspection; wire into the app with `GhosttyCore.load({ wasmPath: "..." })` only if you opt into `@wterm/ghostty` explicitly (e.g. terminal harness).

## References

- wterm ghostty package: https://github.com/vercel-labs/wterm/tree/main/packages/@wterm/ghostty
