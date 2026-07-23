//! Flowstate app-layer crate.
//!
//! Owns all state the flowstate *app* cares about that neither the
//! runtime SDK nor the provider adapters should know about:
//!
//! - **`user_config`** — key/value tunables, session/project display
//!   rows, project-worktree links. SQLite-backed. Read/written by
//!   Tauri commands today; Phase 6 moves ownership into the daemon.
//! - **`git_worktree`** — pure `std::process::Command` shells for
//!   `git worktree list` / `git worktree add`, shared with the
//!   Tauri command wrappers.
pub mod git_worktree;
pub mod http;
pub mod user_config;
