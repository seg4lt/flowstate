#!/usr/bin/env node
/**
 * GitHub Copilot SDK Bridge for ZenUI
 *
 * This bridge uses the official @github/copilot-sdk to communicate
 * with the GitHub Copilot CLI, forwarding streaming events as JSON lines.
 */

import {
  CopilotClient,
  RuntimeConnection,
  type PermissionRequest,
  type PermissionRequestResult,
} from '@github/copilot-sdk';
import { createInterface } from 'readline';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { delimiter as pathDelimiter, dirname, join as joinPath } from 'path';
import { homedir } from 'os';

/**
 * Cross-platform PATH resolution for a CLI binary.
 *
 * This function's body must stay byte-identical to
 * `resolveLocalClaudeBinary` in `provider-claude-sdk/bridge/src/index.ts`.
 * The two bridges are compiled as independent packages (single-file
 * `dist/index.js` output), so a shared TS module would require bundling;
 * keeping the code identical via convention is the next-best defence
 * against drift like the pre-2.3 inconsistency where only the Claude
 * version injected a bare-name PATHEXT fallback.
 *
 * Pure Node, no shell, no extra deps — works on Linux, macOS, Windows.
 * Returns an absolute path to the resolved binary, or null if no
 * matching file exists on PATH or in any of the known fallback install
 * locations. `name` is the binary basename without extension.
 */
function resolveBinaryOnPath(
  name: string,
  fallbackPaths: readonly string[],
): string | null {
  const isWindows = process.platform === 'win32';
  const exeExtensions = isWindows
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .filter((e) => e.length > 0)
    : [''];
  // Always include the bare name on every platform, in case the user
  // installed a shim script without an extension on Windows.
  //
  // CRITICAL: append, do NOT prepend. npm installs three sibling files
  // for `copilot` in %APPDATA%\npm: a bare-name POSIX `#!/bin/sh` script
  // (unspawnable on Windows — CreateProcess fails with os error 193),
  // plus `copilot.cmd` (the Windows shim we want) and `copilot.ps1`.
  // Prepending '' makes the bare POSIX script win on Windows; the SDK's
  // JSON-RPC stream then dies with "Cannot call write after a stream was
  // destroyed" and flowstate falls back to its hardcoded model list.
  // PATHEXT entries must be tried first so `.cmd` resolves before ''.
  if (!exeExtensions.includes('')) {
    exeExtensions.push('');
  }

  const pathEntries = (process.env.PATH ?? '')
    .split(pathDelimiter)
    .filter((entry) => entry.length > 0);

  for (const dir of pathEntries) {
    for (const ext of exeExtensions) {
      const candidate = joinPath(dir, `${name}${ext}`);
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        // Permission errors on individual entries shouldn't abort the walk.
      }
    }
  }

  for (const candidate of fallbackPaths) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // skip
    }
  }

  return null;
}

/**
 * Windows-only escape hatch around CVE-2024-27980.
 *
 * `npm install -g @github/copilot` lays down `copilot.cmd` as the
 * Windows shim alongside `node_modules/@github/copilot/`. Since
 * Node 16.17 / 20+, `child_process.spawn` refuses to launch
 * `.bat`/`.cmd` files unless `shell: true` is passed. The Copilot
 * SDK's stdio path calls bare `spawn(cliPath, args, { ... })` (see
 * @github/copilot-sdk/dist/client.js around its `isJsFile` check),
 * so handing it a `.cmd` produces an immediate `spawn EINVAL` and
 * the bridge dies before sending its `ready` signal — which
 * surfaces in the host as the cryptic "Bridge process closed
 * stdout" error.
 *
 * The SDK *does* have a working path: when `cliPath.endsWith('.js')`
 * it spawns `node <cliPath>` directly. So instead of handing it the
 * `.cmd` shim, we resolve through the npm-global layout to the
 * package's `bin` JS entry and pass that. The SDK's JS branch then
 * runs the same bytes the `.cmd` would have run, just via the Node
 * we're already inside of.
 *
 * Returns the resolved JS path or null if any step fails (missing
 * package, malformed package.json, bin entry doesn't exist on disk).
 * The caller falls back to the original shim path on null and the
 * spawn will surface its own error — better than silently doing
 * the wrong thing.
 */
function resolveJsEntryUnderWindowsShim(shimPath: string): string | null {
  if (process.platform !== 'win32') return null;
  const lower = shimPath.toLowerCase();
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) return null;

  // npm global layout: `<dir>/copilot.cmd` lives next to
  // `<dir>/node_modules/@github/copilot/`. Read the package's
  // package.json `bin` field to find the JS entry — works for
  // any future package layout the upstream might ship.
  const dir = dirname(shimPath);
  const pkgRoot = joinPath(dir, 'node_modules', '@github', 'copilot');
  const pkgJsonPath = joinPath(pkgRoot, 'package.json');
  let pkg: { bin?: string | Record<string, string>; main?: string };
  try {
    if (!existsSync(pkgJsonPath)) return null;
    pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return null;
  }

  // `bin` can be either a string (single entry; key is the package
  // name) or a map. We only care about the `copilot` mapping; if
  // that's missing, fall back to `main` since some packages ship a
  // single executable as `main`.
  let rel: string | undefined;
  if (typeof pkg.bin === 'string') {
    rel = pkg.bin;
  } else if (pkg.bin && typeof pkg.bin === 'object') {
    rel = pkg.bin.copilot ?? Object.values(pkg.bin)[0];
  }
  rel = rel ?? pkg.main;
  if (!rel) return null;

  const jsPath = joinPath(pkgRoot, rel);
  if (!existsSync(jsPath)) return null;
  return jsPath;
}

/**
 * Last-resort .cmd → JS rewrite when the npm-layout walk in
 * `resolveJsEntryUnderWindowsShim` returns null (e.g. user moved their
 * npm prefix, package.json's `bin` field changed shape upstream, or
 * `node_modules/@github/copilot/` was relocated by a tool we don't
 * know about). Every npm-generated `.cmd` shim contains a quoted JS
 * path embedded in its body — we read the file, regex out the first
 * `*.js` reference, expand the `%~dp0` token to the shim's directory,
 * and verify the resulting path exists. Works for npm/pnpm/yarn shims
 * regardless of where `node_modules/` actually lives.
 *
 * Returns null on any failure (read error, no JS reference found,
 * resolved path doesn't exist) so the caller can fall through to its
 * raw-shim fallback.
 */
function resolveJsEntryFromCmdContents(shimPath: string): string | null {
  if (process.platform !== 'win32') return null;
  if (!shimPath.toLowerCase().endsWith('.cmd')) return null;
  let contents: string;
  try {
    contents = readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
  // npm shims contain a line like:
  //   "%_prog%"  "%dp0%\node_modules\@github\copilot\bin\copilot.js" %*
  // pnpm/yarn variants differ in the surrounding tokens but always
  // quote a `*.js` path. Match either single backticks (rare) or
  // double-quoted strings ending in `.js`.
  const m = contents.match(/["`]([^"`\n]*\.js)["`]/);
  if (!m) return null;
  // Expand npm-shim tokens. `%~dp0` and `%dp0%` both expand to the
  // shim's directory with a trailing backslash; normalise both forms.
  const shimDir = dirname(shimPath);
  let resolved = m[1].replace(/%~?dp0%?\\?/gi, shimDir + '\\');
  // npm-style shims sometimes use forward slashes inside the quoted
  // path; Node handles either on Windows but normalising avoids
  // surprises in the existsSync check.
  resolved = resolved.replace(/\//g, '\\');
  return existsSync(resolved) ? resolved : null;
}

function resolveCopilotBinary(): string | null {
  const home = homedir();
  const fallbackPaths: string[] =
    process.platform === 'win32'
      ? [
          joinPath(home, 'AppData', 'Local', 'Programs', 'copilot', 'copilot.exe'),
          joinPath(home, 'AppData', 'Roaming', 'npm', 'copilot.cmd'),
          'C:\\Program Files\\GitHub CLI\\copilot.exe',
        ]
      : [
          joinPath(home, '.local', 'bin', 'copilot'),
          '/opt/homebrew/bin/copilot',
          '/usr/local/bin/copilot',
          '/home/linuxbrew/.linuxbrew/bin/copilot',
          '/usr/bin/copilot',
        ];
  const found = resolveBinaryOnPath('copilot', fallbackPaths);
  if (!found) return null;

  // Windows-only: rewrite `.cmd` shims to the underlying JS so the
  // SDK takes its `isJsFile` spawn branch (CVE-2024-27980 prevents
  // `child_process.spawn` from launching `.cmd` directly). See
  // `resolveJsEntryUnderWindowsShim` for the full rationale.
  //
  // Two-stage resolution: prefer the npm-layout walk (cheap, structured),
  // fall back to parsing the shim file's contents for an embedded JS
  // path (works for any layout that ships a standard cmd shim, including
  // pnpm-global and relocated npm prefixes).
  const jsAlt =
    resolveJsEntryUnderWindowsShim(found) ?? resolveJsEntryFromCmdContents(found);
  if (jsAlt) {
    console.error(
      `[bridge] Resolved Windows .cmd shim to JS entry to bypass spawn-EINVAL: ${jsAlt}`,
    );
    return jsAlt;
  }
  // Diagnostic: if we resolved a `.cmd` shim but couldn't rewrite it
  // to a JS entry, the SDK is about to die with `spawn EINVAL`. Log
  // loudly so the next investigation doesn't have to reverse-engineer
  // why the model menu shows the static fallback list.
  if (
    process.platform === 'win32' &&
    found.toLowerCase().endsWith('.cmd')
  ) {
    console.error(
      `[bridge] WARNING: resolved Windows .cmd shim but could not rewrite ` +
        `to a JS entry — SDK spawn will likely fail with EINVAL. ` +
        `Resolved path: ${found}. ` +
        `If this is your install, the bridge needs a wider .cmd-parsing fallback.`,
    );
  }
  return found;
}

// ZenUI protocol types
interface ZenUiMessage {
  type: string;
  [key: string]: unknown;
}

type ZenUiPermissionMode = 'default' | 'accept_edits' | 'plan' | 'bypass';

// `UserInputRequest` / `UserInputResponse` are defined in @github/copilot-sdk's
// types.d.ts but the package's index.d.ts does not re-export them, so we
// mirror the structural shape locally. Keep in sync with
// node_modules/@github/copilot-sdk/dist/types.d.ts:550-577.
interface UserInputRequest {
  question: string;
  choices?: string[];
  allowFreeform?: boolean;
}
interface UserInputResponse {
  answer: string;
  wasFreeform: boolean;
}

// Pending round-trip resolvers keyed by request_id. Populated when the SDK
// asks the host (via permission/user-input handler), drained when an
// `answer_*` message arrives on stdin.
const pendingUserInputs = new Map<string, (resp: UserInputResponse) => void>();
// Permission resolvers carry the original `PermissionRequest` alongside
// the resolver because SDK v0.3.0's `'approve-for-session'` /
// `'approve-for-location'` decisions require an `approval` object whose
// shape depends on the request's `kind` (read/write/mcp/etc.). Without
// the request stashed, we can't construct the matching approval at
// answer time.
interface PendingPermission {
  resolve: (result: PermissionRequestResult) => void;
  request: PermissionRequest;
}
const pendingPermissions = new Map<string, PendingPermission>();

/**
 * Wire-shape user MCP entry shipped from Rust via
 * `set_user_mcp_servers`. Mirrors `wire::CopilotUserMcpEntry`. Each
 * entry is converted to the SDK's `mcpServers` SessionConfig shape
 * (stdio / http / sse). The flowstate orchestration entry is added
 * separately in `createSession` and always overrides any user entry
 * named `"flowstate"`.
 */
interface CopilotUserMcpEntryWire {
  name: string;
  transport: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

/**
 * Most-recently-shipped user MCP map, keyed by entry name. Read by
 * `createSession` when assembling `SessionConfig.mcpServers`.
 * Rebuilt every time `set_user_mcp_servers` arrives.
 */
let userMcpServers: Record<string, unknown> = {};

function applyUserMcpServers(entries: CopilotUserMcpEntryWire[]): void {
  const next: Record<string, unknown> = {};
  for (const entry of entries) {
    if (!entry || !entry.name || entry.name === 'flowstate') continue;
    if (entry.transport === 'stdio') {
      if (!entry.command) continue;
      next[entry.name] = {
        type: 'stdio',
        command: entry.command,
        args: entry.args ?? [],
        env: entry.env ?? {},
      };
    } else if (entry.transport === 'http' || entry.transport === 'sse') {
      if (!entry.url) continue;
      next[entry.name] = {
        type: entry.transport,
        url: entry.url,
      };
    } else {
      console.error(
        `[bridge] Skipping user MCP ${entry.name}: unknown transport ${entry.transport}`,
      );
    }
  }
  userMcpServers = next;
  console.error(
    `[bridge] Applied user MCP servers: ${Object.keys(next).join(', ') || '(none)'}`,
  );
}

/** Write a stream event JSON line to stdout. */
function writeStream(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ type: 'stream', ...payload }) + '\n');
}

/**
 * Resolve every still-pending permission/user-input handler with a
 * "turn aborted" sentinel and clear both maps.
 *
 * Without this, an `interrupt` (or an error that aborts `sendPrompt`
 * mid-flight) leaves resolvers dangling in both Maps, hanging the
 * promise chain inside the SDK's `canUseTool`/`askUser` invocation and
 * leaking the closures for the lifetime of the bridge process. Run this
 * whenever a turn ends — on interrupt, on `sendPrompt` error, and on
 * normal completion's finally-block — so the bridge enters the next
 * turn with clean state.
 */
function drainPendingOnAbort(): void {
  for (const [, resolver] of pendingUserInputs) {
    resolver({ answer: '[aborted]', wasFreeform: true });
  }
  pendingUserInputs.clear();
  for (const [, entry] of pendingPermissions) {
    // SDK v0.3.0 renamed `'denied-interactively-by-user'` → `'reject'`
    // and added `'user-not-available'` for cases where there's no UI
    // to ask. The drain path fires on interrupt / send_prompt error,
    // i.e. the user explicitly aborted — `'reject'` matches that
    // intent.
    entry.resolve({ kind: 'reject' });
  }
  pendingPermissions.clear();
}

/**
 * Build the `approval` payload required by `approve-for-session` /
 * `approve-for-location` from the originating `PermissionRequest`.
 * Returns `null` for request kinds that have no matching session-scoped
 * approval shape (`url`, `hook`, partially-known `custom-tool`); the
 * caller falls back to a single-shot `approve-once` so the user's
 * "Allow Always" intent still approves *this* call instead of being
 * denied because we couldn't construct a session-scope.
 *
 * The simple kinds (`read`, `write`, `memory`) round-trip 1:1 to their
 * approval shape. `mcp` requires server/tool identifiers which the
 * `PermissionRequest` carries on a `mcpRequest` extension when
 * dispatched by the SDK. `shell` would map to a `commands` approval
 * but we don't yet have a way to extract the command identifier from
 * the request — falls back to one-shot until that's plumbed.
 */
function buildSessionApproval(
  req: PermissionRequest,
): unknown | null {
  switch (req.kind) {
    case 'read':
      return { kind: 'read' };
    case 'write':
      return { kind: 'write' };
    case 'memory':
      return { kind: 'memory' };
    case 'mcp': {
      // The MCP variant of PermissionRequest carries serverName /
      // toolName on the structural request object. Fall back to
      // one-shot if either is missing — the SDK rejects an
      // incomplete approval payload.
      const r = req as PermissionRequest & {
        serverName?: string;
        toolName?: string | null;
      };
      if (typeof r.serverName !== 'string') return null;
      return {
        kind: 'mcp',
        serverName: r.serverName,
        toolName: typeof r.toolName === 'string' ? r.toolName : null,
      };
    }
    // shell needs a command identifier we don't have; url / hook /
    // custom-tool have no read-across to a session-scope shape.
    case 'shell':
    case 'url':
    case 'hook':
    case 'custom-tool':
    default:
      return null;
  }
}

/** Best-effort markdown bullet/numbered-list parser for plan content. */
function parsePlanSteps(raw: string): Array<{ title: string; detail?: string }> {
  if (!raw) return [];
  const steps: Array<{ title: string; detail?: string }> = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    const match = trimmed.match(/^(?:[-*]|\d+\.)\s+(.*)$/);
    if (match) {
      steps.push({ title: match[1] });
    }
  }
  return steps;
}

class CopilotBridge {
  private client: CopilotClient | null = null;
  private session: any = null;
  // Closures registered at session creation read this field on every callback,
  // so a per-turn `permission_mode` from sendPrompt can change handler behavior
  // without re-registering anything on the SDK.
  private currentPermissionMode: ZenUiPermissionMode = 'accept_edits';

  /**
   * Permission decision policy. Returns either an immediate
   * PermissionRequestResult, or `null` to indicate "forward this request to
   * ZenUI and wait for the user to decide via answer_permission".
   */
  private decidePermissionLocally(
    req: PermissionRequest,
  ): PermissionRequestResult | null {
    // SDK v0.3.0 renamed `'approved'` → `'approve-once'` (single
    // call) and added the scoped variants `'approve-for-session'` /
    // `'approve-for-location'`. Auto-decisions here all use
    // `'approve-once'` — the local policy doesn't carry "always
    // allow" semantics, those flow through `answer_permission` from
    // the user's interactive choice.
    const mode = this.currentPermissionMode;
    if (mode === 'bypass') {
      return { kind: 'approve-once' };
    }
    if (mode === 'accept_edits' || mode === 'plan') {
      // Auto-approve read/write file ops; route shell/mcp/url/custom-tool
      // through the user.
      if (req.kind === 'read' || req.kind === 'write') {
        return { kind: 'approve-once' };
      }
      return null;
    }
    // 'default' — ask the user about everything.
    return null;
  }

  async start(): Promise<void> {
    console.error('[bridge] Starting GitHub Copilot SDK Bridge...');

    // Resolve the absolute path to the `copilot` CLI binary.
    //
    // The upstream @github/copilot-sdk validates `cliPath` with
    // `fs.existsSync(cliPath)`, which is a CWD-relative file check —
    // a bare name like "copilot" never resolves through PATH. So we
    // MUST hand the SDK an absolute path.
    //
    // We do the PATH walk in pure Node so this works identically on
    // Linux, macOS, and Windows with no shell, no `which`/`where`
    // subprocess, and no extra npm dep:
    //   - `process.env.PATH` split by `path.delimiter` (':' on POSIX,
    //     ';' on Windows)
    //   - for each PATH entry, try `<entry>/<name><ext>` for every
    //     ext in PATHEXT on Windows (.EXE/.CMD/...) or just '' on POSIX
    //   - first hit that `existsSync` is the resolved binary
    //
    // If that fails (PATH not inherited, copilot installed somewhere
    // unusual), fall back to a short list of well-known install
    // locations across the three OSes.
    const copilotPath = resolveCopilotBinary();

    if (!copilotPath) {
      throw new Error(
        'Copilot CLI not found. Install `@github/copilot` (e.g. via the official ' +
          'GitHub Copilot CLI installer) and ensure the `copilot` binary is on PATH ' +
          'when launching this process.',
      );
    }

    console.error(`[bridge] Resolved copilot CLI at: ${copilotPath}`);

    // Create client with system CLI (SDK 1.0+: `connection` replaces
    // `useStdio` + `cliPath`).
    this.client = new CopilotClient({
      connection: RuntimeConnection.forStdio({ path: copilotPath }),
      logLevel: 'info',
    });

    console.error('[bridge] Connecting to Copilot CLI...');
    await this.client.start();
    console.error('[bridge] Connected to Copilot CLI');
  }

  async createSession(
    cwd: string,
    model?: string,
    resumeSessionId?: string,
    flowstateSessionId?: string,
  ): Promise<string> {
    if (!this.client) {
      throw new Error('Client not started');
    }

    const selectedModel = model ?? 'gpt-4o';

    // HANDLER SIGNATURE: pre-0.2.1 SDKs invoked these handlers with two
    // positional args `(request, invocation)`; 0.2.1+ collapsed both
    // into a single context bag (mirroring the change `onElicitationRequest`
    // got in the same release). 0.3.0 keeps the single-context shape.
    //
    // We accept both forms by checking for a `request` property on the
    // incoming arg. This makes the bridge resilient to future minor
    // signature tweaks without forcing a hard pin to one specific SDK
    // shape — and matches the JS-runtime reality that "extra positional
    // args are ignored" when the SDK passes only one.
    const permissionHandler = async (
      arg: PermissionRequest | { request: PermissionRequest; sessionId?: string },
    ): Promise<PermissionRequestResult> => {
      const req: PermissionRequest =
        (arg as { request?: PermissionRequest }).request ?? (arg as PermissionRequest);
      const local = this.decidePermissionLocally(req);
      if (local !== null) {
        return local;
      }
      // Forward to ZenUI and wait for the user to answer.
      const requestId = randomUUID();
      writeStream({
        event: 'permission_request',
        request_id: requestId,
        tool_name: req.kind,
        input: req,
        suggested: 'allow',
      });
      return await new Promise<PermissionRequestResult>((resolve) => {
        // Stash the request alongside the resolver so an
        // `allow_always` answer can construct the matching
        // `approve-for-session` approval payload — see
        // `buildSessionApproval` and the `answer_permission`
        // handler.
        pendingPermissions.set(requestId, { resolve, request: req });
      });
    };

    const userInputHandler = async (
      arg: UserInputRequest | { request: UserInputRequest; sessionId?: string },
    ): Promise<UserInputResponse> => {
      const req: UserInputRequest =
        (arg as { request?: UserInputRequest }).request ?? (arg as UserInputRequest);
      const requestId = randomUUID();
      writeStream({
        event: 'user_question',
        request_id: requestId,
        question: req.question,
        choices: req.choices ?? null,
        allow_freeform: req.allowFreeform ?? true,
      });
      return await new Promise<UserInputResponse>((resolve) => {
        pendingUserInputs.set(requestId, resolve);
      });
    };

    // `streaming: true` is REQUIRED for the SDK to emit incremental
    // `assistant.message_delta` / `assistant.reasoning_delta` events.
    // Without it, the SDK only fires the final `assistant.message` /
    // `assistant.reasoning` events and the UI sees only the complete
    // response in one shot. See
    // https://github.com/github/copilot-sdk README.
    //
    // `workingDirectory` MUST be set explicitly. Without it, the SDK
    // defaults tool operations (bash, file reads, edits, …) to the
    // bridge's own cwd — i.e. the rust-embed extraction dir under
    // `~/Library/Caches/zenui/copilot-bridge-<hash>/`, which is not a
    // project at all. The Rust adapter passes the zenui session cwd via
    // the `cwd` parameter on this call; forward it here.
    // Cross-provider orchestration: when the Rust adapter has
    // supplied a flowstate session id AND the bridge was spawned
    // with the loopback HTTP env vars (populated by the Tauri app
    // after the HTTP listener bound), register a `flowstate` MCP
    // server in this session's `SessionConfig.mcpServers`. The
    // Copilot SDK will spawn `flowstate mcp-server --session-id …`
    // as a stdio subprocess, the model will see flowstate's
    // orchestration tools alongside its built-ins, and every tool
    // call roundtrips to the runtime via the loopback HTTP.
    //
    // Skipping this entire block when any piece is missing keeps
    // the bridge forward-compatible with older Rust adapters and
    // dev builds that deliberately don't mount the loopback.
    //
    // No auth token — the loopback bind is the only boundary.
    const flowstateHttpBase = process.env.FLOWSTATE_HTTP_BASE;
    const flowstateExePath = process.env.FLOWSTATE_EXECUTABLE_PATH;
    // `FLOWSTATE_PID` is the flowstate process id — the Rust adapter
    // stamps it into this bridge's env (see provider-github-copilot
    // `spawn_bridge`). Forwarding it into the MCP subprocess env is
    // what lets the stdio proxy watchdog flowstate's liveness and
    // self-exit on parent death (see `mcp-server`'s parent watchdog).
    const flowstatePid = process.env.FLOWSTATE_PID;
    // User-defined MCP servers from `~/.flowstate/mcp.json` (shipped
    // by Rust via `set_user_mcp_servers` right after the bridge ready
    // signal). The flowstate orchestration entry is overlaid below
    // and always wins on a key collision — defence in depth, since
    // Rust already strips any user entry named "flowstate".
    const mcpServers: Record<string, unknown> = { ...userMcpServers };
    if (
      flowstateSessionId &&
      flowstateHttpBase &&
      flowstateExePath
    ) {
      const flowstateEnv: Record<string, string> = {
        FLOWSTATE_SESSION_ID: flowstateSessionId,
        FLOWSTATE_HTTP_BASE: flowstateHttpBase,
      };
      if (flowstatePid) {
        flowstateEnv.FLOWSTATE_PID = flowstatePid;
      }
      // SDK v0.3.0 renamed `MCPLocalServerConfig` → `MCPStdioServerConfig`
      // and (per the rename) the runtime tag `type: 'local'` →
      // `type: 'stdio'`. The shape is otherwise identical
      // (command/args/env). Older SDKs will reject this tag with an
      // unknown-server-type error — we're committed to >= 0.3.0 (see
      // package.json).
      mcpServers.flowstate = {
        type: 'stdio',
        command: flowstateExePath,
        args: [
          'mcp-server',
          '--http-base',
          flowstateHttpBase,
          '--session-id',
          flowstateSessionId,
        ],
        env: flowstateEnv,
      };
    }

    const baseConfig: Record<string, unknown> = {
      model: selectedModel,
      streaming: true,
      workingDirectory: cwd,
      onPermissionRequest: permissionHandler,
      onUserInputRequest: userInputHandler,
    };
    if (Object.keys(mcpServers).length > 0) {
      baseConfig.mcpServers = mcpServers;
    }

    // Resume path: if the Rust adapter handed us a previously-persisted
    // native_thread_id, try to rehydrate that Copilot-server-side
    // session so the model sees the full prior conversation. If the
    // upstream doesn't recognise the id (expired / deleted / stale
    // after a server-side purge) we log a warning and fall through to
    // a fresh createSession. The Rust side captures whichever
    // sessionId we ultimately return and overwrites
    // provider_state.native_thread_id on the next turn_completed, so a
    // stale id self-heals after one round-trip.
    if (resumeSessionId) {
      console.error(
        `[bridge] Resuming session ${resumeSessionId} in: ${cwd} (model: ${selectedModel})`,
      );
      try {
        this.session = await this.client.resumeSession(
          resumeSessionId,
          baseConfig as unknown as Parameters<typeof this.client.resumeSession>[1],
        );
      } catch (err) {
        console.error(
          `[bridge] Resume failed for ${resumeSessionId}, falling back to fresh session: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        this.session = undefined;
      }
    }

    if (!this.session) {
      console.error(
        `[bridge] Creating session in: ${cwd} (model: ${selectedModel})`,
      );
      // Double cast through `unknown` because we widened baseConfig
      // to `Record<string, unknown>` to allow conditional insertion
      // of the `mcpServers` field. The shape is still compatible
      // with `SessionConfig` at runtime — we're just telling TS "we
      // know what we're doing."
      this.session = await this.client.createSession(
        baseConfig as unknown as Parameters<typeof this.client.createSession>[0],
      );
    }

    // Plan-mode visibility: when the model decides to exit plan mode, surface
    // the proposed plan to ZenUI as a read-only plan card. NOTE: the SDK
    // documents `session.respondToExitPlanMode()` in the event docstring but
    // no such method is exposed in the public API, so this is observe-only —
    // we cannot currently route an accept/reject decision back to the model.
    this.session.on('exit_plan_mode.requested', (event: any) => {
      const data = event?.data ?? {};
      const raw: string = data.planContent ?? data.summary ?? '';
      writeStream({
        event: 'plan_proposed',
        plan_id: data.requestId ?? randomUUID(),
        title: 'Copilot plan',
        steps: parsePlanSteps(raw),
        raw,
      });
    });

    // Placeholder: when the Copilot SDK exposes an enter_plan_mode
    // event, wire it here so the frontend can sync the mode selector.
    // this.session.on('enter_plan_mode.requested', (event: any) => {
    //   writeStream({
    //     event: 'plan_mode_entered',
    //     call_id: event?.data?.requestId ?? randomUUID(),
    //   });
    // });

    // CopilotSession exposes a non-optional `sessionId: string` per the
    // SDK's type definition. If the SDK ever violates that contract we
    // want a loud error, not a silent fallback to a dead label string.
    const sessionId = this.session.sessionId;
    if (!sessionId) {
      throw new Error(
        'Copilot SDK returned a session without a sessionId — upstream SDK contract broken',
      );
    }
    console.error(`[bridge] Session ready: ${sessionId}`);

    return sessionId;
  }

  async sendPrompt(
    prompt: string,
    permissionMode: ZenUiPermissionMode,
    // Mirrors `zenui_provider_api::ReasoningEffort`. Copilot itself
    // doesn't differentiate `xhigh` / `max` today (its own capability
    // model is coarser), but the type must match the Rust wire
    // format so a direct RPC caller keeps type safety — and the
    // Claude-SDK bridge uses the same 6-level shape.
    reasoningEffort?:
      | 'minimal'
      | 'low'
      | 'medium'
      | 'high'
      | 'xhigh'
      | 'max',
    images: Array<{ media_type: string; data_base64: string }> = [],
  ): Promise<string> {
    if (!this.session) {
      throw new Error('No active session');
    }

    // Stash the per-turn mode so the closures registered at session creation
    // (permissionHandler / userInputHandler) read the right policy on this turn.
    this.currentPermissionMode = permissionMode;
    console.error(
      `[bridge] Sending prompt (${prompt.length} chars, mode=${permissionMode}, effort=${reasoningEffort ?? 'unset'})`,
    );

    // Copilot tracks session-level collaboration mode via `session.rpc.mode.set`.
    // Values: "interactive" (normal tool execution) or "plan" (plan-only, model
    // calls exit_plan_mode when done). ZenUI's Plan mode must set "plan"; all
    // other ZenUI modes map to "interactive" so the model actually executes tools.
    // See https://github.com/github/copilot-sdk/blob/main/nodejs/test/e2e/rpc.test.ts
    try {
      const targetMode = permissionMode === 'plan' ? 'plan' : 'interactive';
      await this.session.rpc.mode.set({ mode: targetMode });
      console.error(`[bridge] Session mode set to ${targetMode}`);
    } catch (err) {
      console.error(
        `[bridge] Failed to set session mode: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Subscribe to streaming events. Each returns an unsubscribe fn.
    const unsubs: Array<() => void> = [];
    let deltasSeen = 0;
    let lastAssistantMessage: string | null = null;
    // Context-window usage buffered from `session.usage_info` so that
    // when `assistant.usage` fires we can compose a full turn_usage
    // event in one shot. The Copilot SDK reports these in two
    // separate events, so we hold the latest context snapshot here.
    let latestTokenLimit: number | null = null;
    let latestCurrentTokens: number | null = null;
    // Max silence between any two consecutive SDK events before we
    // consider the session hung. Resets on every meaningful event via
    // resetIdleTimer(), so long agentic turns survive as long as the
    // SDK keeps emitting — only genuine silences trigger the timeout.
    const idleTimeoutMs = 10 * 60 * 1_000;
    // `session.sendAndWait()` waits only for `session.idle`. In practice
    // some Copilot turns produce a complete root assistant turn
    // (`assistant.turn_end` + final `assistant.message`) but never emit
    // `session.idle`, which turns a successful response into a hard
    // timeout. Wait on the streamed turn lifecycle directly,
    // still preferring `session.idle` when it arrives.
    const turnEndSettleMs = 1500;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let turnEndSettleTimer: ReturnType<typeof setTimeout> | undefined;
    let openTurns = 0;         // root-agent turns currently in flight
    let turnEnded = false;
    let turnResolved = false;
    let resolveTurn!: () => void;
    let rejectTurn!: (err: Error) => void;
    const turnComplete = new Promise<void>((resolve, reject) => {
      resolveTurn = () => {
        if (turnResolved) return;
        turnResolved = true;
        resolve();
      };
      rejectTurn = (err: Error) => {
        if (turnResolved) return;
        turnResolved = true;
        reject(err);
      };
    });
    // Some Copilot turns emit the root `assistant.turn_end` before all
    // trailing stream events (tool completions, final assistant.message,
    // usage snapshots, etc.) have landed. Treat turn_end as "start a
    // quiet-period timer", then re-arm that timer on every subsequent
    // event so we only resolve once the stream has actually gone quiet.
    const settleAfterTurnEnd = () => {
      if (!turnEnded || turnResolved) return;
      if (turnEndSettleTimer) clearTimeout(turnEndSettleTimer);
      turnEndSettleTimer = setTimeout(() => {
        resolveTurn();
      }, turnEndSettleMs);
    };
    const noteTurnActivity = () => {
      if (!turnEnded || turnResolved) return;
      settleAfterTurnEnd();
    };
    // Debounced idle watchdog. Re-arms on every meaningful SDK event so
    // the timer only fires when the SDK goes completely silent for
    // idleTimeoutMs. Applied in addition to (not instead of) the
    // turnEndSettleTimer — they serve different purposes.
    const resetIdleTimer = () => {
      if (turnResolved) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (lastAssistantMessage !== null || turnEnded) {
          console.error(
            `[bridge] Idle timeout: no SDK events for ${idleTimeoutMs}ms; ` +
              'returning completed turn output',
          );
          resolveTurn();
          return;
        }
        rejectTurn(
          new Error(
            `Idle timeout after ${idleTimeoutMs}ms: no SDK events received`,
          ),
        );
      }, idleTimeoutMs);
    };

    // Copilot quota ids come from the SDK's `quotaSnapshots` map —
    // known ids include "chat", "completions", "premium_interactions".
    // Pretty-print the ones we know about, title-case the rest as a
    // safe default so arbitrary future ids still read reasonably.
    const copilotQuotaLabel = (id: string): string => {
      const known: Record<string, string> = {
        chat: 'Chat',
        completions: 'Completions',
        premium_interactions: 'Premium interactions',
      };
      if (known[id]) return known[id];
      return id
        .split('_')
        .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
        .join(' ');
    };

    // Text deltas
    unsubs.push(
      this.session.on('assistant.message_delta', (event: any) => {
        const delta: string = event?.data?.deltaContent ?? '';
        if (delta) {
          deltasSeen++;
          writeStream({ event: 'text_delta', delta });
          noteTurnActivity();
          resetIdleTimer();
        }
      }),
    );

    // Fallback: some models (e.g. gpt-4o) emit only the final assistant.message
    // without per-token deltas. If no deltas fired, emit the full content as one delta.
    unsubs.push(
      this.session.on('assistant.message', (event: any) => {
        const content: string = event?.data?.content ?? '';
        lastAssistantMessage = content;
        if (deltasSeen === 0) {
          if (content) {
            writeStream({ event: 'text_delta', delta: content });
          }
        }
        deltasSeen = 0;
        noteTurnActivity();
        resetIdleTimer();
        settleAfterTurnEnd();
      }),
    );

    // Reasoning deltas
    unsubs.push(
      this.session.on('assistant.reasoning_delta', (event: any) => {
        const delta: string = event?.data?.deltaContent ?? '';
        if (delta) {
          writeStream({ event: 'reasoning_delta', delta });
          noteTurnActivity();
          resetIdleTimer();
        }
      }),
    );

    // Tool execution start
    unsubs.push(
      this.session.on('tool.execution_start', (event: any) => {
        const d = event?.data ?? {};
        writeStream({
          event: 'tool_started',
          call_id: d.toolCallId ?? '',
          name: d.toolName ?? '',
          args: d.arguments ?? {},
        });
        noteTurnActivity();
        resetIdleTimer();
      }),
    );

    // Tool execution complete
    unsubs.push(
      this.session.on('tool.execution_complete', (event: any) => {
        const d = event?.data ?? {};
        const success: boolean = d.success ?? true;
        const output: string =
          d.result?.detailedContent ?? d.result?.content ?? '';
        // error info: look for nested error object
        const errMsg: string | undefined = !success
          ? (d.error?.message ?? d.error?.text ?? 'Tool failed')
          : undefined;
        writeStream({
          event: 'tool_completed',
          call_id: d.toolCallId ?? '',
          output,
          ...(errMsg !== undefined ? { error: errMsg } : {}),
        });
        noteTurnActivity();
        resetIdleTimer();
      }),
    );

    // Track when a root-agent turn starts so we can cancel a settle
    // timer that fired between iterations of a multi-turn agentic loop.
    // The Copilot SDK emits assistant.turn_start / assistant.turn_end
    // pairs for every reasoning iteration, not just for the final one.
    // Without this handler, the 1500 ms settle window fires during the
    // inter-turn silence (model reasoning), which resolves the bridge
    // promise prematurely after only 2-3 tool calls.
    unsubs.push(
      this.session.on('assistant.turn_start', (event: any) => {
        if (event?.agentId) return;   // skip sub-agent turns
        openTurns++;
        // Cancel any settle timer that started after the previous
        // turn_end — a new turn is beginning so we are not done yet.
        turnEnded = false;
        if (turnEndSettleTimer) {
          clearTimeout(turnEndSettleTimer);
          turnEndSettleTimer = undefined;
        }
        noteTurnActivity();
        resetIdleTimer();
      }),
    );

    // Root turn completion. This is more reliable than `session.idle`
    // for determining when the current response is done streaming.
    // Only begin settling once all open root-agent turns have ended —
    // multi-turn agentic runs emit one turn_end per iteration, and the
    // next iteration's turn_start cancels the timer if it arrives in
    // time.  session.idle (below) resolves immediately when it fires.
    unsubs.push(
      this.session.on('assistant.turn_end', (event: any) => {
        if (event?.agentId) return;
        openTurns = Math.max(0, openTurns - 1);
        resetIdleTimer();
        if (openTurns === 0) {
          turnEnded = true;
          settleAfterTurnEnd();
        }
      }),
    );

    // Session error
    unsubs.push(
      this.session.on('session.error', (event: any) => {
        const msg: string = event?.data?.message ?? 'Unknown Copilot error';
        console.error(`[bridge] Session error: ${msg}`);
        writeStream({ event: 'info', message: `Copilot error: ${msg}` });
        noteTurnActivity();
        resetIdleTimer();
        rejectTurn(new Error(msg));
      }),
    );

    // Canonical SDK "done" signal when it appears. Resolve immediately:
    // any trailing usage snapshots have already been observed in practice,
    // and if not, they're not worth turning a good response into a timeout.
    unsubs.push(
      this.session.on('session.idle', () => {
        resolveTurn();
      }),
    );

    // Context window snapshot. Buffered; flushed when assistant.usage
    // fires with concrete per-turn tokens.
    unsubs.push(
      this.session.on('session.usage_info', (event: any) => {
        const d = event?.data ?? {};
        if (typeof d.tokenLimit === 'number') latestTokenLimit = d.tokenLimit;
        if (typeof d.currentTokens === 'number')
          latestCurrentTokens = d.currentTokens;
        noteTurnActivity();
        resetIdleTimer();
      }),
    );

    // Per-API-call token usage + rate-limit snapshots. Composes a
    // turn_usage event combining the per-call tokens with the
    // latest buffered context-window info, and fans out one
    // rate_limit_update per quotaSnapshot entry.
    unsubs.push(
      this.session.on('assistant.usage', (event: any) => {
        const d = event?.data ?? {};
        if (d.inputTokens != null || d.outputTokens != null) {
          // Prefer `currentTokens` from session.usage_info as the
          // authoritative "how full is the window" reading —
          // Copilot's SDK computes that for us, so we surface it
          // via output_tokens being the delta we just added. Keep
          // the contextWindow denominator from tokenLimit so the
          // Flowstate UI renders N / M correctly.
          writeStream({
            event: 'turn_usage',
            usage: {
              inputTokens: latestCurrentTokens ?? d.inputTokens ?? 0,
              outputTokens: d.outputTokens ?? 0,
              cacheReadTokens: d.cacheReadTokens ?? null,
              cacheWriteTokens: d.cacheWriteTokens ?? null,
              contextWindow: latestTokenLimit ?? null,
              totalCostUsd: d.cost ?? null,
              durationMs: d.duration ?? null,
              model: d.model ?? null,
            },
          });
          noteTurnActivity();
          resetIdleTimer();
        }

        const snapshots = d.quotaSnapshots as
          | Record<
              string,
              {
                isUnlimitedEntitlement?: boolean;
                entitlementRequests?: number;
                usedRequests?: number;
                remainingPercentage?: number;
                resetDate?: string;
                overage?: number;
                usageAllowedWithExhaustedQuota?: boolean;
              }
            >
          | undefined;
        if (snapshots) {
          for (const [bucketId, q] of Object.entries(snapshots)) {
            if (q.isUnlimitedEntitlement) continue;
            const remaining = q.remainingPercentage ?? 1;
            const utilization = Math.max(0, Math.min(1, 1 - remaining));
            const isUsingOverage = (q.overage ?? 0) > 0;
            const exhausted = utilization >= 1;
            const status = exhausted
              ? q.usageAllowedWithExhaustedQuota
                ? 'allowed_warning'
                : 'rejected'
              : utilization >= 0.8
                ? 'allowed_warning'
                : 'allowed';
            const resetsAt = q.resetDate
              ? Date.parse(q.resetDate)
              : null;
            writeStream({
              event: 'rate_limit_update',
              rate_limit_info: {
                bucket: bucketId,
                label: copilotQuotaLabel(bucketId),
                status,
                utilization,
                resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
                isUsingOverage,
              },
            });
            noteTurnActivity();
            resetIdleTimer();
          }
        }
      }),
    );

    try {
      // The Copilot SDK does not have a documented `reasoning_effort`
      // field; we forward it alongside the prompt so the SDK can pick
      // it up if a future version supports it, and ignore it silently
      // otherwise.
      const sendPayload: Record<string, unknown> = { prompt };
      if (reasoningEffort !== undefined) {
        sendPayload.reasoning_effort = reasoningEffort;
      }
      // Multimodal: convert each image into a Copilot SDK
      // `BlobAttachment` (inline base64 binary, no disk write
      // needed) and add to the prompt payload. Available since
      // SDK v0.2.0. Older SDKs that don't recognise the
      // `attachments` field would silently drop it; we're committed
      // to >= 0.3.0 (see package.json).
      //
      // The runtime widens the channel to any media type — Copilot's
      // server-side may reject non-image MIMEs, but passing the
      // bytes through keeps the bridge honest with what the user
      // attached and surfaces the provider error rather than
      // dropping silently.
      if (images.length > 0) {
        sendPayload.attachments = images.map((img) => ({
          kind: 'blob' as const,
          mimeType: img.media_type,
          data: img.data_base64,
        }));
      }
      // Arm the idle watchdog before sending. resetIdleTimer() will be
      // called on every subsequent SDK event, so the timer only fires
      // when the SDK goes completely silent for idleTimeoutMs.
      resetIdleTimer();
      await this.session.send(sendPayload as { prompt: string });
      await turnComplete;
      const content: string = lastAssistantMessage ?? '[No response from Copilot]';
      console.error('[bridge] Turn complete');
      return content;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (turnEndSettleTimer) clearTimeout(turnEndSettleTimer);
      // Always unsubscribe so handlers from this turn don't leak into the next.
      unsubs.forEach((fn) => fn());
    }
  }

  async interrupt(): Promise<void> {
    if (!this.session) return;
    console.error('[bridge] Interrupting session...');
    try {
      await this.session.interrupt();
    } catch {
      // interrupt may throw if not in-flight; ignore
    }
  }

  async listModels(): Promise<
    Array<{
      value: string;
      label: string;
      contextWindow?: number;
      maxOutputTokens?: number;
    }>
  > {
    if (!this.client) {
      throw new Error('Client not started');
    }
    const models = await this.client.listModels();
    return models.map((m: any) => {
      // The Copilot SDK exposes the model's ceilings on
      // `capabilities.limits`. Older SDK builds expose them flat on
      // the entry (see node_modules/@github/copilot/sdk/index.d.ts
      // around the OpenRouter provider shape). Accept both so a
      // Copilot CLI upgrade doesn't silently drop the value.
      const limits = (m.capabilities?.limits ?? {}) as Record<string, unknown>;
      const ctx =
        (typeof m.maxContextWindowTokens === 'number'
          ? m.maxContextWindowTokens
          : undefined) ??
        (typeof limits.max_context_window_tokens === 'number'
          ? (limits.max_context_window_tokens as number)
          : undefined);
      const out =
        (typeof m.maxOutputTokens === 'number'
          ? m.maxOutputTokens
          : undefined) ??
        (typeof limits.max_output_tokens === 'number'
          ? (limits.max_output_tokens as number)
          : undefined);
      const entry: {
        value: string;
        label: string;
        contextWindow?: number;
        maxOutputTokens?: number;
      } = {
        value: (m.id ?? m.value ?? '') as string,
        label: (m.name ?? m.displayName ?? m.id ?? '') as string,
      };
      if (typeof ctx === 'number') entry.contextWindow = ctx;
      if (typeof out === 'number') entry.maxOutputTokens = out;
      return entry;
    });
  }

  /**
   * Enumerate the Copilot session's skills, sub-agents, and MCP
   * servers. Unlike listModels (client-scoped), these live on the
   * session object — so this RPC requires the bridge to already have
   * a session created via `create_session`. Returns the raw SDK
   * shapes; the Rust side maps `userInvocable`, etc. onto our wire
   * types.
   */
  async listCapabilities(): Promise<{
    skills: Array<{
      name: string;
      description: string;
      source: string;
      userInvocable: boolean;
      enabled: boolean;
    }>;
    agents: Array<{
      name: string;
      displayName: string;
      description: string;
    }>;
    mcpServers: Array<{
      name: string;
      status: string;
      source?: string;
      error?: string;
    }>;
  }> {
    if (!this.session) {
      throw new Error('Session not created');
    }
    const [skillsResult, agentResult, mcpResult] = await Promise.all([
      this.session.rpc.skills.list(),
      this.session.rpc.agent.list(),
      this.session.rpc.mcp.list(),
    ]);
    return {
      skills: (skillsResult.skills ?? []).map((s: any) => ({
        name: s.name,
        description: s.description ?? '',
        source: s.source ?? '',
        userInvocable: s.userInvocable === true,
        enabled: s.enabled !== false,
      })),
      agents: (agentResult.agents ?? []).map((a: any) => ({
        name: a.name,
        displayName: a.displayName ?? a.name,
        description: a.description ?? '',
      })),
      mcpServers: (mcpResult.servers ?? []).map((m: any) => ({
        name: m.name,
        status: String(m.status ?? 'unknown'),
        source: m.source,
        error: m.error,
      })),
    };
  }

  async stop(): Promise<void> {
    if (this.session) {
      try {
        await this.session.disconnect();
      } catch {
        // ignore
      }
      this.session = null;
    }
    if (this.client) {
      try {
        await this.client.stop();
      } catch {
        // ignore
      }
      this.client = null;
    }
  }
}

// Main entry point
async function main(): Promise<void> {
  const bridge = new CopilotBridge();

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  // Track the in-flight send_prompt as a background promise so the readline
  // loop can keep processing stdin (specifically `interrupt` and `answer_*`
  // messages) while a turn is running. Without this, awaiting `sendPrompt`
  // inline blocks the loop and the interrupt message never gets read until
  // after the turn completes — which defeats the whole point.
  let promptInFlight: Promise<void> | null = null;

  try {
    await bridge.start();

    // Send ready signal
    process.stdout.write(JSON.stringify({ type: 'ready' }) + '\n');
    console.error('[bridge] Ready for commands');

    // Process incoming messages
    for await (const line of rl) {
      try {
        const msg = JSON.parse(line) as ZenUiMessage;
        console.error(`[bridge] Received: ${msg.type}`);

        switch (msg.type) {
          case 'set_user_mcp_servers': {
            // Rust → bridge: list of user-defined MCPs from
            // `~/.flowstate/mcp.json`. Stored on the bridge and
            // merged into every subsequent session's
            // `SessionConfig.mcpServers` alongside the flowstate
            // orchestration entry. Older bridges hit the `default`
            // arm; Rust treats no-handler as warn-and-continue.
            const rawEntries =
              (msg.servers as CopilotUserMcpEntryWire[] | undefined) ?? [];
            try {
              applyUserMcpServers(rawEntries);
            } catch (err) {
              console.error(
                `[bridge] Failed to apply user MCP servers: ${(err as Error).message}`,
              );
            }
            break;
          }

          case 'create_session': {
            const cwd = (msg.cwd as string) ?? process.cwd();
            const model = msg.model as string | undefined;
            const resumeSessionId = msg.resume_session_id as string | undefined;
            // New in the cross-provider orchestration round: the
            // Rust adapter now passes the flowstate-side session id
            // so the bridge can bake it into
            // `SessionConfig.mcpServers.flowstate`. Older adapters
            // omit this field — `createSession` falls through to the
            // pre-refactor behaviour when it's absent.
            const flowstateSessionId = msg.flowstate_session_id as
              | string
              | undefined;
            const sessionId = await bridge.createSession(
              cwd,
              model,
              resumeSessionId,
              flowstateSessionId,
            );
            process.stdout.write(
              JSON.stringify({ type: 'session_created', session_id: sessionId }) + '\n',
            );
            break;
          }

          case 'send_prompt': {
            if (promptInFlight) {
              process.stdout.write(
                JSON.stringify({
                  type: 'error',
                  error: 'Another turn is already in flight',
                }) + '\n',
              );
              break;
            }
            const prompt = msg.prompt as string;
            const permissionMode =
              ((msg.permission_mode as ZenUiPermissionMode) ?? 'accept_edits');
            const effort = msg.reasoning_effort as
              | 'minimal'
              | 'low'
              | 'medium'
              | 'high'
              | 'xhigh'
              | 'max'
              | undefined;
            // Multimodal attachments forwarded by the Rust adapter.
            // Each entry becomes a `BlobAttachment` on the SDK
            // payload — see sendPrompt for the conversion. Empty /
            // missing → no attachments, single-prompt path.
            const images = (msg.images as
              | Array<{ media_type: string; data_base64: string }>
              | undefined) ?? [];
            promptInFlight = (async () => {
              try {
                const output = await bridge.sendPrompt(
                  prompt,
                  permissionMode,
                  effort,
                  images,
                );
                process.stdout.write(
                  JSON.stringify({ type: 'response', output }) + '\n',
                );
              } catch (err) {
                process.stdout.write(
                  JSON.stringify({
                    type: 'error',
                    error: err instanceof Error ? err.message : String(err),
                  }) + '\n',
                );
              } finally {
                // A turn can end while the SDK still has outstanding
                // `canUseTool` / `askUser` promises awaiting a user
                // decision (most commonly on error paths). Resolve them
                // with abort sentinels so the next turn starts clean;
                // otherwise the resolver closures leak and a
                // subsequent request_id collision would deliver the
                // wrong answer.
                drainPendingOnAbort();
                promptInFlight = null;
              }
            })();
            break;
          }

          case 'answer_user_input': {
            const reqId = msg.request_id as string;
            const resolver = pendingUserInputs.get(reqId);
            if (resolver) {
              pendingUserInputs.delete(reqId);
              resolver({
                answer: (msg.answer as string) ?? '',
                wasFreeform: (msg.was_freeform as boolean) ?? false,
              });
            }
            break;
          }

          case 'cancel_user_input': {
            // SDK's UserInputResponse has no cancel variant, so feed the model a
            // `[cancelled]` sentinel string and mark it as freeform. This unblocks
            // the ask_user tool call; the model reads the sentinel and typically
            // proceeds without the answer.
            const reqId = msg.request_id as string;
            const resolver = pendingUserInputs.get(reqId);
            if (resolver) {
              pendingUserInputs.delete(reqId);
              resolver({ answer: '[cancelled]', wasFreeform: true });
            }
            break;
          }

          case 'answer_permission': {
            // Scoped permission approvals (SDK v0.3.0+):
            //   * 'allow'        → `{ kind: 'approve-once' }` — this
            //                      single tool call only.
            //   * 'allow_always' → `{ kind: 'approve-for-session' }` —
            //                      the SDK auto-approves subsequent
            //                      matching requests for the rest of
            //                      this session, no further prompts.
            //                      Maps onto flowstate's "Always allow"
            //                      affordance without needing a
            //                      separate persistent allowlist.
            //   * 'deny'         → `{ kind: 'reject' }`
            //   * 'deny_always'  → same rejection; the SDK doesn't
            //                      expose a session-scoped denial
            //                      kind, so a future-proof persistent
            //                      block would have to live in
            //                      flowstate's own policy layer.
            //
            // `approve-for-location` (path-scoped approval) exists in
            // the SDK but flowstate's permission card has no path
            // affordance today, so we don't emit it. Add a separate
            // decision wire value if/when the UI grows that surface.
            //
            // The 0.3.0 enum also adds `'user-not-available'` (no UI
            // present) and `'no-result'` (skip without yes/no); both
            // are server/automation-side concerns flowstate doesn't
            // produce from the interactive permission card.
            const reqId = msg.request_id as string;
            const decision = msg.decision as string;
            const entry = pendingPermissions.get(reqId);
            if (entry) {
              pendingPermissions.delete(reqId);
              // Build per-branch — the SDK's PermissionRequestResult
              // is a discriminated union, so a stored union-typed
              // `kind` doesn't narrow at the call site.
              let result: PermissionRequestResult;
              if (decision === 'allow') {
                result = { kind: 'approve-once' };
              } else if (decision === 'allow_always') {
                // Try to construct a session-scoped approval from
                // the original request shape; fall back to a
                // single-shot approve-once when the request kind
                // has no matching session-scope (url, hook, shell
                // without a command id, etc.). Falling back is
                // strictly better than denying — the user clicked
                // "Allow Always", they at minimum want this call
                // through.
                const approval = buildSessionApproval(entry.request);
                if (approval) {
                  // The runtime accepts any of the approval
                  // discriminated-union shapes; cast through
                  // `unknown` so the loose `unknown` from the
                  // builder satisfies the strict union here.
                  result = {
                    kind: 'approve-for-session',
                    approval,
                  } as unknown as PermissionRequestResult;
                } else {
                  result = { kind: 'approve-once' };
                }
              } else {
                // deny / deny_always / unknown
                result = { kind: 'reject' };
              }
              entry.resolve(result);
            }
            break;
          }

          case 'interrupt': {
            await bridge.interrupt();
            // Free any pending permission/user-input resolvers the SDK
            // was waiting on — the user explicitly aborted, so their
            // answers are no longer relevant.
            drainPendingOnAbort();
            process.stdout.write(
              JSON.stringify({ type: 'interrupted' }) + '\n',
            );
            break;
          }

          case 'list_models': {
            try {
              const models = await bridge.listModels();
              process.stdout.write(
                JSON.stringify({ type: 'models', models }) + '\n',
              );
            } catch (err) {
              process.stdout.write(
                JSON.stringify({
                  type: 'error',
                  error: `list_models failed: ${err instanceof Error ? err.message : String(err)}`,
                }) + '\n',
              );
            }
            break;
          }

          case 'list_capabilities': {
            try {
              const caps = await bridge.listCapabilities();
              process.stdout.write(
                JSON.stringify({
                  type: 'capabilities',
                  skills: caps.skills,
                  agents: caps.agents,
                  mcp_servers: caps.mcpServers,
                }) + '\n',
              );
            } catch (err) {
              process.stdout.write(
                JSON.stringify({
                  type: 'error',
                  error: `list_capabilities failed: ${err instanceof Error ? err.message : String(err)}`,
                }) + '\n',
              );
            }
            break;
          }

          case 'shutdown': {
            console.error('[bridge] Shutdown requested');
            if (promptInFlight) {
              try {
                await promptInFlight;
              } catch {
                // already surfaced via `type: 'error'` inside the inflight task
              }
            }
            await bridge.stop();
            process.exit(0);
          }

          default:
            console.error(`[bridge] Unknown message type: ${msg.type}`);
            process.stdout.write(
              JSON.stringify({
                type: 'error',
                error: `Unknown type: ${msg.type}`,
              }) + '\n',
            );
        }
      } catch (err) {
        console.error('[bridge] Error processing message:', err);
        process.stdout.write(
          JSON.stringify({
            type: 'error',
            error: err instanceof Error ? err.message : String(err),
          }) + '\n',
        );
      }
    }
  } finally {
    await bridge.stop();
  }
}

main().catch((err) => {
  console.error('[bridge] Fatal error:', err);
  process.exit(1);
});
