//! Settings UI entry for `flow mcp-setup` — registers Flowstate MCP in
//! global agent CLI configs while the app is running.

use serde::Serialize;
use zenui_provider_api::mcp_setup::{
    read_running_flowstate_ipc, run_mcp_setup as apply_mcp_setup, McpSetupAction, McpSetupOptions,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSetupUiTarget {
    pub provider: String,
    pub path: String,
    pub action: String,
    pub detail: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSetupUiReport {
    pub base_url: String,
    pub executable: String,
    pub session_id: String,
    pub targets: Vec<McpSetupUiTarget>,
}

fn action_wire(action: &McpSetupAction) -> (String, Option<String>) {
    match action {
        McpSetupAction::Written => ("written".into(), None),
        McpSetupAction::Updated => ("updated".into(), None),
        McpSetupAction::Removed => ("removed".into(), None),
        McpSetupAction::Unchanged => ("unchanged".into(), None),
        McpSetupAction::Skipped(msg) => ("skipped".into(), Some(msg.clone())),
        McpSetupAction::Failed(msg) => ("failed".into(), Some(msg.clone())),
    }
}

/// Same work as `flow mcp-setup` / `flowstate mcp-setup` from Settings.
#[tauri::command]
pub async fn install_mcp() -> Result<McpSetupUiReport, String> {
    let info = read_running_flowstate_ipc()?;
    let remove_report = apply_mcp_setup(
        &info,
        McpSetupOptions {
            remove: true,
            ..McpSetupOptions::default()
        },
    );
    let report = apply_mcp_setup(&info, McpSetupOptions::default());

    let targets: Vec<McpSetupUiTarget> = report
        .targets
        .iter()
        .map(|t| {
            let (action, detail) = action_wire(&t.action);
            McpSetupUiTarget {
                provider: t.provider.to_string(),
                path: t.path.display().to_string(),
                action,
                detail,
            }
        })
        .collect();

    let failures: Vec<String> = remove_report
        .targets
        .iter()
        .chain(report.targets.iter())
        .filter_map(|t| {
            if let McpSetupAction::Failed(msg) = &t.action {
                Some(format!("{} ({}): {msg}", t.provider, t.path.display()))
            } else {
                None
            }
        })
        .collect();

    if !failures.is_empty() {
        return Err(format!(
            "MCP setup failed for {} provider(s):\n{}",
            failures.len(),
            failures.join("\n")
        ));
    }

    Ok(McpSetupUiReport {
        base_url: report.base_url,
        executable: report.executable.display().to_string(),
        session_id: report.session_id,
        targets,
    })
}
