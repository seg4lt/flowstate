//! Write Flowstate's MCP server into each agent CLI's **global** config
//! so terminal-launched `claude` / `codex` / `copilot` / `opencode`
//! and Cursor's global agent tools see the same orchestration tools as
//! Flowstate-spawned chat sessions.
//!
//! Run once (or after installing the `flow` CLI):
//!
//! ```text
//! flow mcp-setup
//! ```
//!
//! Writes a stable `flowstate` MCP entry that runs `flow mcp-server` (or
//! `flowstate mcp-server`). That subprocess reads `daemon.handshake` on
//! **every start**, so the loopback port stays correct across app
//! restarts — you do not re-run setup when Flowstate relaunches.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::handshake::discover_running_daemon;
use crate::mcp_config::flowstate_mcp_proxy_entry;
use crate::orchestration_ipc::OrchestrationIpcInfo;
use crate::user_mcp::RESERVED_FLOWSTATE_KEY;

/// Session id baked into terminal/global MCP configs. Same role as
/// opencode's `"opencode-shared"`: external MCP calls arrive with this
/// origin; the HTTP transport synthesizes per-call turn ids for budget.
pub const TERMINAL_MCP_SESSION_ID: &str = "flowstate-terminal";

#[derive(Debug, Clone, Copy)]
pub struct McpSetupOptions {
    /// Print planned writes without touching disk.
    pub dry_run: bool,
    /// Remove the `flowstate` entry from each provider config.
    pub remove: bool,
}

impl Default for McpSetupOptions {
    fn default() -> Self {
        Self {
            dry_run: false,
            remove: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct McpSetupTargetResult {
    pub provider: &'static str,
    pub path: PathBuf,
    pub action: McpSetupAction,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpSetupAction {
    Written,
    Updated,
    Removed,
    Unchanged,
    Skipped(String),
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct McpSetupReport {
    pub base_url: String,
    pub executable: PathBuf,
    pub session_id: String,
    pub targets: Vec<McpSetupTargetResult>,
}

/// Resolve loopback URL from `daemon.handshake` and the MCP proxy
/// binary path. Fails if Flowstate is not running.
pub fn read_running_flowstate_ipc() -> Result<OrchestrationIpcInfo, String> {
    let hs = discover_running_daemon()?;
    let executable_path = resolve_mcp_proxy_command(&hs)?;
    Ok(OrchestrationIpcInfo {
        base_url: hs.base_url,
        executable_path,
    })
}

/// Binary MCP configs must invoke the **`flow` CLI**, not the
/// `flowstate` GUI binary — macOS app bundles do not reliably speak
/// MCP over stdio when spawned by Copilot/Claude.
fn resolve_mcp_proxy_command(hs: &crate::handshake::DaemonHandshake) -> Result<PathBuf, String> {
    if let Some(home) = dirs::home_dir() {
        let installed = home.join(".local").join("bin").join(flow_binary_name());
        if installed.is_file() {
            return Ok(installed);
        }
    }
    if let Some(exe) = hs.executable_path.as_deref() {
        let app = PathBuf::from(exe);
        if let Some(dir) = app.parent() {
            let sibling = dir.join(flow_binary_name());
            if sibling.is_file() {
                return Ok(sibling);
            }
        }
    }
    let current = std::env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    if is_flow_binary(&current) {
        return Ok(current);
    }
    if let Some(dir) = current.parent() {
        let sibling = dir.join(flow_binary_name());
        if sibling.is_file() {
            return Ok(sibling);
        }
    }
    Err("could not find the `flow` CLI binary.\n\
         In Flowstate: Settings → Command line → Install for me, then run `flow mcp-setup` again.\n\
         If Install fails, rebuild/reinstall the app so the bundle includes \
         Contents/MacOS/flow next to flowstate.\n\
         Do not point MCP configs at the flowstate binary — use `flow mcp-server` only."
        .to_string())
}

fn flow_binary_name() -> &'static str {
    if cfg!(windows) { "flow.exe" } else { "flow" }
}

fn is_flow_binary(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n == "flow" || n == "flow.exe")
}

/// Prefer the path recorded in `daemon.handshake` (written by the
/// running app). When invoked as the `flow` CLI, fall back to a
/// `flowstate` sibling next to the resolved `flow` binary (typical
/// app bundle layout).
fn resolve_flowstate_executable(handshake_path: Option<&str>) -> Result<PathBuf, String> {
    if let Some(path) = handshake_path {
        let p = PathBuf::from(path);
        if p.is_file() {
            return Ok(p);
        }
    }
    let current = std::env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    let file_name = current.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if file_name == "flowstate" || file_name == "flowstate.exe" {
        return Ok(current);
    }
    if let Some(dir) = current.parent() {
        let sibling = if cfg!(windows) {
            dir.join("flowstate.exe")
        } else {
            dir.join("flowstate")
        };
        if sibling.is_file() {
            return Ok(sibling);
        }
    }
    Err("could not resolve the flowstate binary path. \
         Relaunch Flowstate and run `flow mcp-setup` again, or invoke \
         `flowstate mcp-setup` from the app bundle."
        .to_string())
}

/// Merge or remove the flowstate MCP entry in every supported provider
/// global config file.
pub fn run_mcp_setup(info: &OrchestrationIpcInfo, options: McpSetupOptions) -> McpSetupReport {
    let session_id = TERMINAL_MCP_SESSION_ID;
    let mut targets = Vec::new();
    targets.push(setup_claude_json(info, session_id, options));
    targets.push(setup_codex_toml(info, session_id, options));
    targets.push(setup_copilot_json(info, session_id, options));
    targets.push(setup_opencode_json(info, session_id, options));
    targets.push(setup_cursor_json(info, session_id, options));
    McpSetupReport {
        base_url: info.base_url.clone(),
        executable: info.executable_path.clone(),
        session_id: session_id.to_string(),
        targets,
    }
}

fn setup_claude_json(
    info: &OrchestrationIpcInfo,
    session_id: &str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    let path = home_path(".claude.json");
    merge_json_mcp_servers(&path, info, session_id, "Claude Code", options)
}

fn setup_copilot_json(
    info: &OrchestrationIpcInfo,
    session_id: &str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    let path = home_path(".copilot/mcp-config.json");
    merge_json_mcp_servers_copilot(&path, info, session_id, options)
}

fn setup_opencode_json(
    info: &OrchestrationIpcInfo,
    session_id: &str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    let path = opencode_global_config_path();
    merge_opencode_mcp(&path, info, session_id, options)
}

fn setup_cursor_json(
    info: &OrchestrationIpcInfo,
    session_id: &str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    let path = home_path(".cursor/mcp.json");
    merge_json_mcp_servers(&path, info, session_id, "Cursor", options)
}

fn setup_codex_toml(
    info: &OrchestrationIpcInfo,
    session_id: &str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    let path = home_path(".codex/config.toml");
    let provider = "Codex";
    let parent = match path.parent() {
        Some(p) => p.to_path_buf(),
        None => {
            return target_failed(
                provider,
                path,
                "config path has no parent directory".to_string(),
            );
        }
    };
    if options.dry_run {
        return target_dry_run(provider, &path, options.remove);
    }
    if !options.remove && !parent.exists() {
        if let Err(e) = std::fs::create_dir_all(&parent) {
            return target_failed(provider, path, format!("create {}: {e}", parent.display()));
        }
    }
    let mut doc = match std::fs::read_to_string(&path) {
        Ok(text) => match text.parse::<toml::Table>() {
            Ok(table) => table,
            Err(e) => return target_failed(provider, path.clone(), format!("parse TOML: {e}")),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => toml::Table::new(),
        Err(e) => return target_failed(provider, path, format!("read: {e}")),
    };

    let key = RESERVED_FLOWSTATE_KEY;
    let mcp_servers = doc
        .entry("mcp_servers")
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    let Some(mcp_table) = mcp_servers.as_table_mut() else {
        return target_failed(
            provider,
            path,
            "`mcp_servers` is not a TOML table".to_string(),
        );
    };

    if options.remove {
        if mcp_table.remove(key).is_none() {
            return McpSetupTargetResult {
                provider,
                path,
                action: McpSetupAction::Unchanged,
            };
        }
        return write_toml_table(&path, &doc, provider, McpSetupAction::Removed);
    }

    let entry = codex_flowstate_table(info, session_id);
    let existed = mcp_table.contains_key(key);
    mcp_table.insert(key.to_string(), entry);
    write_toml_table(
        &path,
        &doc,
        provider,
        if existed {
            McpSetupAction::Updated
        } else {
            McpSetupAction::Written
        },
    )
}

fn codex_flowstate_table(info: &OrchestrationIpcInfo, session_id: &str) -> toml::Value {
    let exe = info.executable_path.to_string_lossy();
    let mut env = toml::Table::new();
    env.insert(
        "FLOWSTATE_SESSION_ID".to_string(),
        toml::Value::String(session_id.to_string()),
    );

    let mut table = toml::Table::new();
    table.insert("command".to_string(), toml::Value::String(exe.into_owned()));
    table.insert(
        "args".to_string(),
        toml::Value::Array(vec![toml::Value::String("mcp-server".to_string())]),
    );
    table.insert("enabled".to_string(), toml::Value::Boolean(true));
    table.insert("env".to_string(), toml::Value::Table(env));
    toml::Value::Table(table)
}

fn merge_json_mcp_servers(
    path: &Path,
    info: &OrchestrationIpcInfo,
    session_id: &str,
    provider: &'static str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    if options.dry_run {
        return target_dry_run(provider, path, options.remove);
    }
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return target_failed(provider, path.to_path_buf(), format!("create parent: {e}"));
        }
    }

    let mut root: Map<String, Value> = match read_json_root(path, provider) {
        Ok(root) => root,
        Err(result) => return result,
    };

    if options.remove {
        let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) else {
            return McpSetupTargetResult {
                provider,
                path: path.to_path_buf(),
                action: McpSetupAction::Unchanged,
            };
        };
        if servers.remove(RESERVED_FLOWSTATE_KEY).is_none() {
            return McpSetupTargetResult {
                provider,
                path: path.to_path_buf(),
                action: McpSetupAction::Unchanged,
            };
        }
        return write_json_map(path, &root, provider, McpSetupAction::Removed);
    }

    let entry = flowstate_mcp_proxy_entry(&info.executable_path, session_id);
    let entry_value = match serde_json::to_value(&entry) {
        Ok(v) => v,
        Err(e) => {
            return target_failed(
                provider,
                path.to_path_buf(),
                format!("serialize entry: {e}"),
            );
        }
    };
    let servers = root
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(servers_obj) = servers.as_object_mut() else {
        return target_failed(
            provider,
            path.to_path_buf(),
            "`mcpServers` is not a JSON object".to_string(),
        );
    };
    let existed = servers_obj.contains_key(RESERVED_FLOWSTATE_KEY);
    servers_obj.insert(RESERVED_FLOWSTATE_KEY.to_string(), entry_value);
    write_json_map(
        path,
        &root,
        provider,
        if existed {
            McpSetupAction::Updated
        } else {
            McpSetupAction::Written
        },
    )
}

fn merge_json_mcp_servers_copilot(
    path: &Path,
    info: &OrchestrationIpcInfo,
    session_id: &str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    const PROVIDER: &str = "GitHub Copilot CLI";
    if options.dry_run {
        return target_dry_run(PROVIDER, path, options.remove);
    }
    if options.remove {
        return merge_json_mcp_servers(path, info, session_id, PROVIDER, options);
    }

    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return target_failed(PROVIDER, path.to_path_buf(), format!("create parent: {e}"));
        }
    }

    let mut root: Map<String, Value> = match read_json_root(path, PROVIDER) {
        Ok(root) => root,
        Err(result) => return result,
    };

    let entry_value =
        match serde_json::to_value(flowstate_mcp_proxy_entry(&info.executable_path, session_id)) {
            Ok(v) => v,
            Err(e) => {
                return target_failed(
                    PROVIDER,
                    path.to_path_buf(),
                    format!("serialize entry: {e}"),
                );
            }
        };
    let mut entry = entry_value.as_object().cloned().unwrap_or_default();
    entry.insert("type".to_string(), Value::String("local".to_string()));
    entry.insert(
        "tools".to_string(),
        Value::Array(vec![Value::String("*".to_string())]),
    );
    entry.insert(
        "tools".to_string(),
        Value::Array(vec![Value::String("*".to_string())]),
    );

    let servers = root
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(servers_obj) = servers.as_object_mut() else {
        return target_failed(
            PROVIDER,
            path.to_path_buf(),
            "`mcpServers` is not a JSON object".to_string(),
        );
    };
    let existed = servers_obj.contains_key(RESERVED_FLOWSTATE_KEY);
    servers_obj.insert(RESERVED_FLOWSTATE_KEY.to_string(), Value::Object(entry));
    write_json_map(
        path,
        &root,
        PROVIDER,
        if existed {
            McpSetupAction::Updated
        } else {
            McpSetupAction::Written
        },
    )
}

fn read_json_root(
    path: &Path,
    provider: &'static str,
) -> Result<Map<String, Value>, McpSetupTargetResult> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| McpSetupTargetResult {
            provider,
            path: path.to_path_buf(),
            action: McpSetupAction::Failed(format!("parse JSON: {e}")),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(McpSetupTargetResult {
            provider,
            path: path.to_path_buf(),
            action: McpSetupAction::Failed(format!("read: {e}")),
        }),
    }
}

fn merge_opencode_mcp(
    path: &Path,
    info: &OrchestrationIpcInfo,
    session_id: &str,
    options: McpSetupOptions,
) -> McpSetupTargetResult {
    const PROVIDER: &str = "OpenCode";
    if options.dry_run {
        return target_dry_run(PROVIDER, path, options.remove);
    }
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return target_failed(PROVIDER, path.to_path_buf(), format!("create parent: {e}"));
        }
    }

    let mut root: Map<String, Value> = match read_json_root(path, PROVIDER) {
        Ok(root) => root,
        Err(result) => return result,
    };

    let mcp = root
        .entry("mcp")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(mcp_obj) = mcp.as_object_mut() else {
        return target_failed(
            PROVIDER,
            path.to_path_buf(),
            "`mcp` is not a JSON object".to_string(),
        );
    };

    if options.remove {
        if mcp_obj.remove(RESERVED_FLOWSTATE_KEY).is_none() {
            return McpSetupTargetResult {
                provider: PROVIDER,
                path: path.to_path_buf(),
                action: McpSetupAction::Unchanged,
            };
        }
        return write_json_map(path, &root, PROVIDER, McpSetupAction::Removed);
    }

    let exe = info.executable_path.to_string_lossy();
    let entry = serde_json::json!({
        "type": "local",
        "command": [
            exe.as_ref(),
            "mcp-server",
        ],
        "environment": {
            "FLOWSTATE_SESSION_ID": session_id,
        }
    });
    let existed = mcp_obj.contains_key(RESERVED_FLOWSTATE_KEY);
    mcp_obj.insert(RESERVED_FLOWSTATE_KEY.to_string(), entry);
    write_json_map(
        path,
        &root,
        PROVIDER,
        if existed {
            McpSetupAction::Updated
        } else {
            McpSetupAction::Written
        },
    )
}

fn write_json_map(
    path: &Path,
    root: &Map<String, Value>,
    provider: &'static str,
    action: McpSetupAction,
) -> McpSetupTargetResult {
    let body = match serde_json::to_string_pretty(root) {
        Ok(s) => s,
        Err(e) => return target_failed(provider, path.to_path_buf(), format!("serialize: {e}")),
    };
    if let Err(e) = write_atomic(path, body.as_bytes()) {
        return target_failed(provider, path.to_path_buf(), e);
    }
    McpSetupTargetResult {
        provider,
        path: path.to_path_buf(),
        action,
    }
}

fn write_toml_table(
    path: &Path,
    doc: &toml::Table,
    provider: &'static str,
    action: McpSetupAction,
) -> McpSetupTargetResult {
    let body = match toml::to_string_pretty(doc) {
        Ok(s) => s,
        Err(e) => return target_failed(provider, path.to_path_buf(), format!("serialize: {e}")),
    };
    if let Err(e) = write_atomic(path, body.as_bytes()) {
        return target_failed(provider, path.to_path_buf(), e);
    }
    McpSetupTargetResult {
        provider,
        path: path.to_path_buf(),
        action,
    }
}

fn write_atomic(path: &Path, body: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create dir: {e}"))?;
    }
    let tmp = path.with_extension("flowstate-setup.tmp");
    std::fs::write(&tmp, body).map_err(|e| format!("write tmp: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("rename: {e}"))?;
    Ok(())
}

fn target_dry_run(provider: &'static str, path: &Path, remove: bool) -> McpSetupTargetResult {
    McpSetupTargetResult {
        provider,
        path: path.to_path_buf(),
        action: McpSetupAction::Skipped(if remove {
            "dry-run (would remove flowstate entry)".to_string()
        } else {
            "dry-run (would write flowstate entry)".to_string()
        }),
    }
}

fn target_failed(provider: &'static str, path: PathBuf, message: String) -> McpSetupTargetResult {
    McpSetupTargetResult {
        provider,
        path,
        action: McpSetupAction::Failed(message),
    }
}

fn home_path(relative: &str) -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(relative)
}

fn opencode_global_config_path() -> PathBuf {
    if let Some(config) = dirs::config_dir() {
        return config.join("opencode").join("opencode.json");
    }
    home_path(".config/opencode/opencode.json")
}

/// CLI entry: `flow mcp-setup` or `flowstate mcp-setup [--dry-run] [--remove]`
pub fn run_from_argv() -> Result<McpSetupReport, String> {
    run_mcp_setup_cli(std::env::args().skip(2), "flowstate")
}

/// Same as [`run_from_argv`] but for the `flow` binary (`argv[1]` is
/// the subcommand).
pub fn run_from_flow_cli() -> Result<McpSetupReport, String> {
    run_mcp_setup_cli(std::env::args().skip(2), "flow")
}

fn run_mcp_setup_cli<I>(args: I, invoked_as: &str) -> Result<McpSetupReport, String>
where
    I: Iterator<Item = String>,
{
    let mut options = McpSetupOptions::default();
    for arg in args {
        match arg.as_str() {
            "--dry-run" => options.dry_run = true,
            "--remove" => options.remove = true,
            "--help" | "-h" => {
                print_help(invoked_as);
                std::process::exit(0);
            }
            other => return Err(format!("unknown flag: {other}")),
        }
    }
    let info = read_running_flowstate_ipc()?;
    let report = run_mcp_setup(&info, options);
    print_report(&report);
    if report
        .targets
        .iter()
        .any(|t| matches!(t.action, McpSetupAction::Failed(_)))
    {
        return Err("one or more provider configs failed — see messages above".to_string());
    }
    Ok(report)
}

fn print_help(invoked_as: &str) {
    eprintln!(
        "{invoked_as} mcp-setup — register Flowstate MCP in agent CLI configs\n\
         \n\
         Writes a `flowstate` MCP server entry into the global config each\n\
         CLI/editor reads on startup, so `claude`, `codex`, `copilot`,\n\
         `opencode`, and Cursor can call Flowstate orchestration tools.\n\
         \n\
         Requires Flowstate to be running on first setup (verifies the app).\n\
         The port is read from daemon.handshake each time an agent starts MCP.\n\
         \n\
         Usage:\n\
           {invoked_as} mcp-setup [--dry-run] [--remove]\n\
         \n\
         Options:\n\
           --dry-run   Show what would change without writing files\n\
           --remove    Remove the flowstate entry from provider configs\n\
         \n\
         Config files touched:\n\
           ~/.claude.json\n\
           ~/.codex/config.toml\n\
           ~/.copilot/mcp-config.json\n\
           ~/.config/opencode/opencode.json\n\
           ~/.cursor/mcp.json\n\
         \n\
         Restart terminal CLIs after setup. Re-run only if you move/reinstall\n\
         the `flow` binary path (Settings → Install CLI)."
    );
}

fn print_report(report: &McpSetupReport) {
    eprintln!("flowstate mcp-setup");
    eprintln!("  http:      {}", report.base_url);
    eprintln!("  binary:    {}", report.executable.display());
    eprintln!("  session:   {}", report.session_id);
    eprintln!();
    for t in &report.targets {
        let action = match &t.action {
            McpSetupAction::Written => "wrote",
            McpSetupAction::Updated => "updated",
            McpSetupAction::Removed => "removed",
            McpSetupAction::Unchanged => "unchanged",
            McpSetupAction::Skipped(msg) => {
                eprintln!(
                    "  {:<16} {} — skipped ({msg})",
                    t.provider,
                    t.path.display()
                );
                continue;
            }
            McpSetupAction::Failed(msg) => {
                eprintln!("  {:<16} {} — FAILED ({msg})", t.provider, t.path.display());
                continue;
            }
        };
        eprintln!("  {:<16} {} — {action}", t.provider, t.path.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn sample_info() -> OrchestrationIpcInfo {
        OrchestrationIpcInfo {
            base_url: "http://127.0.0.1:54321".to_string(),
            executable_path: PathBuf::from("/Applications/Flowstate.app/Contents/MacOS/flowstate"),
        }
    }

    #[test]
    fn codex_table_has_command_and_env() {
        let table = codex_flowstate_table(&sample_info(), TERMINAL_MCP_SESSION_ID);
        let t = table.as_table().unwrap();
        assert_eq!(
            t.get("command").and_then(|v| v.as_str()),
            Some("/Applications/Flowstate.app/Contents/MacOS/flowstate")
        );
        let env = t.get("env").unwrap().as_table().unwrap();
        assert_eq!(
            env.get("FLOWSTATE_SESSION_ID").and_then(|v| v.as_str()),
            Some(TERMINAL_MCP_SESSION_ID)
        );
        assert!(env.get("FLOWSTATE_HTTP_BASE").is_none());
        let args = t.get("args").unwrap().as_array().unwrap();
        assert_eq!(args.len(), 1);
        assert_eq!(args[0].as_str(), Some("mcp-server"));
    }

    #[test]
    fn merge_claude_json_creates_mcp_servers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude.json");
        let result = merge_json_mcp_servers(
            &path,
            &sample_info(),
            TERMINAL_MCP_SESSION_ID,
            "Claude",
            McpSetupOptions::default(),
        );
        assert_eq!(result.action, McpSetupAction::Written);
        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let flowstate = parsed["mcpServers"]["flowstate"].as_object().unwrap();
        assert_eq!(
            flowstate["command"],
            "/Applications/Flowstate.app/Contents/MacOS/flowstate"
        );
    }

    #[test]
    fn merge_cursor_json_uses_global_mcp_servers_shape() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".cursor").join("mcp.json");
        let result = merge_json_mcp_servers(
            &path,
            &sample_info(),
            TERMINAL_MCP_SESSION_ID,
            "Cursor",
            McpSetupOptions::default(),
        );
        assert_eq!(result.action, McpSetupAction::Written);
        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let flowstate = parsed["mcpServers"]["flowstate"].as_object().unwrap();
        assert_eq!(
            flowstate["command"],
            "/Applications/Flowstate.app/Contents/MacOS/flowstate"
        );
        assert_eq!(flowstate["args"], serde_json::json!(["mcp-server"]));
    }

    #[test]
    fn remove_clears_flowstate_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("copilot.json");
        merge_json_mcp_servers_copilot(
            &path,
            &sample_info(),
            TERMINAL_MCP_SESSION_ID,
            McpSetupOptions::default(),
        );
        let result = merge_json_mcp_servers_copilot(
            &path,
            &sample_info(),
            TERMINAL_MCP_SESSION_ID,
            McpSetupOptions {
                remove: true,
                ..Default::default()
            },
        );
        assert_eq!(result.action, McpSetupAction::Removed);
        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(parsed["mcpServers"].get("flowstate").is_none());
    }
}
