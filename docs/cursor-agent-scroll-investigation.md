# Cursor `agent` CLI: scroll jumps during streaming

Investigation completed 2026-06-02 for the main-chat “scroll from top to bottom on every update” behavior.

## Verification: `/full-conversation`

**Command:** Type `/full-conversation` in the interactive `agent` TUI (slash palette: “Full Conversation”).

**What it does** (from bundled `agent-cli@2026.06.02-8c11d9f`):

- Toggles `showFullConversation`, which sets `truncateConversation: !showFullConversation` when building static transcript items.
- Resets `staticClearOffset` to `0` on toggle.
- Description in bundle: “Toggle full conversation rendering after redraw truncation”.

**Default (truncation on):**

- Only the **latest 10 turns** are kept in the Ink `<Static>` region (`r = 10` in `static-redraw.ts`).
- UI notice: “Rendering latest messages. Use /full-conversation to render everything”.

**Expected effect on scroll jumps:**

| Cause | Mitigated by `/full-conversation`? |
|--------|-------------------------------------|
| Static region dropping/shifting older turns as count grows | **Yes** — all turns stay in static items; `firstVisibleTurnIndex` stops advancing. |
| Dynamic region full repaint on each streaming token | **No** — current turn still re-renders in Ink’s non-Static layer. |
| Markdown/wrap reflow changing line count above | **No** |
| Terminal smooth-scroll on large ANSI writes | **No** |

**How to confirm locally:**

1. Run `agent` in a tall session (11+ back-and-forth turns).
2. With truncation on, watch for the dim “Rendering latest messages…” banner and scroll jumps when the 11th turn completes.
3. Run `/full-conversation` once.
4. Continue streaming a long assistant reply past the viewport — jumps from **history shifting** should lessen; jumps from **live streaming repaint** will likely remain.

**Version checked:** `agent -v` → `2026.06.02-8c11d9f`

---

## Bug report for Cursor (forum)

Issues are disabled on [github.com/cursor/cursor](https://github.com/cursor/cursor). Post at [forum.cursor.com](https://forum.cursor.com/c/bug-reports/6) (Bug Reports).

### Title

`agent` CLI: main chat scrolls top-to-bottom on every streaming update when content exceeds viewport

### Body (copy-paste)

**Describe the bug**

In interactive `agent` (not `--print`), when assistant output or tool output grows past a few terminal lines, **each streaming update makes the terminal scroll from top to bottom again**. This happens in the **main chat while the model is generating**, not only in diff/review mode. It makes it hard to read scrollback during an active turn.

**Steps to reproduce**

1. Install/update CLI: `agent -v` (see Environment).
2. Run `agent` in a terminal with a moderate viewport (e.g. 24–40 rows).
3. Start a turn that streams a long response (or verbose tool output) until content is taller than the screen.
4. Optionally scroll up slightly while generation continues.
5. Observe the viewport repeatedly animating a full scroll through the buffer on each delta.

**Expected**

- Completed history stays fixed; only new lines at the bottom update.
- If the user scrolls up, streaming should not yank the viewport back through the entire buffer each tick (stick-to-bottom only when already at bottom).

**Actual**

- The live (non-static) Ink region appears to be **fully repainted** on each update.
- With default transcript truncation (10 turns), **static item list changes** as `firstVisibleTurnIndex` advances, which may force additional Static redraws.
- `/full-conversation` reduces history-shifting but does **not** stop scroll jumps during an active long stream.

**Environment**

- **agent version:** `2026.06.02-8c11d9f` (`agent -v`)
- **OS:** macOS 26.5 (darwin 25.5.0)
- **Terminal:** Ghostty (`TERM_PROGRAM=ghostty`)
- **Shell:** zsh
- **Mode:** Interactive TUI (Ink), main chat streaming

**Technical notes (for maintainers)**

- UI uses Ink `<Static>` for completed transcript (`uo`) and a dynamic subtree for the in-flight turn (`xo`).
- `static-redraw.ts`: default `truncateConversation` keeps last 10 turns; notice references `/full-conversation`.
- Custom Ink `Static` supports `resetKey` for full static invalidation.
- Main chat path does not appear to implement user scroll lock during generation (unlike a typical chat viewport with “stick to bottom if at bottom”).

**Workarounds tried**

- `/full-conversation` — helps long multi-turn sessions; does not fix active-stream repaint scroll.
- `agent -p` — acceptable for scripts; not a fix for interactive use.

---

## Root cause summary

The CLI is an **Ink TUI**, not a scroll-offset–aware viewport. Streaming content lives in the **dynamic** layer that Ink **rewrites on every frame**; when that block is taller than the terminal, the emulator scrolls through the repaint. Default **10-turn static truncation** can add extra full redraws when older turns drop out of `<Static items>`.

Fix belongs in **cursor-agent** (e.g. scroll-aware dynamic viewport, append-only streaming layout, stable static keys under truncation).
