# Flowstate Terminal MCP Plan

## Summary

Make terminals backend-owned so humans and agents can interact with the same PTY sessions. Expose terminal control through Flowstate's existing MCP orchestration surface, while preserving the current UI terminal experience.

## Design Explanation

Flowstate has two different communication paths that should stay distinct:

- Terminal I/O: Flowstate writes bytes to a PTY and reads terminal output. This works for any process running inside the terminal, whether or not that process knows about Flowstate.
- MCP registration: an agent process launched inside the terminal is configured with Flowstate's MCP server, so the agent can call structured Flowstate tools such as spawn, send, poll, list projects, and the new terminal tools.

A user-spawned terminal can support terminal I/O automatically once terminals are backend-registered. The process inside that terminal only has Flowstate MCP access if it was launched with Flowstate MCP config, for example through a managed launch path or a Flowstate wrapper.

Do not make the existing UI `PtyManager` the only owner of terminal-agent state. The current terminal flow is UI-owned:

```text
React/WTerm opens terminal -> Tauri pty_open -> Rust PtyManager -> bytes stream back to that UI tab
```

That is fine for human-visible terminals, but MCP orchestration should keep working when no terminal tab is mounted, when a route unmounts, or when the webview reloads. The target flow is backend-owned:

```text
Runtime terminal manager owns PTY -> stores transcript/activity -> UI and agents attach as clients
```

This lets the same terminal be opened by a user, watched by an agent, written to by an approved agent, and optionally rendered in the UI.

## Back And Forth Model

Terminal-backed agents should have two bidirectional channels:

- Terminal stdin/stdout for conversational driving:
  - Flowstate writes prompts or answers into the PTY.
  - Flowstate reads visible output from the PTY transcript.
  - Existing OSC progress/notification signals help decide whether the agent is loading, needs attention, completed, or errored.
- MCP calls for structured orchestration:
  - The terminal-run agent calls `flowstate mcp-server`.
  - The MCP subprocess forwards calls to runtime HTTP.
  - Runtime dispatches the requested tool and returns structured JSON to the agent.

Example managed terminal-agent flow:

1. Flowstate receives a request to open a terminal agent, such as Codex or Claude.
2. Runtime allocates a terminal-agent origin id, for example `termagt_123`.
3. Runtime prepares Flowstate MCP config using that origin id.
4. Runtime opens a PTY in the requested project cwd and launches the agent CLI.
5. Runtime writes the initial prompt into stdin.
6. The CLI responds in the PTY; runtime stores transcript output and activity state.
7. If the CLI agent needs Flowstate, it calls the registered `flowstate` MCP server.
8. `flowstate mcp-server` posts to `/api/orchestration/dispatch`.
9. Runtime handles the call and sends the result back through MCP.
10. Flowstate can continue writing messages into the terminal and reading replies.

## User-Opened Terminals

User-opened terminals should become first-class backend terminal sessions with stable ids. Agents should be able to discover them with `terminal_list` and, when allowed, read from or write to them.

This allows workflows like:

```text
User opens terminal in /Users/babal/Code/flowstate
Agent calls terminal_list and sees term_123
Agent calls terminal_read to inspect recent output
Agent requests permission to write
Agent calls terminal_write to send a command or answer an interactive prompt
Agent calls terminal_await until completed/needs_attention/error
```

Writing to a user terminal is powerful because it can run commands or answer prompts. It must be explicitly gated by permission, by `agent_writable = true`, or by an existing permission mode that allows terminal control.

Avoid intercepting or silently rewriting user-typed commands. If a user manually types `claude`, Flowstate can still drive the terminal through stdin/stdout, but the Claude process only gets Flowstate MCP tools if the user's environment/config already registered them. Prefer explicit managed launch helpers such as `flowstate run-agent claude` for MCP-aware terminal agents.

## Existing OSC Signals

Flowstate already parses terminal OSC/activity signals in the frontend:

- ConEmu progress: `OSC 9;4`
- iTerm notify: `OSC 9`
- Ghostty notify: `OSC 777`
- Kitty notify: `OSC 99`
- BEL
- tab title sequences

The frontend maps these to `idle`, `loading`, `needs_attention`, `completed`, and `error`. Backend terminal sessions should reuse this behavior by porting the parser/reducer to Rust or by sharing a test corpus that keeps the Rust and TypeScript implementations aligned.

## TODOs

- [ ] Extract a reusable backend terminal manager from the current Tauri `PtyManager` pattern.
- [ ] Store backend terminal sessions by stable `terminal_id`.
- [ ] Track terminal metadata: `cwd`, command, args, env, owner, visibility, agent-write permission, created/updated timestamps.
- [ ] Add raw output buffering and cleaned transcript buffering with monotonically increasing offsets.
- [ ] Port existing OSC/activity parsing from TypeScript to Rust.
- [ ] Track activity states: `idle`, `loading`, `needs_attention`, `completed`, `error`.
- [ ] Keep `flowstate mcp-server` stateless; do not put terminal ownership inside the MCP subprocess.
- [ ] Add terminal `RuntimeCall` variants.
- [ ] Add terminal tools to `capabilities.rs`.
- [ ] Implement runtime dispatch handlers for terminal tools.
- [ ] Convert UI terminals to attach to backend terminal sessions.
- [ ] Add permission checks before an agent can write to a user-owned terminal.
- [ ] Add visible UI indication when an agent is attached to or controlling a terminal.
- [ ] Add managed terminal-agent launch helpers for known CLIs.
- [ ] Add real PTY integration tests with a mock terminal agent.
- [ ] Add MCP integration tests through `/api/orchestration/dispatch`.

## MCP Tool Surface

Add these tools to the Flowstate MCP catalog:

- [ ] `terminal_list`
  - Lists backend terminal sessions with id, cwd, title, owner, running state, activity state, and write permission.
- [ ] `terminal_open`
  - Opens a backend terminal.
  - Inputs: `cwd`, optional `command`, `args`, `env`, `cols`, `rows`, `visible`, `agent_writable`.
  - Returns `terminal_id`.
- [ ] `terminal_write`
  - Writes text to terminal stdin.
  - Requires permission if terminal is user-owned.
- [ ] `terminal_read`
  - Reads cleaned transcript since an offset.
  - Returns text, next offset, activity state, and exit state.
- [ ] `terminal_await`
  - Waits until activity changes, output advances, process exits, or timeout occurs.
- [ ] `terminal_kill`
  - Kills the PTY process.
- [ ] Optional later: `terminal_open_agent`
  - Opens a managed terminal agent with Flowstate MCP pre-registered.

## MCP Registration For Terminal Agents

Use the existing Flowstate MCP registration pattern when Flowstate launches an agent in a terminal:

```json
{
  "mcpServers": {
    "flowstate": {
      "type": "stdio",
      "command": "/path/to/flowstate",
      "args": [
        "mcp-server",
        "--http-base",
        "http://127.0.0.1:<port>",
        "--session-id",
        "<terminal-agent-origin-id>"
      ],
      "env": {
        "FLOWSTATE_HTTP_BASE": "http://127.0.0.1:<port>",
        "FLOWSTATE_SESSION_ID": "<terminal-agent-origin-id>",
        "FLOWSTATE_PID": "<flowstate-pid>"
      }
    }
  }
}
```

- [ ] Codex: inject via `-c mcp_servers.flowstate=...`.
- [ ] OpenCode: write generated `opencode.json`.
- [ ] Claude/Copilot/generic CLIs: use supported MCP config or Flowstate wrapper command.
- [ ] Add a `flowstate run-agent <kind>` wrapper if needed for user-launched agents.
- [ ] Do not silently rewrite user-typed commands in terminals.

## User-Spawned Terminal Access

- [ ] User-opened terminals become backend terminal sessions.
- [ ] Agents can discover user terminals via `terminal_list`.
- [ ] Agents can read output when allowed.
- [ ] Agents can write only with permission or `agent_writable = true`.
- [ ] Closing a UI view should not automatically kill a backend terminal unless the user explicitly closes/kills it.

## Test Plan

- [ ] Unit test Rust OSC parser for progress, notify, bell, title, completion, attention, and error states.
- [ ] Unit test transcript offset handling across chunk boundaries.
- [ ] Unit test ANSI/OSC stripping for readable transcript output.
- [ ] Unit test terminal write permission denial.
- [ ] Integration test real PTY with deterministic mock agent:
  - [ ] Spawn mock script in PTY.
  - [ ] Emit OSC loading.
  - [ ] Read stdin prompt.
  - [ ] Print structured response.
  - [ ] Emit OSC completed.
  - [ ] Verify `terminal_await` sees completion.
  - [ ] Verify `terminal_read` returns expected transcript.
- [ ] MCP dispatch integration test:
  - [ ] Call `terminal_open`.
  - [ ] Call `terminal_write`.
  - [ ] Call `terminal_await`.
  - [ ] Call `terminal_read`.
  - [ ] Verify end-to-end runtime dispatch.
- [ ] Mock MCP-aware terminal-agent test:
  - [ ] Launch mock CLI with Flowstate MCP config/env.
  - [ ] Mock CLI calls a Flowstate MCP tool.
  - [ ] Verify call reaches runtime and response returns to CLI.
- [ ] UI regression test:
  - [ ] Terminal tab attaches to backend session.
  - [ ] Output still renders.
  - [ ] UI unmount/reload does not lose backend transcript.

## Assumptions

- Current terminal UI should remain visually unchanged.
- Terminal I/O and MCP registration are separate:
  - terminal I/O works for any PTY process
  - Flowstate MCP tools only work for processes launched/configured with Flowstate MCP.
- The MCP stdio proxy remains a stateless runtime HTTP proxy.
