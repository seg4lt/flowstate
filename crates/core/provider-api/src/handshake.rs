//! Read `daemon.handshake` written by the running Flowstate app.
//!
//! Used by the `flow` CLI, `mcp-setup`, and `flowstate mcp-server` so
//! terminal MCP configs do not bake in an ephemeral loopback port.

use std::path::{Path, PathBuf};

use serde::Deserialize;

const BUNDLE_ID: &str = "com.seg4lt.flowstate";

/// Contents of `<app_data>/com.seg4lt.flowstate/daemon.handshake`.
#[derive(Debug, Clone, Deserialize)]
pub struct DaemonHandshake {
    pub base_url: String,
    pub pid: u32,
    #[serde(default)]
    pub executable_path: Option<String>,
}

/// Path to `daemon.handshake` (file may be missing when the app is down).
pub fn handshake_file_path() -> Result<PathBuf, String> {
    let data = dirs::data_dir().ok_or_else(|| {
        "could not resolve OS data directory (is $HOME / %APPDATA% set?)".to_string()
    })?;
    Ok(data.join(BUNDLE_ID).join("daemon.handshake"))
}

/// Load handshake JSON. Errors if the file is missing or invalid.
pub fn read_daemon_handshake(path: &Path) -> Result<DaemonHandshake, String> {
    if !path.exists() {
        return Err(format!(
            "Flowstate is not running (no handshake at {}). Launch the app and try again.",
            path.display()
        ));
    }
    let body = std::fs::read_to_string(path)
        .map_err(|e| format!("read {}: {e}", path.display()))?;
    serde_json::from_str(&body).map_err(|e| format!("parse handshake JSON: {e}"))
}

/// Load handshake and verify `pid` is still alive.
pub fn discover_running_daemon() -> Result<DaemonHandshake, String> {
    let path = handshake_file_path()?;
    let hs = read_daemon_handshake(&path)?;
    if !pid_alive(hs.pid) {
        return Err(format!(
            "Flowstate is not running (stale pid {} in {}). Launch the app and try again.",
            hs.pid,
            path.display()
        ));
    }
    Ok(hs)
}

#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    matches!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::EPERM)
    )
}

#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        CloseHandle(h);
        true
    }
}
