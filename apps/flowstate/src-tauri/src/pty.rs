use serde::Serialize;

/// Events streamed from a backend-owned terminal session to the frontend over
/// a single per-session `Channel<PtyEvent>`. Multiplexing data and lifecycle
/// on the same channel preserves ordering: a final burst of output followed by
/// EOF arrives in source order.
#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PtyEvent {
    /// Raw bytes from the terminal.
    Data { bytes: Vec<u8> },
    /// The terminal process exited. `code` is best-effort; some PTY backends
    /// do not expose it from the reader path.
    Exit { code: Option<i32> },
}
