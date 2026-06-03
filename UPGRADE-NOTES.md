# Provider upgrade notes — 2026-06-02

Completed upgrades:

| Component | Was | Now |
|-----------|-----|-----|
| `@anthropic-ai/claude-agent-sdk` | `0.2.138` | **`0.3.161`** (+ `zod` **4.x**) |
| `@github/copilot-sdk` | `0.3.0` | **`1.0.0`** (`RuntimeConnection.forStdio` replaces `useStdio`/`cliPath`) |
| `opencode` binary / OpenAPI fixture | `1.14.41` | **`1.14.46`** (minimal `/doc` snapshot; `const` → single-value `enum` discriminators) |
| `codex` app-server protocol pins | `0.130.0` | **`0.136.0`** (wire shapes unchanged; tests still pass) |

## Docs / runbooks

- **Claude SDK**: `crates/core/provider-claude-sdk/README.md` — bridge in `bridge/`; `build.rs` runs `pnpm install` + `tsc`; lockfiles: `package-lock.json`, `pnpm-lock.yaml`.
- **Copilot SDK**: `crates/core/provider-github-copilot/README.md` — same bridge pattern; bridge comments reference v0.3.0 permission/MCP renames.
- **OpenCode**: `crates/core/provider-opencode/PROTOCOL.md` + `CLAUDE.md::Verify feature parity` — re-baseline via live `GET /doc` diff against `tests/fixtures/openapi-<ver>.json`, bump `SPEC_PATH` in `build.rs`, rebuild `spec_types.rs`.
- **Codex**: `crates/core/provider-codex/README.md` — external `codex` CLI; protocol pinned in `lib.rs` `codex_protocol_compat_tests` (0.130.0). Verify with `codex app-server generate-json-schema` and unit tests.

## Per-component checklist

### Claude SDK (0.2 → 0.3)

1. Bump `bridge/package.json` → `^0.3.161`.
2. `cd crates/core/provider-claude-sdk/bridge && pnpm install` (refresh lockfiles).
3. `cargo build -p zenui-provider-claude-sdk` — fix TS compile errors in `bridge/src/index.ts` if API moved.
4. `cargo test -p zenui-provider-claude-sdk`.

### Copilot SDK (0.3 → 1.0)

1. Bump `bridge/package.json` → `^1.0.0`.
2. `pnpm install` in copilot bridge; scan `bridge/src/index.ts` for v0.3.0-specific enums (`approve-once`, `MCPStdioServerConfig`, etc.).
3. `cargo build -p zenui-provider-github-copilot` + tests.

### OpenCode (1.14.41 → 1.14.46)

1. Run CLAUDE.md parity script: `opencode serve`, `curl /doc`, diff fixture.
2. If diff empty: bump version strings only. If non-empty: new `openapi-1.14.46.json`, `SPEC_PATH`, rebuild, update PROTOCOL.md.
3. Re-check `/agent`, permission categories (steps 3–5 in CLAUDE.md).
4. `cargo test -p zenui-provider-opencode`.

### Codex app-server (0.130 → 0.136)

1. `codex app-server generate-json-schema` — spot-check `TurnStartParams`, `fileChange`, `collabAgentToolCall`, goal shapes vs existing tests.
2. Update `codex_protocol_compat_tests` version comments if shapes unchanged.
3. `cargo test -p zenui-provider-codex`.

## Risk notes

- Claude **0.3** and Copilot **1.0** are major npm bumps — expect type/API drift in bridge TypeScript.
- OpenCode **1.14.41 → 1.14.46** is a patch; `/doc` diff may be empty (version strings only).
- Codex **0.130 → 0.136** is six minor releases; regression tests should catch wire breaks without a live CLI in CI.
