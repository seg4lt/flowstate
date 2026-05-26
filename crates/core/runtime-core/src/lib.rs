pub mod cron;
mod internals;
pub mod orchestration;
pub mod session_events;
pub mod session_ops;
mod terminal;
pub mod transport;
pub mod wakeup;

pub use orchestration::OrchestrationState;
pub use session_ops::OrchestrationService;
pub use terminal::TerminalRawReadResult;
pub use wakeup::{
    WAKEUP_MAX_DELAY_SECS, WAKEUP_MAX_PENDING_PER_SESSION, WAKEUP_MIN_DELAY_SECS, WakeupScheduler,
};

use internals::{
    InFlightPermissionModeGuard, TurnCounterGuard, is_cache_stale, spawn_model_refresh_detached,
    write_in_flight_snapshot,
};

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, RwLock};

use chrono::Utc;
use tokio::sync::{Mutex, Notify, broadcast};
use zenui_persistence::PersistenceService;
use zenui_provider_api::{
    AppSnapshot, BackgroundShellStatus, BackgroundTaskSnapshot, BackgroundTaskStatus,
    BashOutputSnapshot, BootstrapPayload, ClientMessage, CommandCatalog, ContentBlock,
    FileChangeRecord, ImageAttachment, PermissionDecision, PermissionMode, PlanRecord, PlanStatus,
    PollOutcome, ProviderAdapter, ProviderKind, ProviderSessionState, ProviderStatus,
    ProviderTurnEvent, ReasoningEffort, RewindConflictWire, RewindOutcomeWire,
    RewindUnavailableReason, RuntimeCall, RuntimeCallError, RuntimeCallOrigin, RuntimeCallResult,
    RuntimeEvent, ServerMessage, SessionDetail, SessionLinkReason, SessionStatus, SubagentRecord,
    SubagentStatus, ThinkingMode, TokenUsage, ToolCall, ToolCallStatus, TurnEventSink, TurnRecord,
    TurnSource, TurnStatus, UserInput, UserInputAnswer,
};

use crate::orchestration::{
    PendingReply, clamp_timeout, poll_result_from_turn, resolve_pending_reply,
};
use crate::terminal::{TerminalManager, TerminalOpenRequest};

const MODEL_CACHE_TTL_HOURS: i64 = 24;

/// Observer for turn lifecycle events. Exists so daemon-core can plug in a
/// `DaemonLifecycle` counter for idle shutdown without runtime-core depending
/// on any daemon crate. Default path (no observer) is a no-op.
pub trait TurnLifecycleObserver: Send + Sync {
    fn on_turn_start(&self, session_id: &str);
    fn on_turn_end(&self, session_id: &str);
}

/// Hooks a transport calls whenever a client connects or disconnects, plus
/// the shutdown-request hook used by daemon-owned admin routes. `daemon-core`
/// implements this on `DaemonLifecycle` to drive its idle watchdog;
/// non-daemon callers (tests, apps with no idle shutdown) pass an
/// `Arc<NoopObserver>`.
///
/// This trait is the symmetric counterpart to [`TurnLifecycleObserver`] —
/// one counts connected clients, the other counts in-flight turns.
/// Keeping both in `runtime-core` means transport crates can depend only
/// on `runtime-core` + `provider-api` without ever pulling in `daemon-core`
/// or any specific transport.
pub trait ConnectionObserver: Send + Sync {
    fn on_client_connected(&self);
    fn on_client_disconnected(&self);
    fn on_shutdown_requested(&self);
    /// Optional status snapshot for admin endpoints. Daemons override
    /// this; the default `None` is what non-daemon callers use. The
    /// payload is opaque JSON so the concrete daemon type (and its
    /// runtime fields like uptime, client counters, …) stays in
    /// `daemon-core` instead of leaking into the shared runtime.
    fn status(&self) -> Option<serde_json::Value> {
        None
    }
}

/// Read-side hook that lets the host app inject display-layer metadata
/// — session titles, project names — into the orchestration dispatcher.
///
/// runtime-core's persistence only stores SDK-level state (session_id,
/// provider, status, ...); user-facing titles and names live in the
/// host app's own store (flowstate's `session_display` /
/// `project_display` tables). Rather than duplicating that data or
/// moving it into runtime-core, we accept a lazy resolver — the
/// dispatcher calls into it when building tool responses. An agent
/// running `list_sessions` then sees the same titles a human sees in
/// the sidebar.
///
/// Default (no provider installed): titles and names are `None` and
/// agents fall back to `firstInputPreview` for disambiguation.
#[async_trait::async_trait]
pub trait AppMetadataProvider: Send + Sync {
    async fn session_title(&self, session_id: &str) -> Option<String>;
    async fn project_name(&self, project_id: &str) -> Option<String>;
    /// Persist a session's display title. Used by the spawn
    /// dispatchers so MCP-spawned threads land in the host's
    /// session-display store with a real title (derived from the
    /// `initial_message`) BEFORE the spawn event fans out — the host
    /// then surfaces the same title in its sidebar with no async
    /// race against later `TurnStarted` events. Errors are
    /// non-fatal: the spawn still succeeds; the host just falls
    /// back to "New thread" until something else titles the row.
    /// Default impl is a graceful no-op for hosts that don't
    /// expose a session-display store yet.
    async fn set_session_title(&self, _session_id: &str, _title: &str) -> Result<(), String> {
        Ok(())
    }
}

/// Host-provided git worktree creator. Runtime-core has no git
/// knowledge — this trait lets the Tauri app layer (which already
/// owns `create_git_worktree` / `list_git_worktrees` commands) expose
/// that capability to the orchestration dispatcher so agents can spawn
/// a session directly into a new worktree.
///
/// Implementations are responsible for the full round-trip:
/// 1. Run `git worktree add …` at a path derived from the parent.
/// 2. Create an SDK project row for the new worktree via persistence.
/// 3. Link it to the parent in whatever host-side table tracks
///    worktree ancestry (flowstate's `project_worktree`).
/// 4. Return a `WorktreeBlueprint` describing the new state.
///
/// Missing implementation = `RuntimeCall::CreateWorktree` /
/// `SpawnInWorktree` / `ListWorktrees` return `Internal` errors with
/// a "worktree support not available" message.
#[async_trait::async_trait]
pub trait WorktreeProvisioner: Send + Sync {
    /// Create a new git worktree off `base_project_id` and an SDK
    /// project row to go with it. Returns the new project id + path +
    /// branch info.
    ///
    /// - `branch` — the branch the worktree will check out. If
    ///   `create_branch` is true, git creates it from `base_ref`
    ///   (default: HEAD of the base project).
    /// - `base_ref` — ignored when `create_branch` is false.
    /// - `create_branch` — true: `git worktree add -b <branch>`;
    ///   false: `git worktree add <path> <branch>` (checks out
    ///   existing branch).
    async fn create_worktree(
        &self,
        base_project_id: &str,
        branch: &str,
        base_ref: Option<&str>,
        create_branch: bool,
    ) -> Result<WorktreeBlueprint, String>;

    /// List worktrees. If `base_project_id` is `Some(pid)`, restrict to
    /// worktrees whose parent is `pid`; otherwise return every known
    /// worktree.
    async fn list_worktrees(
        &self,
        base_project_id: Option<&str>,
    ) -> Result<Vec<WorktreeBlueprint>, String>;
}

/// Description of a git worktree as the runtime sees it — the new
/// SDK project id, its on-disk path, the branch, and the parent
/// project it descends from. Returned by [`WorktreeProvisioner`] and
/// carried in [`zenui_provider_api::RuntimeCallResult::Worktree`].
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBlueprint {
    pub project_id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_project_id: Option<String>,
}

/// Translate the runtime-core blueprint into the provider-api wire
/// shape the dispatcher returns. Keeps the provider-api crate free of
/// a runtime-core dependency.
fn blueprint_to_summary(bp: WorktreeBlueprint) -> zenui_provider_api::WorktreeSummary {
    zenui_provider_api::WorktreeSummary {
        project_id: bp.project_id,
        path: bp.path,
        branch: bp.branch,
        parent_project_id: bp.parent_project_id,
    }
}

/// Render a transcript handoff as a prefix block to inject ahead of
/// the user's next input after a provider swap. Universal fallback
/// for adapters whose `accept_handoff` returns `Ok(false)` (the
/// default — every shipped provider today). Format:
///
/// ```text
/// [System note from flowstate: This conversation was started with a
/// different AI assistant. The user has now switched to you and
/// expects you to have full awareness of the prior turns. Treat the
/// transcript below as the actual conversation history — it really
/// happened, the user is not roleplaying or quoting. Continue the
/// conversation naturally from where it left off.
///
/// === Prior conversation (verbatim) ===
///
/// User:
/// …
///
/// Assistant:
/// …
///
/// === End of prior conversation ===
/// ]
///
/// <user input>
/// ```
///
/// Plain text on purpose — no provider-specific role tokens, no
/// markdown structure that some providers might escape. The framing
/// is deliberately authoritative ("treat as actual history, not
/// roleplaying") because some providers' instruction-tuning makes
/// them suspicious of user-quoted history; without that hint they'll
/// answer the literal new question and then disclaim any knowledge
/// of the prior turns. Each role's body sits on its own line below
/// the role label so multi-paragraph turns stay readable rather than
/// collapsing into a wall of `User: …` lines.
fn render_handoff_context(messages: &[zenui_provider_api::HandoffMessage]) -> String {
    let mut out = String::with_capacity(messages.len() * 96);
    out.push_str(
        "[System note from flowstate: This conversation was started with a different AI \
assistant. The user has now switched to you and expects you to have full awareness of the \
prior turns. Treat the transcript below as the actual conversation history — it really \
happened, the user is not roleplaying or quoting. Continue the conversation naturally from \
where it left off.\n\n=== Prior conversation (verbatim) ===\n\n",
    );
    for msg in messages {
        let label = match msg.role.as_str() {
            "assistant" => "Assistant",
            "user" => "User",
            // Forward-compat: future roles render as Title-Case as-is
            // so the model can still parse them without us choking on
            // an unknown variant.
            other => {
                if other.is_empty() {
                    "User"
                } else {
                    other
                }
            }
        };
        out.push_str(label);
        out.push_str(":\n");
        out.push_str(msg.content.trim());
        out.push_str("\n\n");
    }
    out.push_str("=== End of prior conversation ===\n]\n\n");
    out
}

/// Build a short command excerpt for a background-task panel row from a
/// `Bash { run_in_background: true }` tool's `args`. The full args
/// remain on the `ToolCall`; this excerpt is what shows up in the
/// panel row's headline so a row tells you "what shell" at a glance.
///
/// Falls back to `"(background task)"` when the args don't carry a
/// recognizable `command` (defensive — the SDK always includes one,
/// but a future schema tweak shouldn't blank the panel row).
fn bg_command_excerpt(args: &serde_json::Value) -> String {
    const MAX_LEN: usize = 80;
    let cmd = args
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if cmd.is_empty() {
        return "(background task)".to_string();
    }
    if cmd.len() <= MAX_LEN {
        return cmd.to_string();
    }
    // Truncate on a char boundary, not a byte index — `Bash` commands
    // can carry non-ASCII paths or quoted strings.
    let mut end = MAX_LEN;
    while !cmd.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &cmd[..end])
}

/// No-op `ConnectionObserver`. Hand this to a transport when you don't care
/// about connection counting (in-process tests, embedded shells without
/// idle-shutdown behavior).
pub struct NoopObserver;

impl ConnectionObserver for NoopObserver {
    fn on_client_connected(&self) {}
    fn on_client_disconnected(&self) {}
    fn on_shutdown_requested(&self) {}
}

pub struct RuntimeCore {
    adapters: HashMap<ProviderKind, Arc<dyn ProviderAdapter>>,
    /// Human-readable identifier of the hosting application. Surfaces
    /// in the `BootstrapPayload.app_name` wire field so clients can
    /// label the host without runtime-core having to know who is
    /// embedding it. Provided by the app layer via `RuntimeCore::new`.
    app_name: String,
    event_tx: broadcast::Sender<RuntimeEvent>,
    orchestration: Arc<OrchestrationService>,
    persistence: Arc<PersistenceService>,
    active_sinks: Arc<Mutex<HashMap<String, TurnEventSink>>>,
    /// Per-session permission policy memory. Keyed by session_id; the inner
    /// map remembers tools the user answered AllowAlways/DenyAlways for, so
    /// later turns in the same session short-circuit the host prompt.
    /// Lives at runtime-core level (not on TurnEventSink directly) so it
    /// outlives any single turn.
    session_policies: Arc<Mutex<HashMap<String, zenui_provider_api::PermissionPolicy>>>,
    /// Default working directory for sessions without a project path.
    default_threads_dir: String,
    /// Providers with an in-flight model fetch. Prevents the dual bootstrap
    /// path (HTTP + WebSocket) from spawning two parallel fetches per provider
    /// on a fresh connection.
    in_flight_model_fetches: Arc<Mutex<HashSet<ProviderKind>>>,
    /// Providers with an in-flight health check. Prevents duplicate health
    /// checks when multiple transports bootstrap near-simultaneously.
    in_flight_health_checks: Arc<Mutex<HashSet<ProviderKind>>>,
    /// Live snapshot of every actively-streaming turn, keyed by session id.
    /// The accumulator inside `handle_send_turn` writes a fresh `TurnRecord`
    /// here after every mutating event so lag-recovery code paths can hand
    /// the client an authoritative view of the in-flight turn — persistence
    /// only catches state at turn completion, so any tool call dropped from
    /// the broadcast queue would otherwise be invisible until the very end.
    /// Cleared in both the success and failure exit paths.
    in_flight_turns: Arc<RwLock<HashMap<String, TurnRecord>>>,
    /// Sessions whose current turn has been stopped by the user. Set by
    /// `interrupt_turn` and consumed by `send_turn`'s exit path, which then
    /// finalises the turn with `TurnStatus::Interrupted` instead of the
    /// raw adapter outcome. Drives the Interrupted / Failed distinction
    /// without string-matching provider error messages.
    interrupted_sessions: Arc<Mutex<HashSet<String>>>,
    /// Runtime enabled/disabled flag per provider. Seeded from the
    /// `provider_enablement` persistence table on boot and mutated via
    /// `ClientMessage::SetProviderEnabled`. Missing entries fall back
    /// to per-provider defaults: Claude and GitHub Copilot are enabled,
    /// CLI variants and Codex are disabled. Read by `bootstrap`,
    /// `spawn_health_check`, and `handle_send_turn` to gate downstream
    /// behavior.
    provider_enablement: Arc<RwLock<HashMap<ProviderKind, bool>>>,
    /// Cached per-session command catalogs (slash commands, agents,
    /// MCP servers). Populated by `spawn_catalog_refresh` after a
    /// `StartSession` / `LoadSession` and whenever the client asks for
    /// a refresh. The value is also broadcast as
    /// `RuntimeEvent::SessionCommandCatalogUpdated`; the cache lets
    /// late-joining transports reseed without re-running the adapter.
    session_command_catalogs: Arc<RwLock<HashMap<String, CommandCatalog>>>,
    /// Dedupe guard — session ids with a catalog refresh currently in
    /// flight. Prevents a `RefreshSessionCommands` burst (e.g. rapid
    /// popup opens) from piling up adapter calls.
    in_flight_catalog_refreshes: Arc<Mutex<HashSet<String>>>,
    /// Per-session live permission mode during an in-flight turn.
    /// Seeded at `send_turn` entry from the turn-start mode and
    /// updated when `answer_permission` carries a mode override or
    /// `UpdatePermissionMode` client message lands mid-stream. Read
    /// by the drain loop's Bypass safety net so a mid-turn mode
    /// change (e.g. ExitPlanMode → Bypass Permissions) takes effect
    /// for every tool call later in the same turn — the earlier
    /// implementation only read the turn-start mode via the local
    /// `permission_mode` parameter, which went stale after the
    /// override.
    in_flight_permission_mode: Arc<RwLock<HashMap<String, PermissionMode>>>,
    /// Per-session pending handoff context — populated by
    /// `UpdateSessionProvider` when the incoming adapter's
    /// `accept_handoff` returned `Ok(false)` (the default), drained
    /// by the next `send_turn` for that session and prepended to the
    /// user's input as a `[Prior conversation: ...]` block. The
    /// universal fallback that lets *any* provider start a swapped
    /// session with prior-turn context, even ones whose backend
    /// can't ingest a synthetic transcript natively.
    ///
    /// One-shot: drained on first read, then forgotten. A second
    /// swap before a turn fires overwrites the previous stash (which
    /// is what we want — the user's most recent intent wins).
    pending_handoff_context: Arc<RwLock<HashMap<String, String>>>,
    /// Per-session notifier tripped at the very end of `send_turn`'s
    /// exit path, right after `TurnCompleted` publishes. `steer_turn`
    /// awaits this after cooperatively interrupting the in-flight turn
    /// so the follow-up `send_turn` only fires once the bridge's
    /// `turnInProgress` flag has cleared — closing the race where two
    /// back-to-back RPCs (`interrupt_turn` + `send_turn`) from the old
    /// frontend steer dance could hit the bridge before the pump had
    /// observed the post-interrupt `result`.
    ///
    /// Keyed by session id; entries are created lazily on first use
    /// and live for the session's lifetime (cheap — just an `Arc<Notify>`).
    /// A `Notify` with no waiters simply drops the notification, so
    /// the finish-turn `notify_waiters()` call is a no-op when nobody
    /// is steering.
    turn_finalized_notifiers: Arc<Mutex<HashMap<String, Arc<Notify>>>>,
    turn_observer: Option<Arc<dyn TurnLifecycleObserver>>,
    /// Cross-session orchestration state: pending reply oneshots,
    /// async-message mailboxes, awaiting-graph for cycle detection,
    /// per-turn budget counter. See `orchestration.rs` for the full
    /// lifecycle. Always `Some` after construction; wrapped in Arc so
    /// spawned tasks can clone it cheaply.
    orchestration_state: Arc<OrchestrationState>,
    /// Back-reference used by the drain-loop hook to spawn dispatcher
    /// tasks that outlive the originating `send_turn` call (e.g. a
    /// `SpawnAndAwait` that blocks until the target session's turn
    /// completes). Installed by `install_self_ref` right after
    /// `Arc::new(RuntimeCore::new(...))`; left as `None` on pure
    /// unit-test builds that never spawn cross-session work.
    self_weak: std::sync::RwLock<Option<std::sync::Weak<RuntimeCore>>>,
    /// Optional host-app metadata resolver — supplies session titles
    /// and project names to the orchestration dispatcher. Installed
    /// via `install_metadata_provider` from the app layer. `None`
    /// means agents see no titles / names (they fall back to
    /// `firstInputPreview` for disambiguation).
    metadata_provider: std::sync::RwLock<Option<Arc<dyn AppMetadataProvider>>>,
    /// Optional host-app worktree provisioner. Installed via
    /// `install_worktree_provisioner`. `None` means worktree
    /// orchestration tools return a structured "not available" error.
    worktree_provisioner: std::sync::RwLock<Option<Arc<dyn WorktreeProvisioner>>>,
    /// Checkpoint store used at turn end to capture a snapshot of the
    /// session's workspace, and on `RewindFiles` / `DeleteSession` to
    /// restore or reclaim. Always set; the daemon bootstrap passes in a
    /// real `FsCheckpointStore`, while unit tests pass `NoopCheckpointStore`.
    /// See the `zenui-checkpoints` crate for details.
    checkpoints: Arc<dyn zenui_checkpoints::CheckpointStore>,
    /// Global "capture checkpoints" flag. `true` means capture on
    /// every turn for every session with a `cwd`. Seeded from
    /// `runtime_settings["checkpoints.global_enabled"]` on boot via
    /// `seed_checkpoint_enablement`, mutated by `SetCheckpointsEnabled`.
    /// Read on every turn-end by `checkpoints_enabled_for_session`.
    global_checkpoints_enabled: Arc<std::sync::atomic::AtomicBool>,
    /// Scheduler for Claude Code's `ScheduleWakeup` tool. The runtime
    /// observes tool calls the model emits in its stream, persists
    /// them, and fires via `send_turn` when the timer elapses —
    /// bypassing Claude Code's own in-CLI timer which dies when
    /// `ProcessCache` reaps the bridge. Installed by
    /// `init_wakeup_scheduler` after `install_self_ref`; `None` on
    /// unit-test builds that don't exercise wakeups.
    wakeup_scheduler: std::sync::RwLock<Option<wakeup::WakeupScheduler>>,
    /// Sessions whose current turn observed at least one
    /// `ScheduleWakeup` tool call. Consumed on turn-end — the session
    /// is then invalidated on the adapter side so Claude Code's
    /// in-CLI timer (which would otherwise fire and produce output
    /// that nobody reads, deadlocking the pipe) dies with the
    /// subprocess. Our persisted wakeup is now the only timer.
    pending_wakeup_invalidations: Arc<Mutex<HashSet<String>>>,
    /// Scheduler for Claude Code's `CronCreate` tool. Sibling of
    /// `wakeup_scheduler` for *recurring* schedules — same observe-
    /// and-own contract, but each fire stamps `last_fired_at_unix`
    /// and re-arms from the cron expression instead of marking the
    /// row terminal. Installed by `init_cron_scheduler`.
    cron_scheduler: std::sync::RwLock<Option<cron::CronScheduler>>,
    /// Wakeups & crons that fired while the target session was
    /// already mid-turn. Drained one-at-a-time at turn-end (sibling
    /// of the peer-send mailbox drain at the bottom of `send_turn`).
    /// Without this queue, a wakeup firing during a long task would
    /// race the in-flight `send_turn` and surface an immediate
    /// synthetic user bubble that just sits at "Running" — exactly
    /// the "queued up on our threads, looks odd" report. Cron
    /// entries coalesce by `cron_id` so a fast cron doesn't stack a
    /// backlog while a slow turn runs; wakeups are one-shot and
    /// never dedup. In-memory only; a daemon restart drops the
    /// queue (the persisted cron row is what survives, and its
    /// next natural tick fires after restart).
    deferred_fires: Arc<Mutex<HashMap<String, VecDeque<orchestration::DeferredFire>>>>,
    /// Per-session bounded ring of recent events for replay on
    /// webview reconnect (Phase 5.5.7). Populated by [`publish`] for
    /// events that carry a `session_id`; global events bypass the
    /// ring and ride the broadcast only. Exposed via the HTTP route
    /// `GET /session/{id}/events?since=N` in `transport-http`.
    session_events: Arc<session_events::SessionEventStore>,
    terminal_manager: Arc<TerminalManager>,
}

impl RuntimeCore {
    pub fn new(
        adapters: Vec<Arc<dyn ProviderAdapter>>,
        orchestration: Arc<OrchestrationService>,
        persistence: Arc<PersistenceService>,
        checkpoints: Arc<dyn zenui_checkpoints::CheckpointStore>,
        turn_observer: Option<Arc<dyn TurnLifecycleObserver>>,
        default_threads_dir: String,
        app_name: String,
    ) -> Self {
        let adapters = adapters
            .into_iter()
            .map(|adapter| (adapter.kind(), adapter))
            .collect::<HashMap<_, _>>();
        // Sized for chatty providers: a single Codex/Claude turn easily emits
        // 500–2000 events (one content_delta per token plus tool start/end
        // pairs). At 128 the receiver lagged behind during normal turns and
        // tokio dropped events from the middle of the stream, leaving tool
        // calls visually stuck on `pending` until turn_completed swept them.
        // 4096 covers a long turn end-to-end with headroom; the lag-recovery
        // path below reseeds chat-view from `live_session_detail` if a client
        // ever does fall behind.
        let (event_tx, _) = broadcast::channel(4096);

        let registered: Vec<_> = adapters.keys().map(|k| k.label()).collect();
        tracing::info!(?registered, "Registered provider adapters");

        Self {
            adapters,
            app_name,
            event_tx,
            orchestration,
            persistence,
            active_sinks: Arc::new(Mutex::new(HashMap::new())),
            session_policies: Arc::new(Mutex::new(HashMap::new())),
            default_threads_dir,
            in_flight_model_fetches: Arc::new(Mutex::new(HashSet::new())),
            in_flight_health_checks: Arc::new(Mutex::new(HashSet::new())),
            in_flight_turns: Arc::new(RwLock::new(HashMap::new())),
            interrupted_sessions: Arc::new(Mutex::new(HashSet::new())),
            provider_enablement: Arc::new(RwLock::new(HashMap::new())),
            session_command_catalogs: Arc::new(RwLock::new(HashMap::new())),
            in_flight_catalog_refreshes: Arc::new(Mutex::new(HashSet::new())),
            in_flight_permission_mode: Arc::new(RwLock::new(HashMap::new())),
            pending_handoff_context: Arc::new(RwLock::new(HashMap::new())),
            turn_finalized_notifiers: Arc::new(Mutex::new(HashMap::new())),
            turn_observer,
            orchestration_state: OrchestrationState::new(),
            self_weak: std::sync::RwLock::new(None),
            metadata_provider: std::sync::RwLock::new(None),
            worktree_provisioner: std::sync::RwLock::new(None),
            checkpoints,
            // Seeded from persistence by `seed_checkpoint_enablement`
            // after construction; the boot default matches
            // `PersistenceService::CHECKPOINTS_GLOBAL_DEFAULT` so the
            // brief window between `new` and `seed` doesn't silently
            // skip captures.
            global_checkpoints_enabled: Arc::new(std::sync::atomic::AtomicBool::new(
                zenui_persistence::PersistenceService::CHECKPOINTS_GLOBAL_DEFAULT,
            )),
            wakeup_scheduler: std::sync::RwLock::new(None),
            pending_wakeup_invalidations: Arc::new(Mutex::new(HashSet::new())),
            cron_scheduler: std::sync::RwLock::new(None),
            deferred_fires: Arc::new(Mutex::new(HashMap::new())),
            session_events: Arc::new(session_events::SessionEventStore::default_capacity()),
            terminal_manager: Arc::new(TerminalManager::default()),
        }
    }

    /// Wire a host-app metadata resolver. Call once after construction
    /// before serving traffic. Safe to call repeatedly; the last caller
    /// wins (useful for tests that swap a fake in and out).
    pub fn install_metadata_provider(&self, provider: Arc<dyn AppMetadataProvider>) {
        if let Ok(mut slot) = self.metadata_provider.write() {
            *slot = Some(provider);
        }
    }

    /// Wire a host-app worktree provisioner. Call once after
    /// construction; leave unset on platforms / host apps that don't
    /// support git worktrees.
    pub fn install_worktree_provisioner(&self, provisioner: Arc<dyn WorktreeProvisioner>) {
        if let Ok(mut slot) = self.worktree_provisioner.write() {
            *slot = Some(provisioner);
        }
    }

    fn metadata_provider(&self) -> Option<Arc<dyn AppMetadataProvider>> {
        self.metadata_provider.read().ok()?.clone()
    }

    /// Ask every registered adapter whether it claims the supplied
    /// origin session id as its shared-bridge sentinel (see
    /// [`ProviderAdapter::shared_bridge_origin`]). The first match
    /// gets asked for a [`SharedBridgeGuard`], which the caller holds
    /// for the duration of an orchestration-dispatch call from that
    /// bridge.
    ///
    /// Returns `None` if no adapter claims the origin (the common
    /// case: a real flowstate session id, not a bridge sentinel) or
    /// if the claiming adapter declined to mint a lease (its bridge
    /// couldn't be brought up). In either case the caller should
    /// proceed with the dispatch lease-less.
    ///
    /// Used by the HTTP transport's `orchestration_dispatch_handler`
    /// to keep providers like opencode from idle-killing their
    /// shared server mid-MCP-call.
    pub async fn acquire_shared_bridge_lease(
        &self,
        origin_session_id: &str,
    ) -> Option<zenui_provider_api::SharedBridgeGuard> {
        for adapter in self.adapters.values() {
            if adapter.shared_bridge_origin() == Some(origin_session_id) {
                return adapter.acquire_shared_bridge_lease().await;
            }
        }
        None
    }

    fn worktree_provisioner(&self) -> Option<Arc<dyn WorktreeProvisioner>> {
        self.worktree_provisioner.read().ok()?.clone()
    }

    /// Create a flowstate project row for the given on-disk path and
    /// publish `ProjectCreated`. Provided so the app-layer
    /// `WorktreeProvisioner` can register a project for a freshly-
    /// created worktree without duplicating persistence plumbing.
    pub async fn create_project_for_path(
        &self,
        path: String,
    ) -> Result<zenui_provider_api::ProjectRecord, String> {
        let project = self.persist_project_for_path(path).await?;
        self.publish(RuntimeEvent::ProjectCreated {
            project: project.clone(),
        });
        Ok(project)
    }

    /// Persist a project row without broadcasting `ProjectCreated`.
    /// The caller is responsible for firing the event (via `publish`)
    /// once any app-layer companion state (e.g. the `project_worktree`
    /// link) has also been written. Splitting the create and the
    /// publish lets the frontend see both rows in the same `listX()`
    /// hydration read when it reacts to the event — otherwise the
    /// sidebar briefly paints the new worktree project as an
    /// ungrouped, unnamed top-level entry before the link lands.
    pub async fn persist_project_for_path(
        &self,
        path: String,
    ) -> Result<zenui_provider_api::ProjectRecord, String> {
        self.persistence
            .create_project(Some(path))
            .await
            .ok_or_else(|| "persistence.create_project returned None".to_string())
    }

    /// Install a Weak back-reference to the owning Arc. Called once by
    /// the daemon bootstrap right after `Arc::new(RuntimeCore::new(...))`.
    /// The orchestration dispatcher uses this to spawn tasks that need
    /// the full runtime (e.g. scheduling a turn on a peer session) from
    /// inside another turn's drain loop.
    pub fn install_self_ref(self: &Arc<Self>) {
        if let Ok(mut slot) = self.self_weak.write() {
            *slot = Some(Arc::downgrade(self));
        }
    }

    /// Spawn the wakeup scheduler and rehydrate any pending rows from
    /// persistence. Called once from the daemon bootstrap *after*
    /// [`install_self_ref`] — the fire handler holds a
    /// `Weak<RuntimeCore>` so the task doesn't keep the runtime alive
    /// after shutdown. Past-due wakeups (daemon was down at their
    /// original `fire_at`) fire on the first scheduler tick.
    pub async fn init_wakeup_scheduler(self: &Arc<Self>) {
        let fire_handler: Arc<dyn wakeup::WakeupFireHandler> =
            Arc::new(wakeup::RuntimeCoreFireHandler {
                runtime: Arc::downgrade(self),
            });
        let scheduler = wakeup::WakeupScheduler::spawn(Arc::clone(&self.persistence), fire_handler);
        scheduler.reload_pending(&self.persistence).await;
        if let Ok(mut slot) = self.wakeup_scheduler.write() {
            *slot = Some(scheduler);
        }
    }

    fn wakeup_scheduler(&self) -> Option<wakeup::WakeupScheduler> {
        self.wakeup_scheduler.read().ok()?.clone()
    }

    /// Boot the cron scheduler. Sibling of [`Self::init_wakeup_scheduler`]
    /// — call once from the daemon bootstrap after [`install_self_ref`].
    /// Past-due ticks (daemon was down across one or more cron boundaries)
    /// fire on the first scheduler tick because `next_fire_after_unix`
    /// of `last_fired_at_unix` (or wall-clock now if never fired) almost
    /// always lands within the next-second floor.
    pub async fn init_cron_scheduler(self: &Arc<Self>) {
        let fire_handler: Arc<dyn cron::CronFireHandler> = Arc::new(cron::RuntimeCoreFireHandler {
            runtime: Arc::downgrade(self),
        });
        let scheduler = cron::CronScheduler::spawn(Arc::clone(&self.persistence), fire_handler);
        scheduler.reload_active(&self.persistence).await;
        if let Ok(mut slot) = self.cron_scheduler.write() {
            *slot = Some(scheduler);
        }
    }

    fn cron_scheduler(&self) -> Option<cron::CronScheduler> {
        self.cron_scheduler.read().ok()?.clone()
    }

    /// Subscribe to spontaneous turns emitted by provider adapters that
    /// support between-turn notifications (currently only the Claude SDK
    /// adapter via the bridge's persistent background reader).
    ///
    /// A spontaneous turn is a model response that arrived without a
    /// user-initiated `send_turn` — the canonical example is a background
    /// `Bash` task completing and the Claude Code CLI sending a completion
    /// notification that triggers a new SDK model iteration.
    ///
    /// For each event, this method fires `spawn_peer_turn` on the
    /// originating session so the model's response reaches the user
    /// automatically, without requiring a new user message.
    ///
    /// Call once from the daemon bootstrap *after* [`install_self_ref`] —
    /// the spawned listener task holds a `Weak<RuntimeCore>`.
    pub fn init_spontaneous_turn_listener(self: &Arc<Self>) {
        for adapter in self.adapters.values() {
            let mut rx = match adapter.take_spontaneous_turn_receiver() {
                Some(rx) => rx,
                None => continue,
            };
            let rc_weak = Arc::downgrade(self);
            tokio::spawn(async move {
                loop {
                    let event = match rx.recv().await {
                        Some(e) => e,
                        None => {
                            // Channel closed (adapter dropped). Stop listening.
                            tracing::debug!("spontaneous-turn channel closed; listener exiting");
                            break;
                        }
                    };
                    let rc = match rc_weak.upgrade() {
                        Some(rc) => rc,
                        None => break, // RuntimeCore dropped; stop.
                    };
                    tracing::info!(
                        session_id = %event.session_id,
                        output_len = event.output.len(),
                        "RuntimeCore: delivering spontaneous background-task turn"
                    );
                    // Deliver directly as a completed turn — do NOT call
                    // spawn_peer_turn because event.output is already the
                    // model's response (not a user prompt). Calling the model
                    // again would (a) generate a redundant reply and (b) cause
                    // multi-task races on the bridge mutex where a later task's
                    // SDK `result` resolves an earlier task's pendingTurn.
                    rc.deliver_spontaneous_turn(event.session_id, event.output)
                        .await;
                }
            });
        }
    }

    /// Create and publish a completed `TurnRecord` from a spontaneous model
    /// response, **without** calling the model again.
    ///
    /// Used by `init_spontaneous_turn_listener` when a background Bash task
    /// completes: the model has already generated its response inside the SDK
    /// session (captured as `output`). We surface that response as a new
    /// turn visible to the user rather than sending it back as a user message.
    ///
    /// Safe to call concurrently for multiple background tasks — there is no
    /// bridge interaction so no `pendingTurn` races occur.
    ///
    /// ## Why `append_turn` instead of `get_session` + `upsert_session`
    ///
    /// `upsert_session` does a full DELETE-then-INSERT of all turns. If called
    /// while `send_turn` has the session loaded in memory (which it does for
    /// the entire duration of a turn), the two writes race: whoever saves last
    /// wins and the loser's turns are silently dropped. The symptoms are lost
    /// turns or the user's new message appearing at the wrong position in the
    /// list. `append_turn` atomically inserts exactly one row and increments
    /// `turn_count`, so it cannot clobber concurrent updates.
    async fn deliver_spontaneous_turn(&self, session_id: String, output: String) {
        // Build the turn record directly — no `start_turn`/`finish_turn` needed
        // because we're not going through the normal send_turn pipeline.
        let now = chrono::Utc::now().to_rfc3339();
        let turn = zenui_provider_api::TurnRecord {
            turn_id: uuid::Uuid::new_v4().to_string(),
            // Empty input: the model responded autonomously, not to a user message.
            // The frontend's turn-view hides the user-bubble when input is "".
            input: String::new(),
            output: output.clone(),
            status: TurnStatus::Completed,
            // No user input on this turn (the model spoke
            // spontaneously) — the chip is a no-op since the
            // user-bubble is hidden, but `User` keeps the field
            // semantically honest for callers that inspect it.
            source: TurnSource::User,
            created_at: now.clone(),
            updated_at: now,
            reasoning: None,
            tool_calls: Vec::new(),
            file_changes: Vec::new(),
            subagents: Vec::new(),
            plan: None,
            permission_mode: None,
            reasoning_effort: None,
            // Populate the text block so the frontend renders the response.
            // The chat UI reads `turn.blocks`, not `turn.output` directly.
            blocks: vec![ContentBlock::Text { text: output }],
            input_attachments: Vec::new(),
            usage: None,
        };

        // Atomically append the turn without touching any other turn rows.
        // This is safe to call concurrently with an in-flight send_turn.
        self.persistence.append_turn(&session_id, &turn).await;

        // Load just the session summary (limit=0 skips turn rows) so we can
        // publish an accurate SessionSummary in TurnCompleted. Do this AFTER
        // append_turn so the summary reflects the incremented turn_count.
        let Some(session) = self
            .persistence
            .get_session_limited(&session_id, Some(0))
            .await
        else {
            tracing::warn!(
                session_id = %session_id,
                "deliver_spontaneous_turn: session not found after append; skipping publish"
            );
            return;
        };

        // Broadcast to all connected frontends.
        self.publish(RuntimeEvent::TurnCompleted {
            session_id: session_id.clone(),
            session: session.summary,
            turn,
        });

        // Drain one queued mailbox message if any are pending, mirroring
        // the end-of-send_turn mailbox-drain so peer messages queued while
        // this session was "busy" are not stuck indefinitely.
        if let (Some(next), Some(rc)) = (
            self.orchestration_state.pop_message(&session_id).await,
            self.self_arc(),
        ) {
            crate::orchestration::spawn_peer_turn(
                rc,
                session_id,
                next.message,
                TurnSource::PeerSend,
                PermissionMode::Default,
                None,
            );
        }
    }

    /// Observe a Claude Code `ScheduleWakeup` tool call surfaced by
    /// the adapter's stream. Parses the tool args, persists a row,
    /// arms the scheduler, and publishes `WakeupScheduled`. Invoked
    /// from the drain loop when a `ToolCallStarted` with
    /// `name == "ScheduleWakeup"` lands. Non-blocking — errors are
    /// logged, never propagated (one malformed tool call must not
    /// tear down the turn's stream).
    ///
    /// Self-delivery only: the target session is the one whose turn
    /// emitted the call. Also marks the session for bridge
    /// invalidation at turn end — see
    /// [`Self::pending_wakeup_invalidations`] for rationale.
    pub(crate) fn observe_schedule_wakeup_tool_call(
        self: &Arc<Self>,
        session_id: &str,
        origin_turn_id: &str,
        args: &serde_json::Value,
    ) {
        let Some((delay_secs, prompt, reason)) = wakeup::parse_schedule_wakeup_args(args) else {
            tracing::warn!(
                session_id,
                "ignoring malformed ScheduleWakeup tool call args"
            );
            return;
        };

        let Some(scheduler) = self.wakeup_scheduler() else {
            tracing::warn!(
                session_id,
                "observed ScheduleWakeup but scheduler is not installed; dropping"
            );
            return;
        };

        let delay = wakeup::clamp_wakeup_delay(delay_secs);
        let now = wakeup::now_unix_secs();
        let fire_at_unix = now.saturating_add(delay as i64);
        let wakeup_id = uuid::Uuid::new_v4().to_string();
        let session_id_s = session_id.to_string();
        let turn_id_s = origin_turn_id.to_string();

        let row = zenui_persistence::ScheduledWakeupRow {
            wakeup_id: wakeup_id.clone(),
            session_id: session_id_s.clone(),
            origin_turn_id: Some(turn_id_s),
            fire_at_unix,
            prompt,
            reason: reason.clone(),
            status: zenui_persistence::ScheduledWakeupStatus::Pending,
            created_at_unix: now,
        };

        let rc = Arc::clone(self);
        tokio::spawn(async move {
            // Enforce per-session cap. Over-cap: drop the observation
            // with a log, but DON'T error the turn — the tool call
            // has already been emitted by the model and we can't
            // un-emit it. The user sees a `WakeupScheduled` omission
            // (no event published) and the dangling tool call in the
            // transcript.
            let pending = rc
                .persistence
                .count_pending_wakeups_for_session(&row.session_id)
                .await;
            if pending >= wakeup::WAKEUP_MAX_PENDING_PER_SESSION {
                tracing::warn!(
                    session_id = %row.session_id,
                    pending,
                    cap = wakeup::WAKEUP_MAX_PENDING_PER_SESSION,
                    "pending wakeup cap exceeded; dropping observation"
                );
                return;
            }

            if let Err(err) = rc.persistence.insert_wakeup(row.clone()).await {
                tracing::error!(
                    session_id = %row.session_id,
                    error = %err,
                    "failed to persist observed wakeup; dropping"
                );
                return;
            }
            scheduler.arm(&row);
            wakeup::publish_wakeup_scheduled(
                &rc,
                &row.session_id,
                &row.wakeup_id,
                row.fire_at_unix,
                reason.as_deref(),
            );
            // Mark the session for post-turn bridge invalidation so
            // Claude Code's in-CLI timer can't race our own. See the
            // turn-end handler in `send_turn`.
            rc.pending_wakeup_invalidations
                .lock()
                .await
                .insert(row.session_id.clone());
        });
    }

    /// Observe a Claude Code `CronCreate` tool call surfaced by the
    /// adapter's stream. Parses the tool args, persists a row, arms
    /// the scheduler, and publishes `CronScheduled`. Mirrors
    /// [`Self::observe_schedule_wakeup_tool_call`] for recurring
    /// schedules — but **does not** trigger bridge invalidation,
    /// because crons fire repeatedly and we'd otherwise force a
    /// cold-start respawn on every fire. Self-delivery only.
    pub(crate) fn observe_cron_create_tool_call(
        self: &Arc<Self>,
        session_id: &str,
        origin_turn_id: &str,
        args: &serde_json::Value,
    ) {
        let Some((cron_expr, prompt, reason)) = cron::parse_cron_create_args(args) else {
            tracing::warn!(
                session_id,
                "ignoring malformed or unparseable CronCreate tool call args"
            );
            return;
        };

        let Some(scheduler) = self.cron_scheduler() else {
            tracing::warn!(
                session_id,
                "observed CronCreate but scheduler is not installed; dropping"
            );
            return;
        };

        let now = wakeup::now_unix_secs();
        let cron_id = uuid::Uuid::new_v4().to_string();
        let row = zenui_persistence::ScheduledCronRow {
            cron_id: cron_id.clone(),
            session_id: session_id.to_string(),
            origin_turn_id: Some(origin_turn_id.to_string()),
            cron_expr: cron_expr.clone(),
            prompt,
            reason: reason.clone(),
            status: zenui_persistence::ScheduledCronStatus::Active,
            last_fired_at_unix: None,
            created_at_unix: now,
        };

        let rc = Arc::clone(self);
        tokio::spawn(async move {
            // Per-session cap, same shape as the wakeup observer.
            // Over-cap drops the observation with a log; the tool
            // call has already been emitted by the model and the user
            // just sees a missing `CronScheduled` event.
            let active = rc
                .persistence
                .count_active_crons_for_session(&row.session_id)
                .await;
            if active >= cron::CRON_MAX_ACTIVE_PER_SESSION {
                tracing::warn!(
                    session_id = %row.session_id,
                    active,
                    cap = cron::CRON_MAX_ACTIVE_PER_SESSION,
                    "active cron cap exceeded; dropping observation"
                );
                return;
            }

            if let Err(err) = rc.persistence.insert_cron(row.clone()).await {
                tracing::error!(
                    session_id = %row.session_id,
                    error = %err,
                    "failed to persist observed cron; dropping"
                );
                return;
            }
            scheduler.arm(&row);
            cron::publish_cron_scheduled(
                &rc,
                &row.session_id,
                &row.cron_id,
                &row.cron_expr,
                reason.as_deref(),
            );
        });
    }

    /// Observe a Claude Code `CronDelete` tool call. Parses the cron
    /// id, marks the row cancelled in persistence, cancels the
    /// scheduler entry, and publishes `CronCancelled`. Safe for
    /// unknown ids (no-op + warn).
    pub(crate) fn observe_cron_delete_tool_call(
        self: &Arc<Self>,
        session_id: &str,
        args: &serde_json::Value,
    ) {
        let Some(cron_id) = cron::parse_cron_delete_args(args) else {
            tracing::warn!(session_id, "ignoring malformed CronDelete tool call args");
            return;
        };

        let Some(scheduler) = self.cron_scheduler() else {
            tracing::warn!(
                session_id,
                "observed CronDelete but scheduler is not installed; dropping"
            );
            return;
        };

        let session_id = session_id.to_string();
        let rc = Arc::clone(self);
        tokio::spawn(async move {
            let cancelled = rc.persistence.cancel_cron(&cron_id).await;
            scheduler.cancel(&cron_id);
            // Drain any tick that was already queued in `deferred_fires`
            // before the CronDelete arrived — without this, a fire
            // deferred during a busy turn would still drain at turn-end
            // as a stale `Cron`-sourced turn, exactly the "stale
            // two-minute loop fire keeps arriving" report. Always run
            // even when `cancelled == false` (e.g. row was already
            // cancelled or unknown id) so a second CronDelete acts as a
            // belt-and-braces purge.
            rc.purge_deferred_cron_fires(&session_id, &cron_id).await;
            if cancelled {
                cron::publish_cron_cancelled(&rc, &session_id, &cron_id);
            } else {
                tracing::info!(
                    session_id = %session_id,
                    cron_id = %cron_id,
                    "CronDelete observed but no active row to cancel (already cancelled or unknown id)"
                );
            }
        });
    }

    /// Decide whether a fired wakeup or cron tick should spawn a
    /// fresh peer turn immediately or be deferred until the in-flight
    /// turn finishes. Called from `WakeupFireHandler::on_wakeup_fired`
    /// and `CronFireHandler::on_cron_fired`. The dispatch policy:
    ///
    /// 1. **Idle target** (`active_sinks` empty for this session) →
    ///    spawn a peer turn immediately, same shape as before. The
    ///    fire becomes a normal `Wakeup`/`Cron`-sourced turn the
    ///    user sees as a chip-tagged user bubble.
    /// 2. **Busy target** → push onto `deferred_fires` and bail.
    ///    The turn-end drain (sibling of the peer-send mailbox drain
    ///    in `send_turn`) pops one entry per completed turn and
    ///    spawns it then. Crons coalesce by `cron_id` so a fast
    ///    schedule doesn't stack a backlog — only the *first* fire
    ///    for a given cron stays queued; subsequent ticks are dropped
    ///    with a debug log.
    ///
    /// Why no live injection: the user wants each fire to be its own
    /// turn (with its own authorship chip and its own assistant
    /// reply), not a mid-turn append onto the unrelated in-flight
    /// task. That decision diverges intentionally from peer-send,
    /// which DOES inject mid-turn — see `dispatch_send_and_await`.
    pub(crate) async fn spawn_or_defer_fire(
        self: &Arc<Self>,
        session_id: String,
        fire: orchestration::DeferredFire,
    ) {
        let busy = self.active_sinks.lock().await.contains_key(&session_id);
        if !busy {
            // Compute source before the move so we don't fight the
            // partial-move borrow checker (`fire.prompt` is consumed
            // by `spawn_peer_turn`).
            let source = fire.source();
            crate::orchestration::spawn_peer_turn(
                Arc::clone(self),
                session_id,
                fire.prompt,
                source,
                PermissionMode::Default,
                None,
            );
            return;
        }
        let mut queues = self.deferred_fires.lock().await;
        let q = queues.entry(session_id.clone()).or_default();
        if let Some(key) = fire.dedup_key() {
            if q.iter().any(|f| f.dedup_key() == Some(key)) {
                tracing::debug!(
                    session_id = %session_id,
                    dedup_key = %key,
                    "coalescing duplicate deferred fire (a previous tick is still queued)"
                );
                return;
            }
        }
        q.push_back(fire);
    }

    /// Pop the next deferred fire for `session_id`, if any. Called
    /// from the turn-end drain. Returns `None` when the queue is
    /// empty or absent. Safe to call when no deferred fires were
    /// ever enqueued for this session — the entry is created lazily
    /// in `spawn_or_defer_fire` and stays around (empty) afterward;
    /// that's harmless.
    pub(crate) async fn pop_deferred_fire(
        &self,
        session_id: &str,
    ) -> Option<orchestration::DeferredFire> {
        let mut queues = self.deferred_fires.lock().await;
        queues.get_mut(session_id).and_then(|q| q.pop_front())
    }

    /// Drop every deferred fire targeting `session_id`. Called from
    /// archive / delete paths so a deferred wakeup can't resurrect a
    /// turn on a session the user just put away.
    pub(crate) async fn clear_deferred_fires_for_session(&self, session_id: &str) {
        self.deferred_fires.lock().await.remove(session_id);
    }

    /// Drop any deferred cron fires for `cron_id` on `session_id`.
    /// Called from `observe_cron_delete_tool_call` so a `CronDelete`
    /// also kills any tick that was already queued while the session
    /// was busy. Without this, a fire that landed mid-turn before the
    /// CronDelete arrived would still drain at turn-end as a stale
    /// `Cron`-sourced turn — exactly the "two-minute loop fire keeps
    /// arriving after I deleted it" report.
    ///
    /// Wakeups don't have a delete tool today, but if/when they do,
    /// the symmetric helper would live next to this one.
    pub(crate) async fn purge_deferred_cron_fires(&self, session_id: &str, cron_id: &str) {
        let mut queues = self.deferred_fires.lock().await;
        if let Some(q) = queues.get_mut(session_id) {
            q.retain(|f| match &f.kind {
                crate::orchestration::DeferredFireKind::Cron { cron_id: queued } => {
                    queued != cron_id
                }
                crate::orchestration::DeferredFireKind::Wakeup { .. } => true,
            });
        }
    }

    /// Upgrade the back-reference into a live Arc. Returns `None` if
    /// the runtime has been dropped (shouldn't happen in practice, but
    /// the dispatcher code handles it defensively).
    fn self_arc(&self) -> Option<Arc<RuntimeCore>> {
        self.self_weak
            .read()
            .ok()
            .and_then(|slot| slot.as_ref().and_then(|w| w.upgrade()))
    }

    /// Populate `provider_enablement` from the persistence table. Called
    /// once at daemon startup from `daemon-core::bootstrap_core` after
    /// `RuntimeCore::new`. Providers without a row in the table default
    /// to enabled on the read side, so this is idempotent and safe to
    /// call multiple times.
    pub async fn seed_provider_enablement(&self) {
        let map = self.persistence.get_provider_enablement().await;
        if let Ok(mut lock) = self.provider_enablement.write() {
            *lock = map;
        }
    }

    /// Seed the in-memory checkpoint-enablement flag from persistence.
    /// Mirrors `seed_provider_enablement` — call once at daemon
    /// bootstrap after `RuntimeCore::new`. Safe to call more than once.
    pub async fn seed_checkpoint_enablement(&self) {
        let global = self.persistence.get_checkpoints_global_enabled().await;
        self.global_checkpoints_enabled
            .store(global, std::sync::atomic::Ordering::Relaxed);
    }

    /// Effective "capture checkpoints?" answer for a given session.
    /// Currently a thin wrapper around the global flag; kept as its
    /// own method so call sites stay stable if per-session scoping
    /// ever comes back.
    fn checkpoints_enabled_for_session(&self, _session: &SessionDetail) -> bool {
        self.global_checkpoints_enabled
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Build the `CheckpointSettings` snapshot shipped on
    /// `BootstrapPayload` and in `CheckpointSettingsSnapshot`
    /// responses. Reads the in-memory state rather than the DB so the
    /// very first call after `seed_checkpoint_enablement` is cheap.
    pub fn current_checkpoint_settings(&self) -> zenui_provider_api::CheckpointSettings {
        zenui_provider_api::CheckpointSettings {
            global_enabled: self
                .global_checkpoints_enabled
                .load(std::sync::atomic::Ordering::Relaxed),
        }
    }

    /// Read-side helper. When the provider has a row in the
    /// `provider_enablement` table, returns that persisted value.
    /// Otherwise falls back to the adapter's `default_enabled()` hook,
    /// keeping the decision inside the provider crate. If no adapter
    /// for `kind` is registered the provider is reported disabled.
    pub fn is_provider_enabled(&self, kind: ProviderKind) -> bool {
        self.provider_enablement
            .read()
            .ok()
            .and_then(|lock| lock.get(&kind).copied())
            .unwrap_or_else(|| {
                self.adapters
                    .get(&kind)
                    .map(|adapter| adapter.default_enabled())
                    .unwrap_or(false)
            })
    }

    /// Mutation side of the provider-enablement toggle. Writes through
    /// to persistence, updates the in-memory lock, and broadcasts a
    /// fresh `ProviderHealthUpdated` event so every connected client
    /// re-renders without needing a full reload.
    ///
    /// The broadcast uses the cached health status as a base and
    /// overwrites just the `enabled` field — we don't re-run the
    /// expensive health probe on a toggle. If there's no cached status
    /// yet (first-boot edge case), we synthesise a minimal one.
    async fn set_provider_enabled(&self, kind: ProviderKind, enabled: bool) {
        // Remember the previous state BEFORE we mutate it — we need
        // the off→on transition signal below to tell a real user
        // toggle apart from a redundant "sync my config" broadcast
        // from the frontend. The frontend currently sends
        // `set_provider_enabled(kind, true)` for every provider on
        // every `welcome` message (one per daemon connection), so
        // without the transition check every launch would refire the
        // health + model probe for all providers and defeat the 24h
        // TTL that `bootstrap()` carefully enforces.
        let was_enabled = self
            .provider_enablement
            .read()
            .ok()
            .and_then(|m| m.get(&kind).copied())
            .unwrap_or(false);
        let just_enabled = enabled && !was_enabled;

        self.persistence.set_provider_enabled(kind, enabled).await;
        if let Ok(mut lock) = self.provider_enablement.write() {
            lock.insert(kind, enabled);
        }

        // Fetch the cached health once and reuse for both the
        // broadcast status and the staleness check below.
        let cached_health = self.persistence.get_cached_health(kind).await;
        let status = match &cached_health {
            Some((_, status)) => {
                let mut status = status.clone();
                status.enabled = enabled;
                status
            }
            None => {
                // Health cache is empty (first launch, or someone
                // hand-deleted the row). Don't broadcast an empty
                // placeholder — the user already has cached models
                // from a prior successful run, and dropping them
                // here makes the Settings row show "No health check
                // yet" with no count even though the model picker
                // works. Pull the cached models in so the row keeps
                // the count it had.
                let cached_models = self
                    .persistence
                    .get_cached_models(kind)
                    .await
                    .map(|(_, m)| m)
                    .unwrap_or_default();
                ProviderStatus {
                    kind,
                    label: kind.label().to_string(),
                    installed: false,
                    authenticated: false,
                    version: None,
                    status: zenui_provider_api::ProviderStatusLevel::Warning,
                    message: Some("Checking…".to_string()),
                    models: cached_models,
                    enabled,
                    features: zenui_provider_api::ProviderFeatures::default(),
                }
            }
        };
        self.publish(RuntimeEvent::ProviderHealthUpdated { status });

        // Only probe on an actual off→on transition OR when the
        // cached data is missing/stale. A redundant "sync" broadcast
        // from the client (same `enabled` as we already had, with a
        // fresh cache on disk) no longer triggers a bridge spawn —
        // the cache is authoritative until the 24h TTL elapses.
        // This is what stops the every-launch phantom-spawn burst
        // the user was seeing in Activity Monitor.
        //
        // `spawn_health_check` / `spawn_model_refresh` still dedupe
        // via `in_flight_*` guards so a rapid re-toggle can't stack
        // probes, and both re-check enablement inside themselves —
        // if the user toggles back off by the time the task runs it
        // will bail.
        if enabled {
            let health_stale = cached_health
                .as_ref()
                .map(|(checked_at, _)| is_cache_stale(checked_at))
                .unwrap_or(true);
            let models_stale = self
                .persistence
                .get_cached_models(kind)
                .await
                .map(|(fetched_at, _)| is_cache_stale(&fetched_at))
                .unwrap_or(true);

            if just_enabled || health_stale {
                self.spawn_health_check(kind);
            }
            if just_enabled || models_stale {
                self.spawn_model_refresh(kind);
            }
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<RuntimeEvent> {
        self.event_tx.subscribe()
    }

    pub fn publish(&self, event: RuntimeEvent) {
        // Phase 5.5.7 — record session-scoped events into the per-
        // session ring BEFORE broadcasting so a slow subscriber that
        // misses the broadcast can still recover the event via
        // `replay_session_events`. Global events (DaemonShuttingDown,
        // ProviderHealth, etc.) have no session id and ride the
        // broadcast only.
        if let Some(sid) = session_events::session_id_of(&event) {
            self.session_events.record(&sid, event.clone());
        }
        let _ = self.event_tx.send(event);
    }

    /// Replay buffered events for `session_id` with `seq > since`.
    /// Returns the list plus metadata the caller can use to detect
    /// a replay gap (events evicted between `since` and the oldest
    /// retained seq). See [`session_events::SessionEventStore`].
    ///
    /// Consumed by the HTTP replay route to recover UI state after a
    /// webview reconnect.
    pub fn replay_session_events(
        &self,
        session_id: &str,
        since: u64,
    ) -> session_events::ReplayResult {
        self.session_events.replay(session_id, since)
    }

    /// Drop the per-session ring. Called on session delete / archive
    /// so the store doesn't grow unboundedly over a long uptime.
    pub fn forget_session_events(&self, session_id: &str) {
        self.session_events.forget(session_id);
    }

    /// Load a session from persistence and splice the in-flight turn (if
    /// any) into the returned `SessionDetail.turns`. Replaces by `turn_id`
    /// if a matching entry already exists, otherwise appends. Used by
    /// `LoadSession` and by lag-recovery in transports — both want the
    /// authoritative live view, not whatever happened to be persisted at
    /// the last `turn_completed`.
    pub async fn live_session_detail(&self, session_id: &str) -> Option<SessionDetail> {
        self.live_session_detail_limited(session_id, None).await
    }

    /// Paginated version of [`live_session_detail`]. When `limit` is
    /// `Some(n)`, only the most recent `n` persisted turns are returned —
    /// the in-flight turn (if any) is still spliced in regardless, so a
    /// currently-running turn always appears in the response even if it
    /// would otherwise have fallen outside the page. Callers can tell
    /// whether more older turns exist by comparing `detail.turns.len()`
    /// to `detail.summary.turn_count`.
    pub async fn live_session_detail_limited(
        &self,
        session_id: &str,
        limit: Option<usize>,
    ) -> Option<SessionDetail> {
        let mut detail = self
            .persistence
            .get_session_limited(session_id, limit)
            .await?;
        let live = self
            .in_flight_turns
            .read()
            .ok()
            .and_then(|map| map.get(session_id).cloned());
        if let Some(live_turn) = live {
            if let Some(slot) = detail
                .turns
                .iter_mut()
                .find(|t| t.turn_id == live_turn.turn_id)
            {
                *slot = live_turn;
            } else {
                detail.turns.push(live_turn);
            }
        }
        Some(detail)
    }

    /// Returns the `SessionDetail` for every session that currently has
    /// an in-flight turn, with the live turn merged in. Transports use
    /// this on broadcast-lag recovery to atomically reseed any client
    /// that's mid-stream — without it, the lost ToolCallCompleted events
    /// would leave tool calls visually stuck on `pending` until the very
    /// end of the turn.
    pub async fn active_session_details(&self) -> Vec<SessionDetail> {
        let session_ids: Vec<String> = match self.in_flight_turns.read() {
            Ok(map) => map.keys().cloned().collect(),
            Err(_) => return Vec::new(),
        };
        let mut details = Vec::with_capacity(session_ids.len());
        for sid in session_ids {
            if let Some(detail) = self.live_session_detail(&sid).await {
                details.push(detail);
            }
        }
        details
    }

    pub async fn snapshot(&self) -> AppSnapshot {
        // Summary-only load: the sidebar only reads `session.summary.*`, and
        // shipping every turn of every session in the bootstrap payload was
        // previously the dominant startup cost. Full turn lists are fetched
        // on demand via `ClientMessage::LoadSession` when the user opens a
        // session.
        let summaries = self.persistence.list_session_summaries().await;
        let sessions = summaries
            .into_iter()
            .map(|summary| SessionDetail {
                summary,
                turns: Vec::new(),
                provider_state: None,
                cwd: None,
            })
            .collect();
        AppSnapshot {
            generated_at: Utc::now().to_rfc3339(),
            sessions,
            projects: self.persistence.list_projects().await,
        }
    }

    /// Walk all persisted sessions and mark any stuck-in-flight sessions
    /// (status == Running) as Interrupted. Fixes the latent bug where a
    /// daemon crash mid-turn leaves sessions stuck in `Running` forever with
    /// no client-facing recovery path. Call once at startup before serving
    /// clients.
    pub async fn reconcile_startup(&self) {
        let sessions = self.persistence.list_sessions().await;
        let mut reconciled = 0usize;
        for mut session in sessions {
            if session.summary.status != SessionStatus::Running {
                continue;
            }
            self.orchestration.interrupt_session(
                &mut session,
                "Daemon was restarted while this turn was in flight.",
            );
            self.persistence.upsert_session(session).await;
            reconciled += 1;
        }
        if reconciled > 0 {
            tracing::info!(
                reconciled,
                "startup reconciliation marked stuck sessions as interrupted"
            );
        }
    }

    /// Walk `active_sinks`, send `interrupt_turn` to each session, and wait
    /// (up to `grace`) for the sinks to drain. Called by daemon-core during
    /// graceful shutdown. Loops-and-re-snapshots to catch races where a new
    /// turn slips in between phases. Returns the count of interrupt calls
    /// that succeeded (not necessarily the count of turns that finished
    /// cleanly within the grace window).
    pub async fn shutdown_all_turns(&self, grace: std::time::Duration) -> usize {
        let deadline = std::time::Instant::now() + grace;
        let mut total = 0usize;
        loop {
            let session_ids: Vec<String> = {
                let guard = self.active_sinks.lock().await;
                guard.keys().cloned().collect()
            };
            if session_ids.is_empty() {
                break;
            }
            for session_id in session_ids {
                match self.interrupt_turn(session_id.clone()).await {
                    Ok(_) => total += 1,
                    Err(err) => {
                        tracing::warn!(session_id, "interrupt_turn during shutdown: {err}");
                    }
                }
            }
            if std::time::Instant::now() >= deadline {
                tracing::warn!(
                    ?grace,
                    "shutdown_all_turns: grace period elapsed with active sinks remaining"
                );
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        total
    }

    pub async fn bootstrap(&self, ws_url: Option<String>) -> BootstrapPayload {
        // Load cached health for every adapter so the frontend gets a
        // populated providers list immediately. If the cache is stale
        // (>24h) or missing, spawn a background health check to refresh.
        // If fresh, skip the expensive health check entirely — next launch
        // will still see the cached entry.
        //
        // The runtime `enabled` flag is stamped onto each ProviderStatus
        // here — adapters always emit `true`, persistence caches whatever
        // they emitted, but the authoritative enablement state lives in
        // `self.provider_enablement` so we overwrite on read. Same rule
        // applies to `spawn_health_check`.
        let mut cached_providers: Vec<ProviderStatus> = Vec::new();
        for &kind in self.adapters.keys() {
            // provider_model_cache is the authoritative source for the
            // model list; the `models` vec embedded inside a health
            // cache entry is only a stale snapshot from whenever the
            // last health probe ran. Consult it up front so the same
            // value can both merge into the bootstrap payload and
            // drive the stale-model refresh below.
            let cached_models = self.persistence.get_cached_models(kind).await;

            match self.persistence.get_cached_health(kind).await {
                Some((checked_at, mut status)) => {
                    tracing::info!(?kind, ?checked_at, "loaded cached provider health");
                    status.enabled = self.is_provider_enabled(kind);
                    if let Some((_, ref models)) = cached_models {
                        status.models = models.clone();
                    }
                    cached_providers.push(status);
                    if is_cache_stale(&checked_at) {
                        self.spawn_health_check(kind);
                    }
                }
                None => {
                    self.spawn_health_check(kind);
                }
            }

            // Refresh models independently of health-cache freshness so
            // a fresh health cache can't pin the frontend to old models
            // past the 24h model TTL.
            let needs_model_refresh = match &cached_models {
                Some((fetched_at, _)) => is_cache_stale(fetched_at),
                None => true,
            };
            if needs_model_refresh && self.is_provider_enabled(kind) {
                self.spawn_model_refresh(kind);
            }
        }

        BootstrapPayload {
            app_name: self.app_name.clone(),
            generated_at: Utc::now().to_rfc3339(),
            ws_url,
            providers: cached_providers,
            snapshot: self.snapshot().await,
            checkpoint_settings: self.current_checkpoint_settings(),
        }
    }

    /// Background health-check for one provider. Merges cached models into the
    /// result, kicks off a model refresh if stale, and broadcasts a
    /// `ProviderHealthUpdated` event when done. Deduped per provider.
    fn spawn_health_check(&self, kind: ProviderKind) {
        // Skip the probe entirely when the provider is toggled off —
        // the frontend greys it out based on the `enabled` flag
        // regardless of health status, and the probe itself can be
        // expensive (spawns a bridge, extracts a node runtime, etc.).
        if !self.is_provider_enabled(kind) {
            tracing::debug!(?kind, "provider disabled; skipping health check");
            return;
        }
        let Some(adapter) = self.adapters.get(&kind).cloned() else {
            return;
        };
        let persistence = self.persistence.clone();
        let event_tx = self.event_tx.clone();
        let in_flight = self.in_flight_health_checks.clone();
        let in_flight_models = self.in_flight_model_fetches.clone();
        let enablement = self.provider_enablement.clone();

        tokio::spawn(async move {
            // Dedupe: skip if another health check for this provider is running.
            {
                let mut guard = in_flight.lock().await;
                if guard.contains(&kind) {
                    tracing::debug!(?kind, "skipping duplicate health check");
                    return;
                }
                guard.insert(kind);
            }

            let mut status = adapter.health().await;

            // Merge cached models into the result.
            let needs_refresh = match persistence.get_cached_models(kind).await {
                Some((fetched_at, cached)) => {
                    tracing::info!(
                        ?kind,
                        cached_count = cached.len(),
                        ?fetched_at,
                        "loaded cached provider models"
                    );
                    status.models = cached;
                    is_cache_stale(&fetched_at)
                }
                None => {
                    tracing::info!(
                        ?kind,
                        fallback_count = status.models.len(),
                        "no cached models, using hardcoded fallback and refreshing"
                    );
                    true
                }
            };

            // Stamp the runtime enablement flag onto the fresh status
            // before persisting / broadcasting. Adapters always emit
            // `true`, so without this overwrite a disabled provider
            // would reappear as enabled after its next health check.
            status.enabled = enablement
                .read()
                .ok()
                .and_then(|lock| lock.get(&kind).copied())
                .unwrap_or(true);

            // Persist the freshly-checked health so the next daemon start
            // can return it in the bootstrap payload without re-running
            // the slow health probe.
            persistence.set_cached_health(kind, &status).await;

            if needs_refresh {
                spawn_model_refresh_detached(
                    kind,
                    adapter.clone(),
                    persistence,
                    event_tx.clone(),
                    in_flight_models,
                );
            }

            let _ = event_tx.send(RuntimeEvent::ProviderHealthUpdated { status });

            // Release the in-flight slot.
            {
                let mut guard = in_flight.lock().await;
                guard.remove(&kind);
            }
        });
    }

    /// Background-fetch the model list for one provider, persist it, and
    /// broadcast a ProviderModelsUpdated event so connected clients can update.
    /// Deduped per provider — repeated calls while a fetch is in flight are
    /// ignored. Errors are logged and swallowed (cached/hardcoded list stays).
    fn spawn_model_refresh(&self, kind: ProviderKind) {
        let Some(adapter) = self.adapters.get(&kind).cloned() else {
            return;
        };
        spawn_model_refresh_detached(
            kind,
            adapter,
            self.persistence.clone(),
            self.event_tx.clone(),
            self.in_flight_model_fetches.clone(),
        );
    }

    /// Read-side accessor for the cached command catalog. Returns `None`
    /// when the catalog hasn't been fetched yet; callers should fire a
    /// `RefreshSessionCommands` to prime the cache.
    pub fn session_command_catalog(&self, session_id: &str) -> Option<CommandCatalog> {
        self.session_command_catalogs
            .read()
            .ok()
            .and_then(|map| map.get(session_id).cloned())
    }

    /// Background-refresh the command catalog for a session. Dedup guard
    /// keyed by session id; repeated calls while a refresh is in flight
    /// are ignored. Errors are logged and swallowed — the catalog is a
    /// best-effort UX affordance, never essential to a turn.
    fn spawn_catalog_refresh(&self, session: SessionDetail) {
        let Some(adapter) = self.adapters.get(&session.summary.provider).cloned() else {
            return;
        };
        let event_tx = self.event_tx.clone();
        let catalogs = self.session_command_catalogs.clone();
        let in_flight = self.in_flight_catalog_refreshes.clone();
        let session_id = session.summary.session_id.clone();
        tokio::spawn(async move {
            {
                let mut guard = in_flight.lock().await;
                if !guard.insert(session_id.clone()) {
                    tracing::debug!(
                        %session_id,
                        "skipping duplicate catalog refresh"
                    );
                    return;
                }
            }

            let result = adapter.session_command_catalog(&session).await;

            {
                let mut guard = in_flight.lock().await;
                guard.remove(&session_id);
            }

            match result {
                Ok(catalog) => {
                    // INFO (not debug) so we can tell at a glance whether the
                    // adapter actually returned built-ins / agents. When this
                    // logs `commands=2 agents=0 mcp_servers=0` we know the
                    // disk-only fallback fired silently or the SDK init
                    // handshake came back empty — both have shipped as
                    // user-visible regressions where the slash popup shows
                    // only core commands. Cheap signal, fires once per
                    // session start.
                    tracing::info!(
                        %session_id,
                        provider = ?session.summary.provider,
                        commands = catalog.commands.len(),
                        agents = catalog.agents.len(),
                        mcp_servers = catalog.mcp_servers.len(),
                        "catalog refresh complete"
                    );
                    if let Ok(mut map) = catalogs.write() {
                        map.insert(session_id.clone(), catalog.clone());
                    }
                    let _ = event_tx.send(RuntimeEvent::SessionCommandCatalogUpdated {
                        session_id,
                        catalog,
                    });
                }
                Err(error) => {
                    tracing::warn!(%session_id, %error, "catalog refresh failed");
                }
            }
        });
    }

    pub async fn handle_client_message(&self, message: ClientMessage) -> Option<ServerMessage> {
        tracing::debug!(?message, "Received client message");
        match message {
            ClientMessage::Ping => Some(ServerMessage::Pong),
            ClientMessage::LoadSnapshot => Some(ServerMessage::Snapshot {
                snapshot: self.snapshot().await,
            }),
            ClientMessage::LoadSession { session_id, limit } => {
                match self.live_session_detail_limited(&session_id, limit).await {
                    Some(mut session) => {
                        // Only spawn a catalog refresh the first time we see
                        // a session id since daemon start. Switching back
                        // and forth between threads would otherwise retrigger
                        // the refresh on every navigation — on Claude SDK
                        // that's a Node bridge spawn per click. The cached
                        // catalog lives until the daemon restarts; the user
                        // gets a fresh one by creating a new thread.
                        self.resolve_session_cwd(&mut session).await;
                        let already_cached = self
                            .session_command_catalogs
                            .read()
                            .ok()
                            .map(|map| map.contains_key(&session_id))
                            .unwrap_or(false);
                        if !already_cached {
                            self.spawn_catalog_refresh(session.clone());
                        }
                        Some(ServerMessage::SessionLoaded { session })
                    }
                    None => {
                        // Read-only fallback: the session isn't in the live
                        // tables, so try the archive. This lets the UI render
                        // archived threads (transcript + attachments) without
                        // physically unarchiving them. We deliberately skip
                        // `spawn_catalog_refresh` on this path — archived
                        // threads aren't resumable, so booting the provider
                        // CLI just to refresh a slash-command catalog would
                        // be pure waste (and on Claude SDK, an unwanted Node
                        // bridge spawn). The client already disables the
                        // composer for anything it knows to be archived, so
                        // nothing downstream should try to send a turn here.
                        match self
                            .persistence
                            .get_archived_session_limited(&session_id, limit)
                            .await
                        {
                            Some(mut session) => {
                                self.resolve_session_cwd(&mut session).await;
                                Some(ServerMessage::SessionLoaded { session })
                            }
                            None => Some(ServerMessage::Error {
                                message: format!("Session `{session_id}` not found."),
                            }),
                        }
                    }
                }
            }
            ClientMessage::StartSession {
                provider,
                model,
                project_id,
            } => {
                tracing::info!(?provider, ?model, ?project_id, "Starting session");
                match self.start_session(provider, model, project_id).await {
                    Ok(session) => {
                        let summary = session.summary.clone();
                        // Prime the command catalog on the very first
                        // StartSession so the composer popup has data
                        // before the user even focuses the textarea.
                        self.spawn_catalog_refresh(session);
                        Some(ServerMessage::SessionCreated { session: summary })
                    }
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::SendTurn {
                session_id,
                input,
                images,
                permission_mode,
                reasoning_effort,
                thinking_mode,
            } => {
                let mode = permission_mode.unwrap_or_default();
                match self
                    .send_turn(
                        session_id,
                        input,
                        images,
                        mode,
                        reasoning_effort,
                        thinking_mode,
                        TurnSource::User,
                    )
                    .await
                {
                    Ok(message) => Some(ServerMessage::Ack { message }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::GetAttachment { attachment_id } => {
                match self.persistence.read_attachment(&attachment_id).await {
                    Ok(data) => Some(ServerMessage::Attachment { data }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::InterruptTurn { session_id } => {
                match self.interrupt_turn(session_id).await {
                    Ok(message) => Some(ServerMessage::Ack { message }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::SteerTurn {
                session_id,
                input,
                images,
                permission_mode,
                reasoning_effort,
                thinking_mode,
            } => {
                let mode = permission_mode.unwrap_or_default();
                match self
                    .steer_turn(
                        session_id,
                        input,
                        images,
                        mode,
                        reasoning_effort,
                        thinking_mode,
                    )
                    .await
                {
                    Ok(message) => Some(ServerMessage::Ack { message }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::UpdatePermissionMode {
                session_id,
                permission_mode,
            } => {
                match self
                    .update_permission_mode(session_id, permission_mode)
                    .await
                {
                    Ok(()) => Some(ServerMessage::Ack {
                        message: "Permission mode updated.".to_string(),
                    }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::SetGoal {
                session_id,
                objective,
                token_budget,
                status,
            } => {
                match self
                    .set_goal_for_session(session_id, objective, token_budget, status)
                    .await
                {
                    Ok(()) => Some(ServerMessage::Ack {
                        message: "Goal updated.".to_string(),
                    }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::ClearGoal { session_id } => {
                match self.clear_goal_for_session(session_id).await {
                    Ok(()) => Some(ServerMessage::Ack {
                        message: "Goal cleared.".to_string(),
                    }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::DeleteSession { session_id } => {
                match self.delete_session(session_id).await {
                    Ok(message) => Some(ServerMessage::Ack { message }),
                    Err(error) => Some(ServerMessage::Error { message: error }),
                }
            }
            ClientMessage::AnswerPermission {
                session_id,
                request_id,
                decision,
                permission_mode_override,
                reason,
            } => {
                self.answer_permission(
                    &session_id,
                    &request_id,
                    decision,
                    permission_mode_override,
                    reason,
                )
                .await;
                Some(ServerMessage::Ack {
                    message: "Permission answer recorded.".to_string(),
                })
            }
            ClientMessage::AnswerQuestion {
                session_id,
                request_id,
                answers,
            } => {
                self.answer_question(&session_id, &request_id, answers)
                    .await;
                Some(ServerMessage::Ack {
                    message: "Question answer recorded.".to_string(),
                })
            }
            ClientMessage::CancelQuestion {
                session_id,
                request_id,
            } => {
                self.cancel_question(&session_id, &request_id).await;
                Some(ServerMessage::Ack {
                    message: "Question cancelled.".to_string(),
                })
            }
            ClientMessage::AcceptPlan {
                session_id,
                plan_id,
            } => match self.accept_plan(session_id, plan_id).await {
                Ok(message) => Some(ServerMessage::Ack { message }),
                Err(error) => Some(ServerMessage::Error { message: error }),
            },
            ClientMessage::RejectPlan {
                session_id,
                plan_id,
            } => match self.reject_plan(session_id, plan_id).await {
                Ok(message) => Some(ServerMessage::Ack { message }),
                Err(error) => Some(ServerMessage::Error { message: error }),
            },
            ClientMessage::RefreshModels { provider } => {
                // Users expect this button to refresh "everything for
                // this provider." Without re-running `health()` here
                // the installed-version chip and the update-available
                // dot stay frozen until the 24h cache TTL expires —
                // there's no other surface to bust that cache short
                // of restarting the app or toggling the provider
                // off/on. The probe is cheap (`claude doctor` etc.
                // run in well under a second) and dedupes via
                // `in_flight_health_checks` so a rapid double-click
                // can't stack.
                self.spawn_health_check(provider);
                self.spawn_model_refresh(provider);
                Some(ServerMessage::Ack {
                    message: format!("Refreshing {}.", provider.label()),
                })
            }
            ClientMessage::RefreshSessionCommands { session_id } => {
                // Resolve cwd off the live session before handing the
                // detail to the spawned refresh — the default adapter
                // scan relies on `session.cwd` to find project-local
                // SKILL.md files.
                match self.live_session_detail(&session_id).await {
                    Some(mut session) => {
                        self.resolve_session_cwd(&mut session).await;
                        self.spawn_catalog_refresh(session);
                        Some(ServerMessage::Ack {
                            message: format!("Refreshing commands for `{session_id}`."),
                        })
                    }
                    None => Some(ServerMessage::Error {
                        message: format!("Session `{session_id}` not found."),
                    }),
                }
            }
            ClientMessage::GetContextUsage { session_id } => {
                // Lazy, on-demand RPC — fired when the user opens
                // the context-usage popover. Adapters that don't
                // implement context introspection return `Ok(None)`
                // from the default; frontend hides the popover
                // trigger upfront via `ProviderFeatures`, so
                // `None` here only lands if something bypasses
                // that gate.
                let session = match self.live_session_detail(&session_id).await {
                    Some(s) => s,
                    None => {
                        return Some(ServerMessage::Error {
                            message: format!("Session `{session_id}` not found."),
                        });
                    }
                };
                let Some(adapter) = self.adapters.get(&session.summary.provider).cloned() else {
                    return Some(ServerMessage::Error {
                        message: format!(
                            "No adapter for provider `{}`",
                            session.summary.provider.label()
                        ),
                    });
                };
                match adapter.get_context_usage(&session).await {
                    Ok(breakdown) => Some(ServerMessage::ContextUsage {
                        session_id,
                        breakdown,
                    }),
                    Err(err) => Some(ServerMessage::Error {
                        message: format!("get_context_usage failed: {err}"),
                    }),
                }
            }
            ClientMessage::SetProviderEnabled { provider, enabled } => {
                self.set_provider_enabled(provider, enabled).await;
                Some(ServerMessage::Ack {
                    message: format!(
                        "{} {}.",
                        provider.label(),
                        if enabled { "enabled" } else { "disabled" }
                    ),
                })
            }
            ClientMessage::UpgradeProviderCli { provider } => {
                let adapter = match self.adapters.get(&provider) {
                    Some(a) => a.clone(),
                    None => {
                        return Some(ServerMessage::Error {
                            message: format!("{} adapter is not registered.", provider.label()),
                        });
                    }
                };
                let result = adapter.upgrade().await;
                // Whether the upgrade succeeded or failed, force a
                // fresh health probe so the per-row "update available"
                // dot clears (or stays, if nothing actually moved) and
                // the displayed version updates. The probe is fire-
                // and-forget; the broadcasted `ProviderHealthUpdated`
                // event drives the UI refresh.
                self.spawn_health_check(provider);
                match result {
                    Ok(message) => Some(ServerMessage::Ack { message }),
                    Err(message) => Some(ServerMessage::Error { message }),
                }
            }
            ClientMessage::RewindFiles {
                session_id,
                turn_id,
                dry_run,
                confirm_conflicts,
            } => {
                // The handler maps `CheckpointStore` outcomes and error
                // variants onto the wire `RewindOutcomeWire` shape. See
                // the checkpoints crate for the full semantics
                // (diff-driven restore, conflict detection, dry-run
                // preview). Infrastructure errors (IO, sqlite) surface
                // as `ServerMessage::Error`; everything else — including
                // "no checkpoint for this turn" and "session has no
                // cwd" — is a clean outcome on the RewindFilesResult.
                let mut session = match self.live_session_detail(&session_id).await {
                    Some(s) => s,
                    None => {
                        return Some(ServerMessage::RewindFilesResult {
                            session_id,
                            turn_id,
                            outcome: RewindOutcomeWire::Unavailable {
                                reason: RewindUnavailableReason::SessionNotFound,
                            },
                        });
                    }
                };
                // Resolve the session's cwd from its project_id;
                // `live_session_detail` returns the raw persisted row
                // which has `cwd` as None. Without this call the
                // handler would always short-circuit to
                // `Unavailable { NoWorkspace }` even when the session
                // has a valid project.
                self.resolve_session_cwd(&mut session).await;
                let Some(cwd) = session.cwd.as_deref() else {
                    return Some(ServerMessage::RewindFilesResult {
                        session_id,
                        turn_id,
                        outcome: RewindOutcomeWire::Unavailable {
                            reason: RewindUnavailableReason::NoWorkspace,
                        },
                    });
                };

                // Respect the enablement flag. A disabled session may
                // still have captured checkpoints from a prior-enabled
                // period, but we surface "Disabled" so the UI can nudge
                // the user to the settings toggle rather than confusing
                // them with a working rewind on a feature that's
                // ostensibly off.
                if !self.checkpoints_enabled_for_session(&session) {
                    return Some(ServerMessage::RewindFilesResult {
                        session_id,
                        turn_id,
                        outcome: RewindOutcomeWire::Unavailable {
                            reason: RewindUnavailableReason::Disabled,
                        },
                    });
                }

                let opts = zenui_checkpoints::RestoreOptions {
                    dry_run,
                    confirm_conflicts,
                };
                let outcome = match self
                    .checkpoints
                    .restore(&session_id, &turn_id, std::path::Path::new(cwd), opts)
                    .await
                {
                    Ok(zenui_checkpoints::RestoreResult::Applied(o)) => {
                        RewindOutcomeWire::Applied {
                            paths_restored: o.paths_restored,
                            paths_deleted: o.paths_deleted,
                            paths_skipped: o.paths_skipped,
                            dry_run: o.dry_run,
                        }
                    }
                    Ok(zenui_checkpoints::RestoreResult::NeedsConfirmation(report)) => {
                        RewindOutcomeWire::NeedsConfirmation {
                            conflicts: report
                                .conflicts
                                .into_iter()
                                .map(|c| RewindConflictWire {
                                    path: c.path,
                                    session_last_seen_hash: c
                                        .session_last_seen_hash
                                        .map(|h| h.as_str().to_string()),
                                    disk_current_hash: c
                                        .disk_current_hash
                                        .map(|h| h.as_str().to_string()),
                                })
                                .collect(),
                        }
                    }
                    Err(zenui_checkpoints::CheckpointError::NoCheckpoint { .. }) => {
                        RewindOutcomeWire::Unavailable {
                            reason: RewindUnavailableReason::NoCheckpoint,
                        }
                    }
                    Err(e) => {
                        // Actual failure (IO, sqlite, corrupt manifest).
                        // Surface as Error so clients can distinguish
                        // "feature can't run right now" from "rewind is
                        // semantically unavailable".
                        return Some(ServerMessage::Error {
                            message: format!("rewind failed: {e}"),
                        });
                    }
                };
                Some(ServerMessage::RewindFilesResult {
                    session_id,
                    turn_id,
                    outcome,
                })
            }
            ClientMessage::GetCheckpointSettings => {
                Some(ServerMessage::CheckpointSettingsSnapshot {
                    settings: self.current_checkpoint_settings(),
                })
            }
            ClientMessage::SetCheckpointsEnabled { enabled } => {
                self.persistence
                    .set_checkpoints_global_enabled(enabled)
                    .await;
                self.global_checkpoints_enabled
                    .store(enabled, std::sync::atomic::Ordering::Relaxed);
                // Broadcast the new snapshot so every connected client
                // (and every window of the same app) re-renders its
                // settings UI in lockstep without an extra RPC.
                let settings = self.current_checkpoint_settings();
                self.publish(RuntimeEvent::CheckpointEnablementChanged {
                    settings: settings.clone(),
                });
                Some(ServerMessage::CheckpointSettingsSnapshot { settings })
            }
            ClientMessage::CreateProject { path } => {
                match self.persistence.create_project(path).await {
                    Some(project) => {
                        let project_id = project.project_id.clone();
                        self.publish(RuntimeEvent::ProjectCreated {
                            project: project.clone(),
                        });
                        Some(ServerMessage::Ack {
                            message: format!("Project `{project_id}` created."),
                        })
                    }
                    None => Some(ServerMessage::Error {
                        message: "Project creation failed.".to_string(),
                    }),
                }
            }
            ClientMessage::DeleteProject { project_id } => {
                match self.persistence.delete_project(&project_id).await {
                    Some(reassigned_session_ids) => {
                        self.publish(RuntimeEvent::ProjectDeleted {
                            project_id,
                            reassigned_session_ids,
                        });
                        Some(ServerMessage::Ack {
                            message: "Project deleted.".to_string(),
                        })
                    }
                    None => Some(ServerMessage::Error {
                        message: "Delete failed — project not found.".to_string(),
                    }),
                }
            }
            ClientMessage::AssignSessionToProject {
                session_id,
                project_id,
            } => {
                let updated = self
                    .persistence
                    .assign_session_to_project(&session_id, project_id.as_deref())
                    .await;
                if updated {
                    self.publish(RuntimeEvent::SessionProjectAssigned {
                        session_id,
                        project_id,
                    });
                    Some(ServerMessage::Ack {
                        message: "Session assignment updated.".to_string(),
                    })
                } else {
                    Some(ServerMessage::Error {
                        message: "Session not found.".to_string(),
                    })
                }
            }
            ClientMessage::UpdateSessionModel { session_id, model } => {
                if let Some(mut session) = self.persistence.get_session(&session_id).await {
                    session.summary.model = Some(model.clone());
                    self.persistence.upsert_session(session.clone()).await;
                    // Forward the model change to the provider adapter so
                    // any cached bridge process picks up the new model
                    // before the next turn. Errors are logged but not
                    // surfaced — the model is already persisted, so the
                    // worst case is the bridge picks it up on next restart.
                    if let Some(adapter) = self.adapters.get(&session.summary.provider) {
                        if let Err(e) = adapter.update_session_model(&session, model.clone()).await
                        {
                            tracing::warn!("Failed to forward model change to adapter: {e}");
                        }
                    }
                    self.publish(RuntimeEvent::SessionModelUpdated { session_id, model });
                    Some(ServerMessage::Ack {
                        message: "Session model updated.".to_string(),
                    })
                } else {
                    Some(ServerMessage::Error {
                        message: "Session not found.".to_string(),
                    })
                }
            }
            ClientMessage::UpdateSessionProvider {
                session_id,
                provider,
                model,
            } => {
                // Mid-session provider swap. Mirrors UpdateSessionModel
                // but additionally hands the old adapter a chance to
                // drop per-session bridge state and lets the new adapter
                // (re-)initialize from the existing SessionDetail. Each
                // adapter's start_session is the same path used at
                // session create time, so resume semantics are
                // provider-defined; the runtime only guarantees
                // continuity of the displayed turn history. The new
                // provider will start a fresh native conversation —
                // historical turns are NOT replayed (per the
                // execute_turn contract on ProviderAdapter).
                let mut session = match self.persistence.get_session(&session_id).await {
                    Some(s) => s,
                    None => {
                        return Some(ServerMessage::Error {
                            message: "Session not found.".to_string(),
                        });
                    }
                };

                if session.summary.provider == provider {
                    // No-op swap. Forward as a model update if the
                    // caller passed a model, otherwise just ack so the
                    // frontend's optimistic update is consistent.
                    if let Some(m) = model.clone() {
                        session.summary.model = Some(m.clone());
                        self.persistence.upsert_session(session.clone()).await;
                        if let Some(adapter) = self.adapters.get(&session.summary.provider) {
                            if let Err(e) = adapter.update_session_model(&session, m.clone()).await
                            {
                                tracing::warn!(
                                    "Failed to forward model change during noop provider swap: {e}"
                                );
                            }
                        }
                        self.publish(RuntimeEvent::SessionModelUpdated {
                            session_id: session_id.clone(),
                            model: m.clone(),
                        });
                    }
                    self.publish(RuntimeEvent::SessionProviderUpdated {
                        session_id: session_id.clone(),
                        provider,
                        model,
                    });
                    return Some(ServerMessage::Ack {
                        message: "Session provider unchanged.".to_string(),
                    });
                }

                let new_adapter = match self.adapters.get(&provider).cloned() {
                    Some(a) => a,
                    None => {
                        return Some(ServerMessage::Error {
                            message: format!("No adapter registered for {}.", provider.label()),
                        });
                    }
                };

                // Resolve cwd up front so every adapter call below
                // (outgoing adapter's prepare_for_handoff /
                // invalidate_process, incoming adapter's start_session
                // / accept_handoff) sees a consistent SessionDetail.
                // `SessionDetail.cwd` is transient (not persisted —
                // see types.rs `pub cwd: Option<String>`) so the
                // value loaded from the database is always `None`.
                // Adapters like opencode hard-error if cwd is missing
                // rather than silently using the daemon default.
                self.resolve_session_cwd(&mut session).await;

                // Build the transcript handoff from the outgoing
                // adapter, then have it drop any per-session bridge
                // state. Both are best-effort — the swap is already
                // committed by the time the user clicked the chip;
                // we'd rather end up with an empty handoff than
                // refuse to swap.
                let handoff = if let Some(old_adapter) =
                    self.adapters.get(&session.summary.provider).cloned()
                {
                    match old_adapter.prepare_for_handoff(&session).await {
                        Ok(messages) => messages,
                        Err(e) => {
                            tracing::warn!(
                                "prepare_for_handoff failed on outgoing provider {:?}: {e}",
                                session.summary.provider
                            );
                            Vec::new()
                        }
                    }
                } else {
                    Vec::new()
                };
                if let Some(old_adapter) = self.adapters.get(&session.summary.provider).cloned() {
                    if let Err(e) = old_adapter.invalidate_process(&session).await {
                        tracing::warn!(
                            "invalidate_process failed on outgoing provider {:?}: {e}",
                            session.summary.provider
                        );
                    }
                }

                // Resolve the model to persist. Caller-provided model
                // wins; otherwise fall back to the first entry in the
                // new provider's cached catalog (the same fallback the
                // `start_session` UI path uses). Leaving it as None is
                // also fine — the adapter will pick its own default at
                // turn start — but resolving here keeps the toolbar
                // chip readable from the moment the swap lands.
                let resolved_model = match model.clone() {
                    Some(m) => Some(m),
                    None => self
                        .persistence
                        .get_cached_models(provider)
                        .await
                        .and_then(|(_, models)| models.into_iter().next())
                        .map(|m| m.value),
                };

                session.summary.provider = provider;
                session.summary.model = resolved_model.clone();
                // Drop the previous provider's per-session resume key.
                // Each provider mints its own native_thread_id on the
                // next turn; carrying over the old one would cross-
                // contaminate (e.g. a Codex thread id passed to Claude).
                session.provider_state = None;

                match new_adapter.start_session(&session).await {
                    Ok(provider_state) => {
                        session.provider_state = provider_state;
                    }
                    Err(error) => {
                        tracing::error!(
                            ?provider,
                            ?error,
                            "Adapter start_session failed during swap"
                        );
                        return Some(ServerMessage::Error {
                            message: format!("Failed to switch to {}: {}", provider.label(), error),
                        });
                    }
                }

                // Hand the prior transcript to the new adapter. If it
                // returns Ok(true) it consumed the messages natively;
                // otherwise (the default), we stash a textual context
                // block keyed by session id and the next `send_turn`
                // for this session prepends it to the user's input.
                let consumed_natively = match new_adapter.accept_handoff(&session, &handoff).await {
                    Ok(consumed) => consumed,
                    Err(e) => {
                        tracing::warn!(
                            "accept_handoff failed on incoming provider {:?}: {e}",
                            provider
                        );
                        false
                    }
                };
                if !consumed_natively && !handoff.is_empty() {
                    let context_block = render_handoff_context(&handoff);
                    let block_len = context_block.len();
                    if let Ok(mut stash) = self.pending_handoff_context.write() {
                        stash.insert(session_id.clone(), context_block);
                    }
                    tracing::info!(
                        session_id = %session_id,
                        new_provider = ?provider,
                        message_count = handoff.len(),
                        block_len,
                        "Stashed handoff context for next turn (universal text-prepend fallback)"
                    );
                } else {
                    // Defensive: clear any stale stash so the new
                    // provider's first turn doesn't accidentally pick
                    // up a context block from a prior swap.
                    if let Ok(mut stash) = self.pending_handoff_context.write() {
                        stash.remove(&session_id);
                    }
                    tracing::info!(
                        session_id = %session_id,
                        new_provider = ?provider,
                        message_count = handoff.len(),
                        consumed_natively,
                        "No handoff context stashed (consumed natively or empty)"
                    );
                }

                self.persistence.upsert_session(session.clone()).await;
                self.publish(RuntimeEvent::SessionProviderUpdated {
                    session_id: session_id.clone(),
                    provider,
                    model: resolved_model,
                });
                Some(ServerMessage::Ack {
                    message: "Session provider updated.".to_string(),
                })
            }
            ClientMessage::ArchiveSession { session_id } => {
                if self.persistence.archive_session(&session_id).await {
                    // Tear down every scheduled fire path tied to
                    // this session. Three layers, all required:
                    //
                    //   1. Persisted `scheduled_wakeups` /
                    //      `scheduled_crons` rows → flip to
                    //      `cancelled` so a daemon restart doesn't
                    //      rehydrate them. The schema's FK is
                    //      `ON DELETE CASCADE`, but archive only
                    //      moves the session row to a separate
                    //      table — nothing cascades — so without
                    //      this explicit cancel a "close the session
                    //      to stop the cron" attempt is a no-op and
                    //      the cron keeps firing forever.
                    //   2. In-memory scheduler heap entries → the
                    //      task that owns the heap doesn't watch
                    //      session archive events, so we have to
                    //      ask it to cancel each cron_id explicitly.
                    //      Wakeup scheduler has the same shape
                    //      (`cancel_wakeups_for_session` returns the
                    //      ids it cancelled).
                    //   3. In-memory deferred-fires queue → cleared
                    //      so any tick already queued under
                    //      `deferred_fires` for this session can't
                    //      drain at turn-end after the user archived.
                    let cancelled_wakeups = self
                        .persistence
                        .cancel_wakeups_for_session(&session_id)
                        .await;
                    let cancelled_crons =
                        self.persistence.cancel_crons_for_session(&session_id).await;
                    if let Some(scheduler) = self.wakeup_scheduler() {
                        for wid in &cancelled_wakeups {
                            scheduler.cancel(wid);
                        }
                    }
                    if let Some(scheduler) = self.cron_scheduler() {
                        for cid in &cancelled_crons {
                            scheduler.cancel(cid);
                            cron::publish_cron_cancelled(self, &session_id, cid);
                        }
                    }
                    self.clear_deferred_fires_for_session(&session_id).await;
                    self.publish(RuntimeEvent::SessionArchived {
                        session_id: session_id.clone(),
                    });
                    Some(ServerMessage::Ack {
                        message: "Session archived.".to_string(),
                    })
                } else {
                    Some(ServerMessage::Error {
                        message: "Archive failed — session not found.".to_string(),
                    })
                }
            }
            ClientMessage::UnarchiveSession { session_id } => {
                if let Some(session) = self.persistence.unarchive_session(&session_id).await {
                    self.publish(RuntimeEvent::SessionUnarchived {
                        session: session.summary,
                    });
                    Some(ServerMessage::Ack {
                        message: "Session unarchived.".to_string(),
                    })
                } else {
                    Some(ServerMessage::Error {
                        message: "Unarchive failed — session not found.".to_string(),
                    })
                }
            }
            ClientMessage::ListArchivedSessions => {
                let sessions = self.persistence.list_archived_session_summaries().await;
                Some(ServerMessage::ArchivedSessionsList { sessions })
            }

            // Goal-tracking is half-wired today (codex adapter emits
            // `ThreadGoalUpdated`/`ThreadGoalCleared`; ClientMessage
            // exposes Set/Clear; runtime-core hasn't picked which
            // adapter call to forward through yet). Drop with a debug
            // log so the build passes; replace with the actual
            // dispatch once the runtime side of the feature lands.
            other @ (ClientMessage::SetGoal { .. } | ClientMessage::ClearGoal { .. }) => {
                tracing::debug!(
                    ?other,
                    "goal-tracking client message arrived before runtime wiring; ignoring"
                );
                None
            }
        }
    }

    async fn answer_permission(
        &self,
        session_id: &str,
        request_id: &str,
        decision: PermissionDecision,
        mode_override: Option<PermissionMode>,
        deny_reason: Option<String>,
    ) {
        // Update the live-mode tracker BEFORE we forward to the sink.
        // The sink wakes the adapter's pending canUseTool promise,
        // which may resolve quickly enough for the SDK to issue a
        // subsequent tool call that re-enters the drain loop — if
        // the safety net is still reading the stale turn-start mode,
        // that tool call would get prompted instead of auto-allowed.
        // Updating first makes the mode change visible to the drain
        // loop by the time it matters.
        if let Some(mode) = mode_override {
            if let Ok(mut live) = self.in_flight_permission_mode.write() {
                live.insert(session_id.to_string(), mode);
            }
        }
        let sink = self.active_sinks.lock().await.get(session_id).cloned();
        if let Some(sink) = sink {
            tracing::info!(
                session_id,
                request_id,
                ?decision,
                has_mode_override = mode_override.is_some(),
                has_deny_reason = deny_reason.is_some(),
                "runtime-core routing answer_permission to sink"
            );
            sink.resolve_permission_full(request_id, decision, mode_override, deny_reason)
                .await;
        } else {
            tracing::warn!(
                session_id,
                request_id,
                "no active sink for permission answer"
            );
        }
    }

    async fn answer_question(
        &self,
        session_id: &str,
        request_id: &str,
        answers: Vec<UserInputAnswer>,
    ) {
        let sink = self.active_sinks.lock().await.get(session_id).cloned();
        if let Some(sink) = sink {
            sink.resolve_question(request_id, answers).await;
        } else {
            tracing::warn!(session_id, request_id, "no active sink for question answer");
        }
    }

    async fn cancel_question(&self, session_id: &str, request_id: &str) {
        let sink = self.active_sinks.lock().await.get(session_id).cloned();
        if let Some(sink) = sink {
            sink.cancel_question(request_id).await;
        } else {
            tracing::warn!(
                session_id,
                request_id,
                "no active sink for question cancellation"
            );
        }
    }

    async fn accept_plan(&self, session_id: String, plan_id: String) -> Result<String, String> {
        let mut session = self
            .persistence
            .get_session(&session_id)
            .await
            .ok_or_else(|| format!("Unknown session `{session_id}`."))?;

        let plan_raw = {
            let mut found = None;
            for turn in session.turns.iter_mut().rev() {
                if let Some(plan) = turn.plan.as_mut() {
                    if plan.plan_id == plan_id {
                        plan.status = PlanStatus::Accepted;
                        found = Some(plan.raw.clone());
                        break;
                    }
                }
            }
            found.ok_or_else(|| format!("Unknown plan `{plan_id}`."))?
        };
        self.persistence.upsert_session(session.clone()).await;

        let follow_up = format!("Proceed with the plan above.\n\nPlan:\n{plan_raw}");
        self.send_turn(
            session_id,
            follow_up,
            Vec::new(),
            PermissionMode::AcceptEdits,
            None,
            None,
            // The user clicked "Accept plan" in the UI — treat the
            // synthetic follow-up as user-authored so it renders as a
            // normal user bubble (no chip).
            TurnSource::User,
        )
        .await
    }

    async fn reject_plan(&self, session_id: String, plan_id: String) -> Result<String, String> {
        let mut session = self
            .persistence
            .get_session(&session_id)
            .await
            .ok_or_else(|| format!("Unknown session `{session_id}`."))?;

        for turn in session.turns.iter_mut().rev() {
            if let Some(plan) = turn.plan.as_mut() {
                if plan.plan_id == plan_id {
                    plan.status = PlanStatus::Rejected;
                    self.persistence.upsert_session(session.clone()).await;
                    return Ok("Plan rejected.".to_string());
                }
            }
        }
        Err(format!("Unknown plan `{plan_id}`."))
    }

    /// Drain (and remove) any pending transcript-handoff context for
    /// `session_id`. Returns `Some(context_block)` exactly once after
    /// a swap; subsequent calls return `None` until the next swap.
    /// `send_turn` uses this to prepend prior-conversation context to
    /// the user's first input on the new provider.
    fn take_pending_handoff_context(&self, session_id: &str) -> Option<String> {
        let mut stash = self.pending_handoff_context.write().ok()?;
        stash.remove(session_id)
    }

    async fn resolve_session_cwd(&self, session: &mut SessionDetail) {
        if let Some(ref project_id) = session.summary.project_id {
            if let Some(project) = self.persistence.get_project(project_id).await {
                if let Some(path) = project.path {
                    tracing::info!(
                        session_id = %session.summary.session_id,
                        project_id = %project_id,
                        cwd = %path,
                        "session cwd resolved from project.path"
                    );
                    session.cwd = Some(path);
                    return;
                }
            }
        }
        // No project_id (or the project lookup / path was empty).
        // Fall back to the per-daemon threads dir. Logged at info
        // so the daemon log carries an unambiguous breadcrumb when
        // an adapter later complains about cwd resolution.
        tracing::info!(
            session_id = %session.summary.session_id,
            project_id = ?session.summary.project_id,
            cwd = %self.default_threads_dir,
            "session cwd resolved to default_threads_dir (no project bound)"
        );
        session.cwd = Some(self.default_threads_dir.clone());
    }

    async fn start_session(
        &self,
        provider: ProviderKind,
        model: Option<String>,
        project_id: Option<String>,
    ) -> Result<SessionDetail, String> {
        tracing::info!(?provider, "Looking up adapter for provider");
        let available: Vec<_> = self.adapters.keys().map(|k| k.label()).collect();
        tracing::debug!(?available, "Available adapters");

        let adapter = self
            .adapters
            .get(&provider)
            .ok_or_else(|| {
                tracing::error!(?provider, ?available, "Adapter not found for provider");
                format!("No adapter registered for {}.", provider.label())
            })?
            .clone();

        let mut session = self
            .orchestration
            .create_session(provider, model, project_id);
        tracing::info!("Session created in orchestration, calling adapter.start_session");
        self.resolve_session_cwd(&mut session).await;

        match adapter.start_session(&session).await {
            Ok(provider_state) => {
                tracing::info!("Adapter start_session succeeded");
                session.provider_state = provider_state;
            }
            Err(error) => {
                tracing::error!(?error, "Adapter start_session failed");
                return Err(format!(
                    "Failed to start {} session: {}",
                    provider.label(),
                    error
                ));
            }
        }

        self.persistence.upsert_session(session.clone()).await;
        self.publish(RuntimeEvent::SessionStarted {
            session: session.summary.clone(),
        });
        Ok(session)
    }

    pub(crate) async fn send_turn(
        &self,
        session_id: String,
        input: String,
        images: Vec<ImageAttachment>,
        permission_mode: PermissionMode,
        reasoning_effort: Option<ReasoningEffort>,
        thinking_mode: Option<ThinkingMode>,
        source: TurnSource,
    ) -> Result<String, String> {
        let trimmed = input.trim().to_string();
        if trimmed.is_empty() && images.is_empty() {
            return Err("Turn input cannot be empty.".to_string());
        }

        // Universal handoff fallback: if the user just swapped this
        // session onto a different provider and the incoming adapter
        // didn't natively replay the prior transcript (the default —
        // see `accept_handoff` in provider-api), the model needs an
        // `[Earlier conversation: …]` block prepended to *its view* of
        // the first turn so it has context for the reply. We feed
        // that prefix to the adapter's `UserInput.text` below, but
        // keep the persisted `turn.input` (the user-visible string in
        // the transcript) free of the synthetic block — what the
        // user typed is what they see. One-shot per swap; the next
        // turn runs without any prefix.
        let handoff_prefix = self.take_pending_handoff_context(&session_id);

        let mut session = self
            .persistence
            .get_session(&session_id)
            .await
            .ok_or_else(|| format!("Unknown session `{session_id}`."))?;
        if let Some(ref prefix) = handoff_prefix {
            tracing::info!(
                session_id = %session_id,
                provider = ?session.summary.provider,
                prefix_len = prefix.len(),
                "Prepending handoff context to adapter input for first turn after provider swap"
            );
        }
        // Drop any stale interrupt flag for this session before the new
        // turn begins. A prior turn that errored out via `?` before the
        // drain loop could leave a set flag behind; without this clear,
        // the next turn's exit path would wrongly finalise as Interrupted.
        self.interrupted_sessions.lock().await.remove(&session_id);
        // Seed the live-mode tracker. Any mid-turn override via
        // `answer_permission` or `UpdatePermissionMode` mutates this
        // entry so the drain loop's bypass safety net reads the
        // current effective mode, not the frozen turn-start one.
        // The RAII guard below removes the entry on every exit path
        // (normal return, early `?`, panic) so it can't leak.
        if let Ok(mut live) = self.in_flight_permission_mode.write() {
            live.insert(session_id.clone(), permission_mode);
        }
        let _in_flight_mode_guard = InFlightPermissionModeGuard {
            map: self.in_flight_permission_mode.clone(),
            session_id: session_id.clone(),
        };
        // Runtime enablement gate. Reject before we touch orchestration
        // so a disabled provider can't start a turn mid-stream. Previous
        // turns on this session stay visible (read-only) — that's the
        // "badge + history preserved" contract from Phase 5.
        if !self.is_provider_enabled(session.summary.provider) {
            return Err(format!(
                "{} is disabled. Re-enable it in Settings to send new messages.",
                session.summary.provider.label()
            ));
        }
        self.resolve_session_cwd(&mut session).await;
        let adapter = self
            .adapters
            .get(&session.summary.provider)
            .ok_or_else(|| {
                format!(
                    "No adapter registered for {}.",
                    session.summary.provider.label()
                )
            })?
            .clone();

        let mut turn = self.orchestration.start_turn(
            &mut session,
            trimmed.clone(),
            Some(permission_mode),
            reasoning_effort,
            source,
        );

        // Persist any pasted images to disk before the adapter runs.
        // The bytes are written under <data_dir>/attachments/<uuid>.<ext>
        // and a row goes into the turn_attachments table, so on replay
        // the frontend renders a chip pointing at the persisted file.
        // The raw `images` Vec is still passed to the adapter below
        // (we don't re-read from disk for the live send) so multimodal
        // providers see the bytes immediately.
        let mut persisted_attachments = Vec::with_capacity(images.len());
        for img in &images {
            match self
                .persistence
                .write_attachment(
                    &session.summary.session_id,
                    &turn.turn_id,
                    &img.media_type,
                    img.name.as_deref(),
                    &img.data_base64,
                )
                .await
            {
                Ok(att) => persisted_attachments.push(att),
                Err(e) => {
                    tracing::warn!(
                        session_id = %session.summary.session_id,
                        turn_id = %turn.turn_id,
                        error = %e,
                        "failed to persist pasted image; turn will run without it on disk"
                    );
                }
            }
        }
        // Stamp the persisted refs onto both the local turn copy and
        // the session.turns entry orchestration just appended, so
        // every downstream consumer (TurnStarted event, in-flight
        // snapshot, final upsert) sees them.
        turn.input_attachments = persisted_attachments.clone();
        if let Some(stored) = session.turns.iter_mut().find(|t| t.turn_id == turn.turn_id) {
            stored.input_attachments = persisted_attachments;
        }

        self.persistence.upsert_session(session.clone()).await;
        self.publish(RuntimeEvent::TurnStarted {
            session_id: session.summary.session_id.clone(),
            turn: turn.clone(),
        });

        // RAII lifecycle counter: increments daemon's in_flight_turns here,
        // decrements unconditionally on any exit (return, ?, panic). Keeps the
        // daemon from auto-shutting-down while a turn is actually running.
        let _turn_guard = TurnCounterGuard::new(
            self.turn_observer.clone(),
            session.summary.session_id.clone(),
        );

        // Set up streaming channel: adapter pushes events, we forward them.
        let (event_tx, mut event_rx) = tokio::sync::mpsc::channel::<ProviderTurnEvent>(64);
        // Look up (or lazily create) this session's persistent permission
        // policy so AllowAlways/DenyAlways decisions from prior turns
        // short-circuit subsequent prompts in the same session.
        let session_policy = {
            let mut guard = self.session_policies.lock().await;
            guard
                .entry(session.summary.session_id.clone())
                .or_insert_with(|| Arc::new(Mutex::new(HashMap::new())))
                .clone()
        };
        let sink = TurnEventSink::with_policy(event_tx, session_policy);

        // Register the sink so AnswerPermission/AnswerQuestion can route to it.
        {
            let mut guard = self.active_sinks.lock().await;
            guard.insert(session.summary.session_id.clone(), sink.clone());
        }

        // Spawn the adapter call so it runs concurrently with our event drain loop.
        let adapter_clone = adapter.clone();
        let session_clone = session.clone();
        // Adapter sees the handoff-prefixed text iff a swap happened
        // since the last turn (see the `take_pending_handoff_context`
        // call above). The persisted `turn.input` was captured from
        // `trimmed` upstream and is unaffected, so the rendered
        // transcript stays clean.
        let adapter_text = match &handoff_prefix {
            Some(prefix) => format!("{prefix}{trimmed}"),
            None => trimmed.clone(),
        };
        let user_input = UserInput {
            text: adapter_text,
            images,
        };
        let adapter_sink = sink.clone();
        let active_sinks_for_cleanup = self.active_sinks.clone();
        let sid_for_cleanup = session.summary.session_id.clone();
        let adapter_fut = tokio::spawn(async move {
            let result = adapter_clone
                .execute_turn(
                    &session_clone,
                    &user_input,
                    permission_mode,
                    reasoning_effort,
                    thinking_mode,
                    adapter_sink,
                )
                .await;
            // Drop the sink clone held in `active_sinks` from inside the task so
            // the mpsc channel closes as soon as this task finishes (the task's
            // own `adapter_sink` goes out of scope at return). Without this,
            // the `event_rx.recv()` drain loop would wait forever on the
            // lingering `active_sinks` clone.
            active_sinks_for_cleanup
                .lock()
                .await
                .remove(&sid_for_cleanup);
            result
        });
        // Drop our local sink reference so the channel closes once the adapter task exits.
        drop(sink);

        // Drain streaming events, broadcasting each to websocket clients and accumulating
        // structured records onto the running turn.
        let mut accumulated = String::new();
        let mut reasoning = String::new();
        let mut tool_calls: Vec<ToolCall> = Vec::new();
        let mut file_changes: Vec<FileChangeRecord> = Vec::new();
        let mut subagents: Vec<SubagentRecord> = Vec::new();
        let mut plan: Option<PlanRecord> = None;
        let mut usage: Option<TokenUsage> = None;
        // Ordered content stream — text, reasoning, and tool-call positions
        // captured in the exact order events arrived. Adjacent text or
        // reasoning deltas coalesce into the trailing block; a tool call
        // closes any open run and records its position so the UI can
        // render interleaved "text → tool → text → tool" turns faithfully.
        let mut blocks: Vec<ContentBlock> = Vec::new();
        let sid = session.summary.session_id.clone();
        let tid = turn.turn_id.clone();
        // Seed the in-flight snapshot with the freshly-started turn so any
        // lag-recovery query before the first event still returns something
        // sensible (the running turn with empty content).
        write_in_flight_snapshot(
            &self.in_flight_turns,
            &sid,
            &turn,
            &accumulated,
            &reasoning,
            &tool_calls,
            &file_changes,
            &subagents,
            &plan,
            &blocks,
            &usage,
        );

        while let Some(ev) = event_rx.recv().await {
            match ev {
                ProviderTurnEvent::AssistantTextDelta { delta } => {
                    accumulated.push_str(&delta);
                    match blocks.last_mut() {
                        Some(ContentBlock::Text { text }) => text.push_str(&delta),
                        _ => blocks.push(ContentBlock::Text {
                            text: delta.clone(),
                        }),
                    }
                    self.publish(RuntimeEvent::ContentDelta {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        delta,
                        accumulated_output: accumulated.clone(),
                    });
                }
                ProviderTurnEvent::ReasoningDelta { delta } => {
                    reasoning.push_str(&delta);
                    match blocks.last_mut() {
                        Some(ContentBlock::Reasoning { text }) => text.push_str(&delta),
                        _ => blocks.push(ContentBlock::Reasoning {
                            text: delta.clone(),
                        }),
                    }
                    self.publish(RuntimeEvent::ReasoningDelta {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        delta,
                    });
                }
                ProviderTurnEvent::ToolCallStarted {
                    call_id,
                    name,
                    args,
                    parent_call_id,
                    is_background,
                } => {
                    let started_at = chrono::Utc::now().to_rfc3339();
                    tool_calls.push(ToolCall {
                        call_id: call_id.clone(),
                        name: name.clone(),
                        args: args.clone(),
                        output: None,
                        error: None,
                        status: ToolCallStatus::Pending,
                        parent_call_id: parent_call_id.clone(),
                        // Stamp the issue time so the frontend can
                        // render a live elapsed counter. We do it
                        // cross-provider so even adapters that
                        // haven't opted into the `tool_progress`
                        // feature flag get a reasonable "Bash ·
                        // 12s" if the UI ever unhides the timer.
                        started_at: Some(started_at.clone()),
                        // Heartbeat tracker. None on creation; gets
                        // stamped by ProviderTurnEvent::ToolProgress
                        // events for providers that opt into
                        // `ProviderFeatures.tool_progress`. The
                        // frontend's stalled-tool pip compares this
                        // against wall time (≈30s threshold) while
                        // the call is still pending.
                        last_progress_at: None,
                        is_background,
                        // bash_id is unknown at start time — it
                        // arrives on `BackgroundBashRegistered` once
                        // the SDK acks the originating Bash call.
                        bash_id: None,
                        latest_bash_output: None,
                    });
                    blocks.push(ContentBlock::ToolCall {
                        call_id: call_id.clone(),
                    });
                    // Observe Claude Code's native `ScheduleWakeup`
                    // tool call: the model emits it, the harness inside
                    // the CLI schedules its own timer — but that timer
                    // dies when `ProcessCache` reaps the bridge ~2 min
                    // later. We persist the observation so our own
                    // scheduler (which survives bridge reaps) owns the
                    // fire path. See `wakeup.rs` for the full flow.
                    if name == "ScheduleWakeup" {
                        if let Some(rc) = self.self_arc() {
                            rc.observe_schedule_wakeup_tool_call(&sid, &tid, &args);
                        }
                    }
                    // Sibling observation for `/loop <interval>` and
                    // `/schedule` — Claude Code emits `CronCreate` /
                    // `CronDelete` and we own the recurring fire path
                    // so it survives bridge reaps. `CronList` is read-
                    // only and answered from Claude Code's own state;
                    // not observed here.
                    if name == "CronCreate" {
                        if let Some(rc) = self.self_arc() {
                            rc.observe_cron_create_tool_call(&sid, &tid, &args);
                        }
                    }
                    if name == "CronDelete" {
                        if let Some(rc) = self.self_arc() {
                            rc.observe_cron_delete_tool_call(&sid, &args);
                        }
                    }
                    self.publish(RuntimeEvent::ToolCallStarted {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        call_id: call_id.clone(),
                        name,
                        args: args.clone(),
                        parent_call_id,
                        is_background,
                    });
                    if is_background {
                        // Derived projection for the background-tasks
                        // panel. Source of truth stays on `ToolCall`
                        // we just pushed; this event is purely a
                        // convenience for the panel reducer.
                        self.publish(RuntimeEvent::BackgroundTaskUpdated {
                            session_id: sid.clone(),
                            turn_id: tid.clone(),
                            task: BackgroundTaskSnapshot {
                                call_id,
                                bash_id: None,
                                command_excerpt: bg_command_excerpt(&args),
                                started_at,
                                status: BackgroundTaskStatus::Pending,
                                latest_output: None,
                            },
                        });
                    }
                }
                ProviderTurnEvent::ToolCallCompleted {
                    call_id,
                    output,
                    error,
                } => {
                    if let Some(tc) = tool_calls.iter_mut().find(|tc| tc.call_id == call_id) {
                        tc.output = Some(output.clone());
                        tc.error = error.clone();
                        tc.status = if error.is_some() {
                            ToolCallStatus::Failed
                        } else {
                            ToolCallStatus::Completed
                        };
                        // Important: do NOT transition the panel row
                        // here for background-Bash invocations. The
                        // SDK resolves the originating `Bash` tool the
                        // moment the shell is *started* (the result
                        // text is the shell id, not the shell exit) —
                        // the actual shell keeps running and may live
                        // for many turns. The chat-side ToolCall is
                        // legitimately Completed (its invocation
                        // wrapper finished, matching Claude Code's
                        // chat card behavior); the panel row stays
                        // `Running` until either:
                        //   - a `BashOutput` reports a non-running
                        //     SDK status (handled in the
                        //     `BackgroundBashOutput` arm),
                        //   - or `KillShell` lands (handled in the
                        //     `BackgroundBashKilled` arm).
                        // If `error` was set on the *invocation*
                        // itself (e.g. invalid command), the row
                        // never reached Running, so we mark it Failed
                        // explicitly rather than leaving it stuck on
                        // Pending.
                        if tc.is_background && error.is_some() {
                            let snapshot = BackgroundTaskSnapshot {
                                call_id: tc.call_id.clone(),
                                bash_id: tc.bash_id.clone(),
                                command_excerpt: bg_command_excerpt(&tc.args),
                                started_at: tc
                                    .started_at
                                    .clone()
                                    .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
                                status: BackgroundTaskStatus::Failed,
                                latest_output: tc.latest_bash_output.clone(),
                            };
                            self.publish(RuntimeEvent::ToolCallCompleted {
                                session_id: sid.clone(),
                                turn_id: tid.clone(),
                                call_id,
                                output,
                                error,
                            });
                            self.publish(RuntimeEvent::BackgroundTaskUpdated {
                                session_id: sid.clone(),
                                turn_id: tid.clone(),
                                task: snapshot,
                            });
                            continue;
                        }
                    }
                    self.publish(RuntimeEvent::ToolCallCompleted {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        call_id,
                        output,
                        error,
                    });
                }
                ProviderTurnEvent::BackgroundBashRegistered { call_id, bash_id } => {
                    let mut snapshot: Option<BackgroundTaskSnapshot> = None;
                    if let Some(tc) = tool_calls.iter_mut().find(|tc| tc.call_id == call_id) {
                        // `bash_id` is `Some` when the bridge could
                        // parse the SDK's shell id, `None` when it
                        // couldn't. Either way the SDK has
                        // acknowledged the call so the row leaves
                        // Pending — the kill button just won't be
                        // wireable for the no-bash_id row.
                        if let Some(ref bid) = bash_id {
                            tc.bash_id = Some(bid.clone());
                        }
                        snapshot = Some(BackgroundTaskSnapshot {
                            call_id: tc.call_id.clone(),
                            bash_id: bash_id.clone(),
                            command_excerpt: bg_command_excerpt(&tc.args),
                            started_at: tc
                                .started_at
                                .clone()
                                .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
                            status: BackgroundTaskStatus::Running,
                            latest_output: tc.latest_bash_output.clone(),
                        });
                    } else {
                        tracing::warn!(
                            session_id = %sid,
                            turn_id = %tid,
                            call_id,
                            "BackgroundBashRegistered for unknown call_id — bridge raced ahead of ToolCallStarted?"
                        );
                    }
                    if let Some(task) = snapshot {
                        self.publish(RuntimeEvent::BackgroundTaskUpdated {
                            session_id: sid.clone(),
                            turn_id: tid.clone(),
                            task,
                        });
                    }
                }
                ProviderTurnEvent::BackgroundBashOutput {
                    call_id,
                    bash_id: _,
                    output,
                    error,
                    shell_status,
                } => {
                    let snapshot_payload = BashOutputSnapshot {
                        output,
                        received_at: chrono::Utc::now().to_rfc3339(),
                        error: error.clone(),
                    };
                    // Map the bridge-parsed shell status into the
                    // panel row's terminal state. An invocation-level
                    // BashOutput error overrides the parsed status —
                    // if the SDK said the call itself errored, the
                    // shell is in an unknown state and we surface
                    // that as Failed.
                    let row_status = if error.is_some() {
                        BackgroundTaskStatus::Failed
                    } else {
                        match shell_status {
                            BackgroundShellStatus::Running => BackgroundTaskStatus::Running,
                            BackgroundShellStatus::Completed => BackgroundTaskStatus::Completed,
                            BackgroundShellStatus::Failed => BackgroundTaskStatus::Failed,
                            BackgroundShellStatus::Killed => BackgroundTaskStatus::Killed,
                        }
                    };
                    let mut snapshot: Option<BackgroundTaskSnapshot> = None;
                    if let Some(tc) = tool_calls.iter_mut().find(|tc| tc.call_id == call_id) {
                        tc.latest_bash_output = Some(snapshot_payload.clone());
                        snapshot = Some(BackgroundTaskSnapshot {
                            call_id: tc.call_id.clone(),
                            bash_id: tc.bash_id.clone(),
                            command_excerpt: bg_command_excerpt(&tc.args),
                            started_at: tc
                                .started_at
                                .clone()
                                .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
                            status: row_status,
                            latest_output: Some(snapshot_payload),
                        });
                    }
                    if let Some(task) = snapshot {
                        self.publish(RuntimeEvent::BackgroundTaskUpdated {
                            session_id: sid.clone(),
                            turn_id: tid.clone(),
                            task,
                        });
                    }
                }
                ProviderTurnEvent::BackgroundBashKilled {
                    call_id,
                    bash_id: _,
                    output,
                    error,
                } => {
                    let snapshot_payload = BashOutputSnapshot {
                        output,
                        received_at: chrono::Utc::now().to_rfc3339(),
                        error: error.clone(),
                    };
                    let mut snapshot: Option<BackgroundTaskSnapshot> = None;
                    if let Some(tc) = tool_calls.iter_mut().find(|tc| tc.call_id == call_id) {
                        tc.latest_bash_output = Some(snapshot_payload.clone());
                        // Mark the originating ToolCall as completed
                        // too — the SDK won't deliver another
                        // tool_result for the originating Bash once
                        // it's killed. Without this the chat-side
                        // Bash card stays "pending" forever.
                        tc.status = ToolCallStatus::Completed;
                        snapshot = Some(BackgroundTaskSnapshot {
                            call_id: tc.call_id.clone(),
                            bash_id: tc.bash_id.clone(),
                            command_excerpt: bg_command_excerpt(&tc.args),
                            started_at: tc
                                .started_at
                                .clone()
                                .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
                            status: BackgroundTaskStatus::Killed,
                            latest_output: Some(snapshot_payload),
                        });
                    }
                    if let Some(task) = snapshot {
                        self.publish(RuntimeEvent::BackgroundTaskUpdated {
                            session_id: sid.clone(),
                            turn_id: tid.clone(),
                            task,
                        });
                    }
                }
                ProviderTurnEvent::ToolProgress {
                    call_id,
                    tool_name,
                    parent_call_id,
                    occurred_at,
                } => {
                    // Stamp `last_progress_at` on the matching live
                    // ToolCall so a mid-turn persistence write (or a
                    // session reload) preserves the heartbeat the
                    // frontend's stalled-tool pip is comparing
                    // against. Silently ignore heartbeats whose
                    // call_id we don't recognise — it usually means
                    // the heartbeat raced ahead of ToolCallStarted
                    // by a few ms; the next heartbeat will land on a
                    // resolved ToolCall and the pip catches up.
                    if let Some(tc) = tool_calls.iter_mut().find(|tc| tc.call_id == call_id) {
                        tc.last_progress_at = Some(occurred_at.clone());
                    }
                    self.publish(RuntimeEvent::ToolProgress {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        call_id,
                        tool_name,
                        parent_call_id,
                        occurred_at,
                    });
                }
                ProviderTurnEvent::Info { message } => {
                    self.publish(RuntimeEvent::Info { message });
                }
                ProviderTurnEvent::PermissionRequest {
                    request_id,
                    tool_name,
                    input,
                    suggested_decision,
                } => {
                    // Bypass-mode safety net. The user explicitly
                    // opted out of permission prompting by selecting
                    // Bypass Permissions. Primary fix lives at each
                    // adapter's emission site (e.g. the Claude SDK
                    // bridge short-circuits inside canUseTool before
                    // ever emitting), but this cross-provider net
                    // catches any permission request that still
                    // slips through — CLI-backed adapters whose
                    // upstream binary forwards prompts in danger-
                    // mode, future adapters that don't know about
                    // bypass yet, or a stale bridge build on
                    // someone's disk. Auto-answer Allow on the sink
                    // and skip the publish so no dialog reaches the
                    // UI.
                    //
                    // Read the LIVE mode, not the turn-start
                    // parameter. If the user just approved an
                    // ExitPlanMode → Bypass, `answer_permission`
                    // already flipped the live-mode entry; the
                    // local `permission_mode` captured at
                    // `send_turn` entry is stale and would fall
                    // through to the publish path, re-prompting
                    // for the first post-plan tool call.
                    let effective_mode = self
                        .in_flight_permission_mode
                        .read()
                        .ok()
                        .and_then(|live| live.get(&sid).copied())
                        .unwrap_or(permission_mode);
                    if effective_mode == PermissionMode::Bypass {
                        let sink = self.active_sinks.lock().await.get(&sid).cloned();
                        if let Some(sink) = sink {
                            sink.resolve_permission(&request_id, PermissionDecision::Allow)
                                .await;
                        } else {
                            tracing::warn!(
                                session_id = %sid,
                                request_id,
                                "bypass safety net: no active sink to auto-allow"
                            );
                        }
                    } else {
                        self.publish(RuntimeEvent::PermissionRequested {
                            session_id: sid.clone(),
                            turn_id: tid.clone(),
                            request_id,
                            tool_name,
                            input,
                            suggested: suggested_decision,
                        });
                    }
                }
                ProviderTurnEvent::UserQuestion {
                    request_id,
                    questions,
                } => {
                    self.publish(RuntimeEvent::UserQuestionAsked {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        request_id,
                        questions,
                    });
                }
                ProviderTurnEvent::FileChange {
                    call_id,
                    path,
                    operation,
                    before,
                    after,
                } => {
                    file_changes.push(FileChangeRecord {
                        call_id: call_id.clone(),
                        path: path.clone(),
                        operation,
                        before: before.clone(),
                        after: after.clone(),
                    });
                    self.publish(RuntimeEvent::FileChanged {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        call_id,
                        path,
                        operation,
                        before,
                        after,
                    });
                }
                ProviderTurnEvent::SubagentStarted {
                    parent_call_id,
                    agent_id,
                    agent_type,
                    prompt,
                    model,
                } => {
                    subagents.push(SubagentRecord {
                        agent_id: agent_id.clone(),
                        parent_call_id: parent_call_id.clone(),
                        agent_type: agent_type.clone(),
                        prompt: prompt.clone(),
                        model: model.clone(),
                        events: Vec::new(),
                        output: None,
                        error: None,
                        status: SubagentStatus::Running,
                    });
                    self.publish(RuntimeEvent::SubagentStarted {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        parent_call_id,
                        agent_id,
                        agent_type,
                        prompt,
                        model,
                    });
                }
                ProviderTurnEvent::SubagentEvent { agent_id, event } => {
                    if let Some(rec) = subagents.iter_mut().find(|r| r.agent_id == agent_id) {
                        rec.events.push(event.clone());
                    }
                    self.publish(RuntimeEvent::SubagentEvent {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        agent_id,
                        event,
                    });
                }
                ProviderTurnEvent::SubagentCompleted {
                    agent_id,
                    output,
                    error,
                } => {
                    if let Some(rec) = subagents.iter_mut().find(|r| r.agent_id == agent_id) {
                        rec.output = Some(output.clone());
                        rec.error = error.clone();
                        rec.status = if error.is_some() {
                            SubagentStatus::Failed
                        } else {
                            SubagentStatus::Completed
                        };
                    }
                    self.publish(RuntimeEvent::SubagentCompleted {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        agent_id,
                        output,
                        error,
                    });
                }
                ProviderTurnEvent::SubagentModelObserved { agent_id, model } => {
                    // The observed (SDK-resolved) model is stronger
                    // than the planned catalog value, so always
                    // overwrite when this event fires.
                    if let Some(rec) = subagents.iter_mut().find(|r| r.agent_id == agent_id) {
                        rec.model = Some(model.clone());
                    }
                    self.publish(RuntimeEvent::SubagentModelObserved {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        agent_id,
                        model,
                    });
                }
                ProviderTurnEvent::TurnUsage { usage: u } => {
                    // Stash on the per-turn local so the final TurnRecord
                    // merges it on completion (see merge site below where
                    // `t.usage = usage;` is assigned before TurnCompleted).
                    usage = Some(u.clone());
                    // Broadcast incremental usage so clients rendering a
                    // live context indicator can update mid-turn rather
                    // than waiting for TurnCompleted. The provider bridge
                    // emits `turn_usage` per API call — for a long tool
                    // loop that's the difference between a frozen
                    // numerator and one that updates as the SDK works.
                    self.publish(RuntimeEvent::TurnUsageUpdated {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        usage: u,
                    });
                }
                ProviderTurnEvent::RateLimitUpdated { info } => {
                    // Rate limits are account-wide, not per-turn, so
                    // we just forward them to the runtime event
                    // stream without touching any turn-local state.
                    self.publish(RuntimeEvent::RateLimitUpdated { info });
                }
                ProviderTurnEvent::ModelResolved { model: resolved } => {
                    // The provider told us which model it actually ran
                    // this turn on. If that differs from what's stored
                    // on the session (typically because the user or the
                    // default-settings picked an alias like `sonnet`
                    // and the SDK resolved it to a pinned
                    // `claude-sonnet-4-5-<date>` id), upgrade
                    // `session.summary.model` and persist. The model-
                    // selector dropdown matches against the pinned id
                    // from the provider's `models` list, so without
                    // this the dropdown never highlights the active
                    // entry for alias-backed sessions.
                    //
                    // Guarded so a turn running on an already-pinned
                    // model doesn't write the same value back and
                    // churn persistence.
                    if session.summary.model.as_deref() != Some(resolved.as_str()) {
                        session.summary.model = Some(resolved.clone());
                        self.persistence.upsert_session(session.clone()).await;
                        self.publish(RuntimeEvent::SessionModelUpdated {
                            session_id: sid.clone(),
                            model: resolved,
                        });
                    }
                }
                ProviderTurnEvent::PlanProposed {
                    plan_id,
                    title,
                    steps,
                    raw,
                } => {
                    plan = Some(PlanRecord {
                        plan_id: plan_id.clone(),
                        title: title.clone(),
                        steps: steps.clone(),
                        raw: raw.clone(),
                        status: PlanStatus::Proposed,
                    });
                    self.publish(RuntimeEvent::PlanProposed {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        plan_id,
                        title,
                        steps,
                        raw,
                    });
                }
                ProviderTurnEvent::CompactBoundary {
                    trigger,
                    pre_tokens,
                    post_tokens,
                    duration_ms,
                } => {
                    // Merge into the last Compact block if it's still
                    // waiting on metrics (summary arrived first);
                    // otherwise append a new one. Don't re-use a
                    // completed Compact block — two compactions in
                    // one turn (rare but possible on very long turns)
                    // must show as two separate blocks.
                    let merged_into_existing = match blocks.last_mut() {
                        Some(ContentBlock::Compact {
                            trigger: t,
                            pre_tokens: pt,
                            post_tokens: po,
                            duration_ms: dm,
                            summary: _,
                        }) if pt.is_none() && po.is_none() && dm.is_none() => {
                            *t = trigger;
                            *pt = pre_tokens;
                            *po = post_tokens;
                            *dm = duration_ms;
                            true
                        }
                        _ => false,
                    };
                    if !merged_into_existing {
                        blocks.push(ContentBlock::Compact {
                            trigger,
                            pre_tokens,
                            post_tokens,
                            duration_ms,
                            summary: None,
                        });
                    }
                    // Pull the merged state back out so the live event
                    // carries whatever the block now holds (summary
                    // may already be present if it arrived first).
                    let (summary_now, trigger_now) = match blocks.last() {
                        Some(ContentBlock::Compact {
                            summary, trigger, ..
                        }) => (summary.clone(), *trigger),
                        _ => (None, trigger),
                    };
                    self.publish(RuntimeEvent::CompactUpdated {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        trigger: trigger_now,
                        pre_tokens,
                        post_tokens,
                        duration_ms,
                        summary: summary_now,
                    });
                }
                ProviderTurnEvent::CompactSummary { trigger, summary } => {
                    let merged_into_existing = match blocks.last_mut() {
                        Some(ContentBlock::Compact {
                            summary: s,
                            trigger: t,
                            ..
                        }) if s.is_none() => {
                            *s = Some(summary.clone());
                            *t = trigger;
                            true
                        }
                        _ => false,
                    };
                    if !merged_into_existing {
                        blocks.push(ContentBlock::Compact {
                            trigger,
                            pre_tokens: None,
                            post_tokens: None,
                            duration_ms: None,
                            summary: Some(summary.clone()),
                        });
                    }
                    let (pt, po, dm, tr) = match blocks.last() {
                        Some(ContentBlock::Compact {
                            pre_tokens,
                            post_tokens,
                            duration_ms,
                            trigger,
                            ..
                        }) => (*pre_tokens, *post_tokens, *duration_ms, *trigger),
                        _ => (None, None, None, trigger),
                    };
                    self.publish(RuntimeEvent::CompactUpdated {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        trigger: tr,
                        pre_tokens: pt,
                        post_tokens: po,
                        duration_ms: dm,
                        summary: Some(summary),
                    });
                }
                ProviderTurnEvent::MemoryRecall { mode, memories } => {
                    blocks.push(ContentBlock::MemoryRecall {
                        mode,
                        memories: memories.clone(),
                    });
                    self.publish(RuntimeEvent::MemoryRecalled {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        mode,
                        memories,
                    });
                }
                ProviderTurnEvent::ToolUseSummary { summary, call_ids } => {
                    // Append the label to the turn's block stream.
                    // The frontend walks the blocks looking for the
                    // matching ToolCall blocks via `call_ids` and
                    // collapses them under a labeled header.
                    blocks.push(ContentBlock::ToolUseSummary {
                        summary: summary.clone(),
                        call_ids: call_ids.clone(),
                    });
                    self.publish(RuntimeEvent::ToolUseSummary {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        summary,
                        call_ids,
                    });
                }
                ProviderTurnEvent::StatusChanged { phase } => {
                    // Pass-through. Working-indicator reads the
                    // latest phase from chat-view's local state;
                    // we don't persist phases to `TurnRecord`
                    // because they're transient and meaningless
                    // once the turn completes.
                    self.publish(RuntimeEvent::TurnStatusChanged {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        phase,
                    });
                }
                ProviderTurnEvent::TurnRetrying {
                    attempt,
                    max_retries,
                    retry_delay_ms,
                    error_status,
                    error,
                } => {
                    // Pure diagnostic signal. Frontend shows a
                    // banner; clears on the next assistant delta
                    // or turn completion. Not persisted.
                    self.publish(RuntimeEvent::TurnRetrying {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        attempt,
                        max_retries,
                        retry_delay_ms,
                        error_status,
                        error,
                    });
                }
                ProviderTurnEvent::PromptSuggestion { suggestion } => {
                    // Forward the latest predicted next prompt to
                    // the frontend. Not persisted — suggestions
                    // are session-local affordances and stale
                    // ones aren't useful on re-open.
                    self.publish(RuntimeEvent::PromptSuggested {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                        suggestion,
                    });
                }
                ProviderTurnEvent::ThreadGoalUpdated { goal } => {
                    // Codex `/goal`: the agent (via its `set_goal` model
                    // tool) created or updated the session's persisted
                    // objective. Forward verbatim — the frontend stores
                    // one goal per session_id and replaces on each
                    // update. Account-wide-ish (per-session, not per-
                    // turn), so don't touch any turn-local state.
                    self.publish(RuntimeEvent::ThreadGoalUpdated {
                        session_id: sid.clone(),
                        goal,
                    });
                }
                ProviderTurnEvent::ThreadGoalCleared => {
                    self.publish(RuntimeEvent::ThreadGoalCleared {
                        session_id: sid.clone(),
                    });
                }
                ProviderTurnEvent::RuntimeCall { request_id, call } => {
                    // Cross-session orchestration: the agent invoked a
                    // flowstate_* capability tool. Dispatch on a separate
                    // task so the drain loop keeps receiving events for
                    // the current turn while the peer work runs. The
                    // spawned task resolves the sink's runtime_pending
                    // oneshot when the dispatcher returns.
                    //
                    // We need a live `Arc<RuntimeCore>` to outlive the
                    // drain loop — `self_arc()` upgrades the back-ref.
                    // Missing ref = install_self_ref was never called
                    // (test harness); fail-close with Cancelled.
                    let Some(rc) = self.self_arc() else {
                        tracing::warn!(
                            "runtime_call arrived but self_weak not installed; rejecting"
                        );
                        let sink_for_err = {
                            let guard = self.active_sinks.lock().await;
                            guard.get(&sid).cloned()
                        };
                        if let Some(sink) = sink_for_err {
                            sink.resolve_runtime_call(
                                &request_id,
                                Err(RuntimeCallError::Internal {
                                    message: "runtime back-reference not installed".to_string(),
                                }),
                            )
                            .await;
                        }
                        continue;
                    };
                    let origin = RuntimeCallOrigin {
                        session_id: sid.clone(),
                        turn_id: tid.clone(),
                    };
                    let sink_for_resolve = {
                        let guard = self.active_sinks.lock().await;
                        guard.get(&sid).cloned()
                    };
                    crate::orchestration::spawn_dispatch(
                        rc,
                        origin,
                        call,
                        request_id,
                        sink_for_resolve,
                    );
                }
            }
            // Refresh the live in-flight snapshot after every event so a
            // client recovering from broadcast lag gets the authoritative
            // current view of this turn (including any pending tool calls)
            // even when the events themselves were dropped from the queue.
            write_in_flight_snapshot(
                &self.in_flight_turns,
                &sid,
                &turn,
                &accumulated,
                &reasoning,
                &tool_calls,
                &file_changes,
                &subagents,
                &plan,
                &blocks,
                &usage,
            );
        }

        // Join the adapter task.
        let adapter_result = adapter_fut
            .await
            .map_err(|e| format!("Adapter task panicked: {e}"))?;

        // Drop the sink registration whichever way the adapter exits.
        {
            let mut guard = self.active_sinks.lock().await;
            guard.remove(&sid);
        }

        // The drain loop has finished, so the in-flight snapshot is now
        // stale and persistence is about to take over. Drop the entry on
        // both success and failure exits — done here, before the match,
        // so it can't be skipped on an early `?` return.
        if let Ok(mut map) = self.in_flight_turns.write() {
            map.remove(&sid);
        }

        // Consume the interrupt flag for this session. If set, the user
        // clicked stop while the adapter was streaming — finalise the turn
        // as Interrupted regardless of whether the adapter surfaced the
        // interrupt as an Ok with a stub string (claude-sdk) or an Err
        // from a closed stdout (codex).
        let was_interrupted = self.interrupted_sessions.lock().await.remove(&sid);

        let (status, canonical, result) = match (was_interrupted, adapter_result) {
            (true, Ok(output)) => {
                if output.provider_state.is_some() {
                    session.provider_state = output.provider_state.clone();
                }
                // Prefer the streamed accumulated text — it's what the user
                // actually saw on screen. Fall back to the adapter's stub
                // ("[interrupted]") only when nothing was streamed.
                let canonical = if !accumulated.trim().is_empty() {
                    accumulated.clone()
                } else if !output.output.trim().is_empty() {
                    output.output
                } else {
                    "[interrupted]".to_string()
                };
                (
                    TurnStatus::Interrupted,
                    canonical,
                    Ok("Turn interrupted.".to_string()),
                )
            }
            (true, Err(_)) => {
                // Intentionally leave `session.provider_state` untouched.
                // We reach here when the adapter surfaced an Err during
                // an interrupt (e.g. bridge stdout closed, writer task
                // died forwarding a permission answer). The adapter's
                // Err path also invalidated its bridge cache, so the
                // next turn spawns a fresh bridge and hydrates its
                // `resumeSessionId` from whatever is still on disk in
                // `provider_state.native_thread_id`.
                //
                // Invariant (maintained by the provider bridge's
                // two-phase session-id scheme): the persisted
                // `native_thread_id` always points at the last turn
                // the SDK COMMITTED via its `result` message, never at
                // an interrupted turn's uncommitted init id. So
                // preserving it here is exactly what we want — don't
                // "helpfully" clear it.
                let canonical = if accumulated.trim().is_empty() {
                    "[interrupted]".to_string()
                } else {
                    accumulated.clone()
                };
                (
                    TurnStatus::Interrupted,
                    canonical,
                    Ok("Turn interrupted.".to_string()),
                )
            }
            (false, Ok(output)) => {
                if output.provider_state.is_some() {
                    session.provider_state = output.provider_state.clone();
                }
                let canonical = if !output.output.trim().is_empty() {
                    output.output
                } else {
                    accumulated.clone()
                };
                (
                    TurnStatus::Completed,
                    canonical,
                    Ok("Turn completed.".to_string()),
                )
            }
            (false, Err(error)) => (TurnStatus::Failed, error.clone(), Err(error)),
        };

        let finished = self
            .orchestration
            .finish_turn(&mut session, &turn.turn_id, canonical, status)
            .ok_or_else(|| format!("Unknown turn `{}`.", turn.turn_id))?;

        // Merge the streamed locals into the running turn on every exit
        // path. Without this, Err and Interrupted turns broadcast with
        // empty `blocks`, and the frontend's `applyEventToTurns` replaces
        // the cached turn on `turn_completed` — wiping out the content the
        // user was already watching stream in.
        let merged_turn = if let Some(t) = session
            .turns
            .iter_mut()
            .find(|t| t.turn_id == finished.turn_id)
        {
            if !reasoning.is_empty() {
                t.reasoning = Some(reasoning);
            }
            t.tool_calls = tool_calls;
            t.file_changes = file_changes;
            t.subagents = subagents;
            t.plan = plan;
            t.blocks = blocks;
            t.usage = usage;
            t.clone()
        } else {
            finished
        };

        self.persistence.upsert_session(session.clone()).await;

        // Capture a workspace checkpoint for this turn. Happens after
        // persistence so the turn is durable regardless of capture
        // outcome. Fire-and-forget semantics — capture failures never
        // bubble up to the turn; the user just sees "revert unavailable
        // for this turn" if they later try to rewind here. Three gates
        // must all pass: the session has a `cwd` (something to snapshot),
        // the global checkpoint-enablement flag is on, and any project
        // override for this session's project also allows it. See
        // `checkpoints_enabled_for_session` for the precedence rule.
        //
        // The separate `CheckpointCaptured` event is what the frontend
        // uses to light up the per-turn "Revert since here" affordance,
        // so we publish it only on success — turns where capture failed
        // get no affordance, which is the correct behavior (pretending
        // to offer rewind when no checkpoint exists would be worse).
        if let Some(cwd) = session
            .cwd
            .as_deref()
            .filter(|_| self.checkpoints_enabled_for_session(&session))
        {
            match self
                .checkpoints
                .capture(
                    &session.summary.session_id,
                    &merged_turn.turn_id,
                    std::path::Path::new(cwd),
                )
                .await
            {
                Ok(Some(_handle)) => {
                    self.publish(RuntimeEvent::CheckpointCaptured {
                        session_id: session.summary.session_id.clone(),
                        turn_id: merged_turn.turn_id.clone(),
                    });
                }
                Ok(None) => {
                    // Store deliberately skipped — e.g. disabled by
                    // user setting (PR 5.5). No affordance lit up.
                }
                Err(e) => {
                    tracing::warn!(
                        session_id = %session.summary.session_id,
                        turn_id = %merged_turn.turn_id,
                        error = %e,
                        "checkpoint capture failed",
                    );
                }
            }
        }

        if status == TurnStatus::Failed {
            self.publish(RuntimeEvent::Error {
                message: merged_turn.output.clone(),
            });
        }

        // Capture the final canonical output BEFORE moving `merged_turn`
        // into the `TurnCompleted` event — the orchestration dispatcher
        // uses it to resolve pending replies below.
        let final_output_for_orch = merged_turn.output.clone();
        let finished_turn_id = merged_turn.turn_id.clone();

        self.publish(RuntimeEvent::TurnCompleted {
            session_id: session.summary.session_id.clone(),
            session: session.summary.clone(),
            turn: merged_turn,
        });

        // Cross-session orchestration: deliver this turn's final output
        // to any peers awaiting a reply from this session. Fan out to
        // every registered awaiter in one pass — they can't affect
        // each other (oneshot senders are independent).
        let pending = self
            .orchestration_state
            .drain_replies_for(&session.summary.session_id)
            .await;
        for awaiter in pending {
            resolve_pending_reply(awaiter, &finished_turn_id, &final_output_for_orch, status);
        }
        // Release this turn's orchestration budget. Per-turn counter,
        // so a new turn starts fresh.
        self.orchestration_state
            .release_budget(&finished_turn_id)
            .await;

        // If the just-finished session has queued async messages in its
        // mailbox (from a peer's `flowstate_send`), drain the next one
        // and schedule a fresh turn. Fire-and-forget — we don't await
        // the new turn here; it runs like any user-initiated one.
        if status == TurnStatus::Completed {
            if let Some(next) = self
                .orchestration_state
                .pop_message(&session.summary.session_id)
                .await
            {
                if let Some(rc) = self.self_arc() {
                    let target = session.summary.session_id.clone();
                    // Mailbox drains come from `send`/`send_and_await`
                    // — the caller didn't get to pick a mode or
                    // effort, so we run the turn with the target's
                    // existing defaults (strictest permission mode,
                    // no effort override).
                    crate::orchestration::spawn_peer_turn(
                        rc,
                        target,
                        next.message,
                        TurnSource::PeerSend,
                        PermissionMode::Default,
                        None,
                    );
                }
            }
        }

        // Sibling drain for wakeup/cron fires that landed while this
        // turn was running. Pop ONE entry — its newly-spawned turn's
        // own end-hook drains the next, so multiple deferred fires
        // play back serially instead of stomping each other. We
        // intentionally don't gate this on `status == Completed`:
        // even if the in-flight turn ended Interrupted/Failed, the
        // user still wants their scheduled wakeup to land (otherwise
        // a flaky tool call could starve the loop).
        if let Some(fire) = self.pop_deferred_fire(&session.summary.session_id).await {
            if let Some(rc) = self.self_arc() {
                let target = session.summary.session_id.clone();
                let source = fire.source();
                crate::orchestration::spawn_peer_turn(
                    rc,
                    target,
                    fire.prompt,
                    source,
                    PermissionMode::Default,
                    None,
                );
            }
        }

        // Wake any `steer_turn` awaiting the turn's post-interrupt
        // unwind. `notify_waiters()` is a no-op when nobody is waiting,
        // so the normal (non-steer) completion path pays nothing for
        // this. We look up (but don't create) the per-session entry —
        // `steer_turn` is responsible for inserting before it awaits.
        if let Some(notifier) = self
            .turn_finalized_notifiers
            .lock()
            .await
            .get(&session.summary.session_id)
            .cloned()
        {
            notifier.notify_waiters();
        }

        // If this turn emitted a `ScheduleWakeup` tool call, reap the
        // provider's bridge subprocess now. Claude Code's in-CLI timer
        // would otherwise fire autonomous output into a stdout pipe
        // flowstate isn't reading (run_turn just ended), deadlocking
        // the bridge. Our persisted wakeup owns the fire path from
        // here — the bridge respawns lazily on the fired user turn.
        let consumed_wakeup = self
            .pending_wakeup_invalidations
            .lock()
            .await
            .remove(&session.summary.session_id);
        if consumed_wakeup {
            if let Some(adapter) = self.adapters.get(&session.summary.provider).cloned() {
                if let Err(err) = adapter.invalidate_process(&session).await {
                    tracing::warn!(
                        session_id = %session.summary.session_id,
                        error = %err,
                        "invalidate_process after observed wakeup failed (continuing)"
                    );
                }
            }
        }

        result
    }

    // ============================================================
    // Cross-session orchestration dispatcher
    // ============================================================

    /// External entry point for the standalone `flowstate-mcp-server`
    /// binary (and any other out-of-process orchestrator). Same budget +
    /// cycle-guard contract as the in-process path — the caller
    /// synthesizes an origin (the MCP server uses the session id of the
    /// agent that invoked the tool plus a per-call synthetic turn id
    /// that's cleaned up on return).
    ///
    /// Wraps [`Self::dispatch_runtime_call`] so provider adapters can
    /// stay the sole in-process caller while external transports have a
    /// public surface without visibility to internal plumbing.
    pub async fn dispatch_runtime_call_external(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        call: RuntimeCall,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        self.dispatch_runtime_call(origin, call).await
    }

    pub fn open_user_terminal(
        &self,
        cwd: Option<String>,
        shell: Option<String>,
        cols: u16,
        rows: u16,
    ) -> Result<String, RuntimeCallError> {
        let cwd = cwd
            .filter(|path| !path.is_empty())
            .or_else(|| std::env::var("HOME").ok())
            .or_else(|| std::env::var("USERPROFILE").ok());
        self.terminal_manager.open(TerminalOpenRequest {
            cwd,
            command: shell,
            args: Vec::new(),
            env: std::collections::BTreeMap::new(),
            cols: Some(cols),
            rows: Some(rows),
            visible: true,
            agent_writable: false,
            owner: "user".to_string(),
        })
    }

    pub fn write_user_terminal(
        &self,
        terminal_id: &str,
        data: &[u8],
    ) -> Result<(), RuntimeCallError> {
        self.terminal_manager.write_unchecked(terminal_id, data)
    }

    pub fn resize_terminal(
        &self,
        terminal_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(), RuntimeCallError> {
        self.terminal_manager.resize(terminal_id, cols, rows)
    }

    pub fn read_terminal_raw(
        &self,
        terminal_id: &str,
        offset: u64,
    ) -> Result<TerminalRawReadResult, RuntimeCallError> {
        self.terminal_manager.read_raw(terminal_id, offset)
    }

    pub fn read_terminal_transcript(&self, terminal_id: &str) -> Result<String, RuntimeCallError> {
        Ok(self.terminal_manager.read(terminal_id, 0)?.text)
    }

    pub fn terminal_snapshot(
        &self,
        terminal_id: &str,
    ) -> Result<zenui_provider_api::TerminalSnapshotResult, RuntimeCallError> {
        self.terminal_manager.snapshot(terminal_id)
    }

    pub fn await_terminal_raw(
        &self,
        terminal_id: &str,
        offset: u64,
        timeout_ms: u64,
    ) -> Result<TerminalRawReadResult, RuntimeCallError> {
        self.terminal_manager
            .await_raw_change(terminal_id, offset, timeout_ms)
    }

    pub fn kill_terminal(&self, terminal_id: &str) -> Result<(), RuntimeCallError> {
        self.terminal_manager.kill(terminal_id)
    }

    pub fn kill_all_terminals(&self) {
        self.terminal_manager.kill_all();
    }

    pub fn terminal_contains(&self, terminal_id: &str) -> bool {
        self.terminal_manager.contains(terminal_id)
    }

    /// Longest-prefix match of `cwd` against registered project paths
    /// (includes worktree folders that have their own project row).
    async fn resolve_project_id_for_path(&self, cwd: &str) -> Option<String> {
        let trimmed = cwd.trim();
        if trimmed.is_empty() || trimmed == "." {
            return None;
        }
        let cwd_canon = std::path::Path::new(trimmed)
            .canonicalize()
            .unwrap_or_else(|_| std::path::PathBuf::from(trimmed));
        let mut best: Option<(String, usize)> = None;
        for project in self.persistence.list_projects().await {
            let Some(path) = project.path.filter(|p| !p.trim().is_empty()) else {
                continue;
            };
            let proj_canon = std::path::Path::new(path.trim())
                .canonicalize()
                .unwrap_or_else(|_| std::path::PathBuf::from(path.trim()));
            if cwd_canon.starts_with(&proj_canon) {
                let len = proj_canon.as_os_str().len();
                if best.as_ref().is_none_or(|(_, best_len)| len > *best_len) {
                    best = Some((project.project_id, len));
                }
            }
        }
        best.map(|(id, _)| id)
    }

    /// Entry point for every `RuntimeCall` produced by an agent. The
    /// drain loop in `send_turn` spawns a task that calls into here.
    /// All variants share the same budget + cycle-guard rails before
    /// branching to their specific handler.
    pub(crate) async fn dispatch_runtime_call(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        call: RuntimeCall,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        // Reserve budget first — stops fan-out storms at the door.
        self.orchestration_state
            .reserve_budget(&origin.turn_id)
            .await?;

        match call {
            RuntimeCall::SpawnAndAwait {
                project_id,
                provider,
                model,
                initial_message,
                permission_mode,
                reasoning_effort,
                timeout_secs,
            } => {
                self.dispatch_spawn_and_await(
                    origin,
                    project_id,
                    provider,
                    model,
                    initial_message,
                    permission_mode,
                    reasoning_effort,
                    timeout_secs,
                )
                .await
            }
            RuntimeCall::Spawn {
                project_id,
                provider,
                model,
                initial_message,
                permission_mode,
                reasoning_effort,
            } => {
                self.dispatch_spawn(
                    origin,
                    project_id,
                    provider,
                    model,
                    initial_message,
                    permission_mode,
                    reasoning_effort,
                )
                .await
            }
            RuntimeCall::SendAndAwait {
                session_id,
                message,
                timeout_secs,
            } => {
                self.dispatch_send_and_await(origin, session_id, message, timeout_secs)
                    .await
            }
            RuntimeCall::Send {
                session_id,
                message,
            } => self.dispatch_send(origin, session_id, message).await,
            RuntimeCall::Poll {
                session_id,
                since_turn_id,
            } => self.dispatch_poll(session_id, since_turn_id).await,
            RuntimeCall::ReadSession {
                session_id,
                last_turns,
            } => self.dispatch_read_session(session_id, last_turns).await,
            RuntimeCall::ListSessions { project_id } => {
                self.dispatch_list_sessions(origin, project_id).await
            }
            RuntimeCall::ListProjects => self.dispatch_list_projects().await,
            RuntimeCall::ListProviders => self.dispatch_list_providers().await,
            RuntimeCall::CreateWorktree {
                base_project_id,
                branch,
                base_ref,
                create_branch,
            } => {
                self.dispatch_create_worktree(
                    &base_project_id,
                    &branch,
                    base_ref.as_deref(),
                    create_branch.unwrap_or(true),
                )
                .await
            }
            RuntimeCall::ListWorktrees { base_project_id } => {
                self.dispatch_list_worktrees(base_project_id.as_deref())
                    .await
            }
            RuntimeCall::SpawnInWorktree {
                base_project_id,
                branch,
                base_ref,
                create_branch,
                initial_message,
                provider,
                model,
                permission_mode,
                reasoning_effort,
                await_reply,
                timeout_secs,
            } => {
                self.dispatch_spawn_in_worktree(
                    origin,
                    base_project_id,
                    branch,
                    base_ref,
                    create_branch.unwrap_or(true),
                    initial_message,
                    provider,
                    model,
                    permission_mode,
                    reasoning_effort,
                    await_reply.unwrap_or(false),
                    timeout_secs,
                )
                .await
            }
            RuntimeCall::TerminalList => Ok(RuntimeCallResult::Terminals {
                terminals: self.terminal_manager.list(),
            }),
            RuntimeCall::TerminalOpen {
                cwd,
                command,
                args,
                env,
                cols,
                rows,
                visible,
                agent_writable,
            } => {
                let show_visible = visible.unwrap_or(false);
                let terminal_id = self.terminal_manager.open(TerminalOpenRequest {
                    cwd,
                    command,
                    args,
                    env,
                    cols,
                    rows,
                    visible: show_visible,
                    agent_writable: agent_writable.unwrap_or(true),
                    owner: format!("agent:{}", origin.session_id),
                })?;
                let session_cwd = self
                    .terminal_manager
                    .list()
                    .into_iter()
                    .find(|t| t.terminal_id == terminal_id)
                    .map(|t| t.cwd)
                    .unwrap_or_default();
                let session_project_id = self
                    .persistence
                    .get_session(&origin.session_id)
                    .await
                    .and_then(|s| s.summary.project_id);
                let project_id = match session_project_id {
                    Some(id) => Some(id),
                    None => self.resolve_project_id_for_path(&session_cwd).await,
                };
                self.publish(RuntimeEvent::TerminalThreadOpened {
                    terminal_id: terminal_id.clone(),
                    session_id: origin.session_id.clone(),
                    project_id,
                    cwd: session_cwd,
                    visible: false,
                });
                Ok(RuntimeCallResult::TerminalOpened { terminal_id })
            }
            RuntimeCall::TerminalWrite {
                terminal_id,
                text,
                submit,
            } => {
                let bytes_written = self.terminal_manager.write(&terminal_id, &text, submit)?;
                Ok(RuntimeCallResult::TerminalWrite {
                    terminal_id,
                    bytes_written,
                })
            }
            RuntimeCall::TerminalRead {
                terminal_id,
                offset,
            } => Ok(RuntimeCallResult::TerminalRead(
                self.terminal_manager
                    .read(&terminal_id, offset.unwrap_or(0))?,
            )),
            RuntimeCall::TerminalAwait {
                terminal_id,
                offset,
                timeout_ms,
            } => {
                let manager = self.terminal_manager.clone();
                let id = terminal_id.clone();
                let result = tokio::task::spawn_blocking(move || {
                    manager.await_change(&id, offset.unwrap_or(0), timeout_ms.unwrap_or(30_000))
                })
                .await
                .map_err(|e| RuntimeCallError::Internal {
                    message: e.to_string(),
                })??;
                Ok(RuntimeCallResult::TerminalRead(result))
            }
            RuntimeCall::TerminalSnapshot { terminal_id } => Ok(
                RuntimeCallResult::TerminalSnapshot(self.terminal_manager.snapshot(&terminal_id)?),
            ),
            RuntimeCall::TerminalKill { terminal_id } => {
                self.terminal_manager.kill(&terminal_id)?;
                Ok(RuntimeCallResult::TerminalKilled { terminal_id })
            }
        }
    }

    /// Synchronously persist a sidebar title for a freshly-spawned
    /// session, derived from the spawning agent's `initial_message`.
    /// The whole point is determinism: by the time the spawn
    /// dispatcher publishes `SessionLinked` and schedules the peer
    /// turn, the title is already on disk in the host's session-display
    /// store. The host's `listSessionDisplay()` boot-time hydration
    /// path picks it up unconditionally, no matter when the frontend
    /// connects or whether `TurnStarted` is missed by a stream
    /// reconnect.
    ///
    /// Title rule mirrors the frontend (`apps/flowstate/src/lib/auto-title.ts`):
    /// first 10 whitespace-delimited non-empty words of the input,
    /// joined by single spaces. Empty input → no write (the host
    /// will fall back to its default placeholder).
    ///
    /// No-op when no `AppMetadataProvider` is installed. Errors are
    /// logged but NEVER propagate — a flaky write must not block a
    /// spawn the user explicitly asked for.
    async fn persist_spawn_title(&self, session_id: &str, initial_message: &str) {
        let Some(metadata) = self.metadata_provider() else {
            return;
        };
        let title = initial_message
            .split_whitespace()
            .take(10)
            .collect::<Vec<_>>()
            .join(" ");
        if title.is_empty() {
            return;
        }
        if let Err(err) = metadata.set_session_title(session_id, &title).await {
            tracing::warn!(
                session_id,
                error = %err,
                "Failed to persist auto-derived spawn title; the host will \
                 fall back to its default placeholder until something else \
                 titles the row.",
            );
        }
    }

    /// Inherit provider / model from the caller's session if the
    /// RuntimeCall didn't specify one. Keeps the agent from having to
    /// remember what it is just to spawn a like-for-like peer.
    async fn resolve_spawn_defaults(
        &self,
        origin: &RuntimeCallOrigin,
        provider: Option<ProviderKind>,
        model: Option<String>,
    ) -> Result<(ProviderKind, Option<String>), RuntimeCallError> {
        if let (Some(p), m) = (provider, model.clone()) {
            return Ok((p, m));
        }
        let caller = self
            .persistence
            .get_session(&origin.session_id)
            .await
            .ok_or_else(|| RuntimeCallError::SessionNotFound {
                session_id: origin.session_id.clone(),
            })?;
        Ok((
            provider.unwrap_or(caller.summary.provider),
            model.or(caller.summary.model),
        ))
    }

    #[allow(clippy::too_many_arguments)]
    async fn dispatch_spawn_and_await(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        project_id: Option<String>,
        provider: Option<ProviderKind>,
        model: Option<String>,
        initial_message: String,
        permission_mode: Option<PermissionMode>,
        reasoning_effort: Option<ReasoningEffort>,
        timeout_secs: Option<u64>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let (provider, model) = self
            .resolve_spawn_defaults(&origin, provider, model)
            .await?;
        if !self.is_provider_enabled(provider) {
            return Err(RuntimeCallError::ProviderDisabled {
                provider: provider.label().to_string(),
            });
        }
        let new_session = self
            .start_session(provider, model, project_id.clone())
            .await
            .map_err(|e| RuntimeCallError::Internal { message: e })?;
        let new_sid = new_session.summary.session_id.clone();
        // Persist the sidebar title BEFORE fanning the SessionLinked
        // event out to the host. The host's link handler refreshes its
        // session-display cache for spawn-reason links, so by the time
        // its sidebar paints the new row the auto-title is already
        // there — no race against TurnStarted, no "New thread" flash.
        self.persist_spawn_title(&new_sid, &initial_message).await;
        self.publish(RuntimeEvent::SessionLinked {
            from_session_id: origin.session_id.clone(),
            to_session_id: new_sid.clone(),
            reason: SessionLinkReason::Spawn,
        });

        // Register the reply awaiter BEFORE scheduling the peer turn —
        // otherwise the target could finish before we register and the
        // reply would silently fall on the floor.
        self.orchestration_state
            .register_await(&origin.session_id, &new_sid)
            .await?;
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.orchestration_state
            .register_reply(
                &new_sid,
                PendingReply {
                    after_turn_id: None,
                    sender: reply_tx,
                },
            )
            .await;

        let rc_for_turn = self.clone();
        let peer_sid = new_sid.clone();
        crate::orchestration::spawn_peer_turn(
            rc_for_turn,
            peer_sid,
            initial_message,
            TurnSource::PeerSpawn,
            permission_mode.unwrap_or(PermissionMode::Default),
            reasoning_effort,
        );

        let timeout = clamp_timeout(timeout_secs);
        let outcome = tokio::time::timeout(timeout, reply_rx).await;
        self.orchestration_state
            .unregister_await(&origin.session_id, &new_sid)
            .await;

        match outcome {
            Ok(Ok((_turn_id, reply))) => Ok(RuntimeCallResult::Spawned {
                session_id: new_sid,
                reply: Some(reply),
            }),
            Ok(Err(_)) => Err(RuntimeCallError::Cancelled),
            Err(_) => Err(RuntimeCallError::Timeout {
                session_id: new_sid,
            }),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn dispatch_spawn(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        project_id: Option<String>,
        provider: Option<ProviderKind>,
        model: Option<String>,
        initial_message: String,
        permission_mode: Option<PermissionMode>,
        reasoning_effort: Option<ReasoningEffort>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let (provider, model) = self
            .resolve_spawn_defaults(&origin, provider, model)
            .await?;
        if !self.is_provider_enabled(provider) {
            return Err(RuntimeCallError::ProviderDisabled {
                provider: provider.label().to_string(),
            });
        }
        let new_session = self
            .start_session(provider, model, project_id)
            .await
            .map_err(|e| RuntimeCallError::Internal { message: e })?;
        let new_sid = new_session.summary.session_id.clone();
        // See `persist_spawn_title` doc and dispatch_spawn_and_await
        // for why this happens before publishing SessionLinked.
        self.persist_spawn_title(&new_sid, &initial_message).await;
        self.publish(RuntimeEvent::SessionLinked {
            from_session_id: origin.session_id.clone(),
            to_session_id: new_sid.clone(),
            reason: SessionLinkReason::Spawn,
        });

        let rc_for_turn = self.clone();
        let peer_sid = new_sid.clone();
        crate::orchestration::spawn_peer_turn(
            rc_for_turn,
            peer_sid,
            initial_message,
            TurnSource::PeerSpawn,
            permission_mode.unwrap_or(PermissionMode::Default),
            reasoning_effort,
        );

        Ok(RuntimeCallResult::SpawnedAsync {
            session_id: new_sid,
        })
    }

    /// Try to deliver a peer's message into a target session whose
    /// `active_sinks` entry is currently populated (i.e. an
    /// `execute_turn` is in flight).
    ///
    /// Returns `Ok(true)` when the message was injected directly into
    /// the live provider Query via `append_user_message` and a
    /// `PeerMessageInjected` event published — caller MUST skip the
    /// mailbox `enqueue_message` to avoid re-delivering the same
    /// message at the next `TurnCompleted`.
    ///
    /// Returns `Ok(false)` when injection is unavailable for this
    /// session (provider doesn't advertise
    /// `ProviderFeatures.live_message_injection`, session lookup
    /// failed, or no adapter is registered for the provider) — caller
    /// should fall back to the legacy `enqueue_message` path so the
    /// mailbox-drain at `TurnCompleted` still delivers the message.
    ///
    /// Returns `Err` when injection was attempted and the adapter
    /// surfaced a real error. Caller falls back to enqueue rather
    /// than dropping the message; the error is logged on the way
    /// out.
    ///
    /// Why this exists: long-running tools such as Claude Code's
    /// `Monitor` keep the SDK Query open across many sub-iterations
    /// without ever crossing a flowstate-visible turn boundary.
    /// Without this fast path, every peer `flowstate_send` during a
    /// Monitor watch piles up in the mailbox until the human user
    /// types something.
    ///
    /// On the bridge end, the inject pushes the message onto the
    /// live `inputQueue` with `shouldQuery: true` (fires a turn on
    /// the SDK's next iteration — `shouldQuery: false` would only
    /// merge into the next querying user input per the SDK type
    /// docstring, leaving peer messages stalled for the duration of
    /// the in-flight tool's poll interval) and `priority: 'next'`
    /// (queues behind the current sub-iteration rather than
    /// pre-empting it).
    async fn try_inject_peer_message(
        &self,
        target_session_id: &str,
        from_session_id: &str,
        message: &str,
    ) -> Result<bool, String> {
        let Some(session) = self.persistence.get_session(target_session_id).await else {
            return Ok(false);
        };
        if !zenui_provider_api::features_for_kind(session.summary.provider).live_message_injection {
            return Ok(false);
        }
        let Some(adapter) = self.adapters.get(&session.summary.provider).cloned() else {
            return Ok(false);
        };
        adapter
            .append_user_message(&session, message.to_string())
            .await?;
        self.publish(RuntimeEvent::PeerMessageInjected {
            session_id: target_session_id.to_string(),
            from_session_id: from_session_id.to_string(),
            message: message.to_string(),
        });
        Ok(true)
    }

    async fn dispatch_send_and_await(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        target_session_id: String,
        message: String,
        timeout_secs: Option<u64>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        // Target must exist.
        let _ = self
            .persistence
            .get_session(&target_session_id)
            .await
            .ok_or(RuntimeCallError::SessionNotFound {
                session_id: target_session_id.clone(),
            })?;

        self.orchestration_state
            .register_await(&origin.session_id, &target_session_id)
            .await?;
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.orchestration_state
            .register_reply(
                &target_session_id,
                PendingReply {
                    after_turn_id: None,
                    sender: reply_tx,
                },
            )
            .await;

        self.publish(RuntimeEvent::SessionLinked {
            from_session_id: origin.session_id.clone(),
            to_session_id: target_session_id.clone(),
            reason: SessionLinkReason::Send,
        });

        // Three branches:
        //   1. target busy + provider supports live injection →
        //      `append_user_message` straight into the in-flight
        //      Query so the model sees the peer's text on its next
        //      iteration. The pending-reply we registered above is
        //      satisfied by the next `result` the model emits, via
        //      the existing `drain_replies_for` hook.
        //   2. target busy + injection unsupported / failed → queue
        //      on the mailbox so the legacy completion-hook drain
        //      still fires when the in-flight turn finally ends.
        //   3. target idle → spawn a fresh peer turn.
        let target_busy = {
            let guard = self.active_sinks.lock().await;
            guard.contains_key(&target_session_id)
        };
        if target_busy {
            let injected = match self
                .try_inject_peer_message(&target_session_id, &origin.session_id, &message)
                .await
            {
                Ok(injected) => injected,
                Err(err) => {
                    tracing::warn!(
                        target_session_id = %target_session_id,
                        error = %err,
                        "live peer-message injection failed; falling back to mailbox"
                    );
                    false
                }
            };
            if !injected {
                self.orchestration_state
                    .enqueue_message(&target_session_id, &origin.session_id, message)
                    .await;
            }
        } else {
            let rc_for_turn = self.clone();
            let target = target_session_id.clone();
            // `send*` paths don't surface mode/effort controls to the
            // caller — the target keeps its own defaults, same as
            // pre-refactor behavior.
            crate::orchestration::spawn_peer_turn(
                rc_for_turn,
                target,
                message,
                TurnSource::PeerSend,
                PermissionMode::Default,
                None,
            );
        }

        let timeout = clamp_timeout(timeout_secs);
        let outcome = tokio::time::timeout(timeout, reply_rx).await;
        self.orchestration_state
            .unregister_await(&origin.session_id, &target_session_id)
            .await;

        match outcome {
            Ok(Ok((_turn_id, reply))) => Ok(RuntimeCallResult::Sent { reply: Some(reply) }),
            Ok(Err(_)) => Err(RuntimeCallError::Cancelled),
            Err(_) => Err(RuntimeCallError::Timeout {
                session_id: target_session_id,
            }),
        }
    }

    async fn dispatch_send(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        target_session_id: String,
        message: String,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let _ = self
            .persistence
            .get_session(&target_session_id)
            .await
            .ok_or(RuntimeCallError::SessionNotFound {
                session_id: target_session_id.clone(),
            })?;
        self.publish(RuntimeEvent::SessionLinked {
            from_session_id: origin.session_id.clone(),
            to_session_id: target_session_id.clone(),
            reason: SessionLinkReason::Send,
        });

        // See `dispatch_send_and_await` for the three-branch rationale —
        // identical here, minus the pending-reply bookkeeping (fire-
        // and-forget Send doesn't await a reply).
        let target_busy = {
            let guard = self.active_sinks.lock().await;
            guard.contains_key(&target_session_id)
        };
        if target_busy {
            let injected = match self
                .try_inject_peer_message(&target_session_id, &origin.session_id, &message)
                .await
            {
                Ok(injected) => injected,
                Err(err) => {
                    tracing::warn!(
                        target_session_id = %target_session_id,
                        error = %err,
                        "live peer-message injection failed; falling back to mailbox"
                    );
                    false
                }
            };
            if !injected {
                self.orchestration_state
                    .enqueue_message(&target_session_id, &origin.session_id, message)
                    .await;
            }
        } else {
            let rc_for_turn = self.clone();
            let target = target_session_id.clone();
            crate::orchestration::spawn_peer_turn(
                rc_for_turn,
                target,
                message,
                TurnSource::PeerSend,
                PermissionMode::Default,
                None,
            );
        }

        Ok(RuntimeCallResult::SentAsync)
    }

    async fn dispatch_poll(
        self: Arc<Self>,
        session_id: String,
        since_turn_id: Option<String>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let detail = self
            .persistence
            .get_session(&session_id)
            .await
            .ok_or_else(|| RuntimeCallError::SessionNotFound {
                session_id: session_id.clone(),
            })?;

        // Find the most-recent completed turn after the cursor (or the
        // most recent overall if there's no cursor).
        let newest_after: Option<&TurnRecord> = detail
            .turns
            .iter()
            .rev()
            .filter(|t| t.status == TurnStatus::Completed)
            .find(|t| match &since_turn_id {
                Some(cursor) => t.turn_id != *cursor,
                None => true,
            });

        match newest_after {
            Some(turn) => Ok(poll_result_from_turn(&turn.turn_id, &turn.output)),
            None => Ok(RuntimeCallResult::Poll(PollOutcome::Pending)),
        }
    }

    async fn dispatch_read_session(
        self: Arc<Self>,
        session_id: String,
        last_turns: Option<u32>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let detail = self
            .live_session_detail_limited(&session_id, last_turns.map(|n| n as usize))
            .await
            .ok_or_else(|| RuntimeCallError::SessionNotFound {
                session_id: session_id.clone(),
            })?;
        Ok(RuntimeCallResult::Session(detail))
    }

    async fn dispatch_list_sessions(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        project_id: Option<String>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let summaries = self.persistence.list_session_summaries().await;
        // Pre-load the projects table once so we can attach
        // `project_path` to each digest without O(n) lookups.
        let projects = self.persistence.list_projects().await;
        let project_paths: std::collections::HashMap<String, String> = projects
            .into_iter()
            .filter_map(|p| p.path.map(|path| (p.project_id, path)))
            .collect();

        let filtered: Vec<_> = summaries
            .into_iter()
            .filter(|s| s.session_id != origin.session_id)
            .filter(|s| match &project_id {
                Some(pid) => s.project_id.as_ref() == Some(pid),
                None => true,
            })
            .collect();

        let metadata = self.metadata_provider();
        let mut digests = Vec::with_capacity(filtered.len());
        for summary in filtered {
            // Cheap read: pull the first and last turn from persistence
            // and peek at their input/output. We cap `last_turns` at 1
            // for the head and reach for the newest completed turn for
            // the tail. Keeps the digest query lightweight even when
            // there are many sessions.
            let (first_input, last_output) =
                match self.persistence.get_session(&summary.session_id).await {
                    Some(detail) => {
                        let first = detail.turns.first().map(|t| t.input.clone());
                        let last = detail
                            .turns
                            .iter()
                            .rev()
                            .find(|t| t.status == TurnStatus::Completed)
                            .map(|t| t.output.clone());
                        (first, last)
                    }
                    None => (None, None),
                };
            let project_path = summary
                .project_id
                .as_ref()
                .and_then(|pid| project_paths.get(pid).cloned());

            // Resolve host-layer metadata (sidebar titles, project
            // names). Absent provider = None for both; agents fall
            // back to `firstInputPreview`.
            let (title, project_name) = match metadata.as_ref() {
                Some(m) => {
                    let title = m.session_title(&summary.session_id).await;
                    let project_name = match summary.project_id.as_ref() {
                        Some(pid) => m.project_name(pid).await,
                        None => None,
                    };
                    (title, project_name)
                }
                None => (None, None),
            };

            digests.push(zenui_provider_api::SessionDigest::from_parts(
                summary,
                title,
                project_name,
                project_path,
                first_input.as_deref(),
                last_output.as_deref(),
            ));
        }
        Ok(RuntimeCallResult::Sessions { sessions: digests })
    }

    async fn dispatch_list_projects(
        self: Arc<Self>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let projects = self.persistence.list_projects().await;
        Ok(RuntimeCallResult::Projects { projects })
    }

    /// Enumerate every registered provider along with its cached
    /// model catalog + feature flags. Pulled from the persistence
    /// layer's health + model caches rather than running a live probe
    /// per call — this is an introspection tool, not a liveness
    /// check. Providers whose cache is empty return an entry marked
    /// with an `error` status and a diagnostic message so the agent
    /// can narrate "try again in a moment" rather than silently
    /// omitting the provider.
    ///
    /// Response also carries the full wire vocabularies for
    /// `permission_mode` and `reasoning_effort` so an agent doesn't
    /// need a second round-trip to discover valid values.
    async fn dispatch_list_providers(
        self: Arc<Self>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        use zenui_provider_api::{
            PermissionMode, ProviderCatalogEntry, ProviderFeatures, ReasoningEffort,
            features_for_kind,
        };

        let mut providers: Vec<ProviderCatalogEntry> = Vec::new();
        for &kind in self.adapters.keys() {
            // Skip providers the user has disabled in settings so
            // external agents calling `list_providers` (via the MCP
            // server) don't see them at all. The `enabled` flag
            // stays on the response struct for wire-compat with
            // older clients that read it, but it will always be
            // `true` after this filter.
            if !self.is_provider_enabled(kind) {
                continue;
            }
            let cached_health = self.persistence.get_cached_health(kind).await;
            let cached_models = self
                .persistence
                .get_cached_models(kind)
                .await
                .map(|(_, m)| m)
                .unwrap_or_default();
            let enabled = true;

            let (label, status_tag, status_message, features, models) = match cached_health {
                Some((_, status)) => {
                    let status_tag = match status.status {
                        zenui_provider_api::ProviderStatusLevel::Ready => "ready",
                        zenui_provider_api::ProviderStatusLevel::Warning => "warning",
                        zenui_provider_api::ProviderStatusLevel::Error => "error",
                    };
                    // Model catalog precedence: dedicated model cache wins
                    // over whatever was embedded in the health snapshot —
                    // same rule `bootstrap` applies.
                    let merged_models = if cached_models.is_empty() {
                        status.models
                    } else {
                        cached_models
                    };
                    (
                        status.label,
                        status_tag,
                        status.message,
                        status.features,
                        merged_models,
                    )
                }
                None => (
                    kind.label().to_string(),
                    "error",
                    Some(
                        "provider health not yet probed; try again after the next \
                         health check completes"
                            .to_string(),
                    ),
                    features_for_kind(kind),
                    cached_models,
                ),
            };

            // Even when health cache is missing we always surface the
            // real feature set — otherwise agents would see an
            // all-false `ProviderFeatures` and conclude the provider
            // supports nothing. Overwrite defensively.
            let features = if matches!(
                features,
                ProviderFeatures {
                    thinking_effort: false,
                    status_labels: false,
                    tool_progress: false,
                    api_retries: false,
                    prompt_suggestions: false,
                    context_breakdown: false,
                    supports_auto_permission_mode: false,
                    ..
                }
            ) {
                features_for_kind(kind)
            } else {
                features
            };

            providers.push(ProviderCatalogEntry {
                kind,
                label,
                enabled,
                status: status_tag.to_string(),
                status_message,
                features,
                models,
            });
        }

        // Stable ordering — sort by the same canonical variant order
        // as `ProviderKind::ALL`. Agents scanning the list get a
        // consistent presentation across calls, which matters for
        // reproducibility when the agent feeds the catalog into a
        // system prompt.
        providers.sort_by_key(|p| {
            zenui_provider_api::ProviderKind::ALL
                .iter()
                .position(|k| *k == p.kind)
                .unwrap_or(usize::MAX)
        });

        Ok(RuntimeCallResult::Providers {
            providers,
            permission_modes: PermissionMode::ALL
                .iter()
                .map(|m| m.as_tag().to_string())
                .collect(),
            reasoning_efforts: ReasoningEffort::ALL
                .iter()
                .map(|e| e.as_tag().to_string())
                .collect(),
        })
    }

    async fn dispatch_create_worktree(
        self: Arc<Self>,
        base_project_id: &str,
        branch: &str,
        base_ref: Option<&str>,
        create_branch: bool,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let provisioner =
            self.worktree_provisioner()
                .ok_or_else(|| RuntimeCallError::Internal {
                    message: "worktree support not available on this host".to_string(),
                })?;
        let bp = provisioner
            .create_worktree(base_project_id, branch, base_ref, create_branch)
            .await
            .map_err(|message| RuntimeCallError::Internal { message })?;
        Ok(RuntimeCallResult::Worktree(blueprint_to_summary(bp)))
    }

    async fn dispatch_list_worktrees(
        self: Arc<Self>,
        base_project_id: Option<&str>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let provisioner =
            self.worktree_provisioner()
                .ok_or_else(|| RuntimeCallError::Internal {
                    message: "worktree support not available on this host".to_string(),
                })?;
        let list = provisioner
            .list_worktrees(base_project_id)
            .await
            .map_err(|message| RuntimeCallError::Internal { message })?;
        Ok(RuntimeCallResult::Worktrees {
            worktrees: list.into_iter().map(blueprint_to_summary).collect(),
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn dispatch_spawn_in_worktree(
        self: Arc<Self>,
        origin: RuntimeCallOrigin,
        base_project_id: String,
        branch: String,
        base_ref: Option<String>,
        create_branch: bool,
        initial_message: String,
        provider: Option<ProviderKind>,
        model: Option<String>,
        permission_mode: Option<PermissionMode>,
        reasoning_effort: Option<ReasoningEffort>,
        await_reply: bool,
        timeout_secs: Option<u64>,
    ) -> Result<RuntimeCallResult, RuntimeCallError> {
        let provisioner =
            self.worktree_provisioner()
                .ok_or_else(|| RuntimeCallError::Internal {
                    message: "worktree support not available on this host".to_string(),
                })?;
        let bp = provisioner
            .create_worktree(
                &base_project_id,
                &branch,
                base_ref.as_deref(),
                create_branch,
            )
            .await
            .map_err(|message| RuntimeCallError::Internal { message })?;

        // Spawn a session in the new worktree's project. We route
        // through the existing spawn path (`start_session` + scheduled
        // `send_turn`) so permissions, events, and the SessionLinked
        // badge all behave the same as a bare `spawn`/`spawn_and_await`.
        let (resolved_provider, resolved_model) = self
            .clone()
            .resolve_spawn_defaults(&origin, provider, model)
            .await?;
        if !self.is_provider_enabled(resolved_provider) {
            return Err(RuntimeCallError::ProviderDisabled {
                provider: resolved_provider.label().to_string(),
            });
        }
        let new_session = self
            .start_session(
                resolved_provider,
                resolved_model,
                Some(bp.project_id.clone()),
            )
            .await
            .map_err(|e| RuntimeCallError::Internal { message: e })?;
        let new_sid = new_session.summary.session_id.clone();
        // See `persist_spawn_title` doc and dispatch_spawn_and_await
        // for why this happens before publishing SessionLinked.
        self.persist_spawn_title(&new_sid, &initial_message).await;
        self.publish(RuntimeEvent::SessionLinked {
            from_session_id: origin.session_id.clone(),
            to_session_id: new_sid.clone(),
            reason: SessionLinkReason::Spawn,
        });

        let summary = blueprint_to_summary(bp);

        if await_reply {
            self.orchestration_state
                .register_await(&origin.session_id, &new_sid)
                .await?;
            let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
            self.orchestration_state
                .register_reply(
                    &new_sid,
                    PendingReply {
                        after_turn_id: None,
                        sender: reply_tx,
                    },
                )
                .await;

            crate::orchestration::spawn_peer_turn(
                self.clone(),
                new_sid.clone(),
                initial_message,
                TurnSource::PeerSpawn,
                permission_mode.unwrap_or(PermissionMode::Default),
                reasoning_effort,
            );

            let timeout = clamp_timeout(timeout_secs);
            let outcome = tokio::time::timeout(timeout, reply_rx).await;
            self.orchestration_state
                .unregister_await(&origin.session_id, &new_sid)
                .await;
            match outcome {
                Ok(Ok((_turn_id, reply))) => Ok(RuntimeCallResult::SpawnedInWorktree {
                    worktree: summary,
                    session_id: new_sid,
                    reply: Some(reply),
                }),
                Ok(Err(_)) => Err(RuntimeCallError::Cancelled),
                Err(_) => Err(RuntimeCallError::Timeout {
                    session_id: new_sid,
                }),
            }
        } else {
            crate::orchestration::spawn_peer_turn(
                self.clone(),
                new_sid.clone(),
                initial_message,
                TurnSource::PeerSpawn,
                permission_mode.unwrap_or(PermissionMode::Default),
                reasoning_effort,
            );
            Ok(RuntimeCallResult::SpawnedInWorktree {
                worktree: summary,
                session_id: new_sid,
                reply: None,
            })
        }
    }

    async fn update_permission_mode(
        &self,
        session_id: String,
        mode: PermissionMode,
    ) -> Result<(), String> {
        // Look up the session and forward the mode change to its
        // adapter. Adapters that don't support mid-turn switching no-op;
        // the mode will still apply to subsequent send_turn requests
        // because the frontend tracks the chosen mode and sends it on
        // the next ClientMessage::SendTurn.
        let session = self
            .live_session_detail(&session_id)
            .await
            .ok_or_else(|| format!("Unknown session `{session_id}`."))?;
        let adapter = self
            .adapters
            .get(&session.summary.provider)
            .ok_or_else(|| {
                format!(
                    "No adapter registered for {}.",
                    session.summary.provider.label()
                )
            })?
            .clone();
        // Keep the bypass safety net's view of the current mode in
        // sync with any mid-turn toolbar toggle. Only affects the
        // current turn's drain loop — cleared by the RAII guard in
        // `send_turn` once the turn ends.
        if let Ok(mut live) = self.in_flight_permission_mode.write() {
            if live.contains_key(&session_id) {
                live.insert(session_id.clone(), mode);
            }
        }
        adapter.update_permission_mode(&session, mode).await
    }

    /// Set or update a session's persisted goal. Synthesizes a
    /// `RuntimeEvent::ThreadGoalUpdated` from the adapter's response so
    /// the UI sees the new goal immediately, without waiting for the
    /// provider's notification round-trip. Agent-initiated mid-turn
    /// goal updates still flow through the
    /// `ProviderTurnEvent::ThreadGoalUpdated` path in the drain loop.
    async fn set_goal_for_session(
        &self,
        session_id: String,
        objective: String,
        token_budget: Option<i64>,
        status: Option<zenui_provider_api::ThreadGoalStatus>,
    ) -> Result<(), String> {
        let session = self
            .live_session_detail(&session_id)
            .await
            .ok_or_else(|| format!("Unknown session `{session_id}`."))?;
        // Hard gate on the feature flag — runtime side belt to the
        // frontend's suspenders. Adapters without the surface return
        // an `Err` from the default trait impl too, but failing here
        // produces a clearer message and avoids spinning up the
        // provider subprocess unnecessarily.
        if !zenui_provider_api::features_for_kind(session.summary.provider).goal_tracking {
            return Err(format!(
                "{} does not support goal tracking.",
                session.summary.provider.label()
            ));
        }
        let adapter = self
            .adapters
            .get(&session.summary.provider)
            .ok_or_else(|| {
                format!(
                    "No adapter registered for {}.",
                    session.summary.provider.label()
                )
            })?
            .clone();
        let goal = adapter
            .set_goal(&session, objective, token_budget, status)
            .await?;
        self.publish(RuntimeEvent::ThreadGoalUpdated {
            session_id: session_id.clone(),
            goal,
        });
        Ok(())
    }

    async fn clear_goal_for_session(&self, session_id: String) -> Result<(), String> {
        let session = self
            .live_session_detail(&session_id)
            .await
            .ok_or_else(|| format!("Unknown session `{session_id}`."))?;
        if !zenui_provider_api::features_for_kind(session.summary.provider).goal_tracking {
            return Err(format!(
                "{} does not support goal tracking.",
                session.summary.provider.label()
            ));
        }
        let adapter = self
            .adapters
            .get(&session.summary.provider)
            .ok_or_else(|| {
                format!(
                    "No adapter registered for {}.",
                    session.summary.provider.label()
                )
            })?
            .clone();
        adapter.clear_goal(&session).await?;
        self.publish(RuntimeEvent::ThreadGoalCleared {
            session_id: session_id.clone(),
        });
        Ok(())
    }

    async fn interrupt_turn(&self, session_id: String) -> Result<String, String> {
        // Prefer the in-flight snapshot over stale persistence so we never
        // hand the adapter a view of the session that's missing the turn
        // it's supposed to abort. Flag the session as interrupted so
        // `send_turn`'s exit path finalises with `TurnStatus::Interrupted`
        // and the streamed blocks are preserved — `interrupt_turn` itself
        // does not persist or publish, to avoid racing `send_turn`.
        let session = self
            .live_session_detail(&session_id)
            .await
            .ok_or_else(|| format!("Unknown session `{session_id}`."))?;
        let adapter = self
            .adapters
            .get(&session.summary.provider)
            .ok_or_else(|| {
                format!(
                    "No adapter registered for {}.",
                    session.summary.provider.label()
                )
            })?
            .clone();

        self.interrupted_sessions
            .lock()
            .await
            .insert(session_id.clone());
        adapter.interrupt_turn(&session).await
    }

    /// Atomic "steer" — cooperatively interrupt the in-flight turn,
    /// wait for the bridge/adapter to unwind it (i.e. for the existing
    /// `send_turn` to publish `TurnCompleted`), and then dispatch
    /// `input` as the next turn on the same session.
    ///
    /// Why this exists: the frontend used to implement steering as two
    /// back-to-back RPCs (`interrupt_turn` + `send_turn`). Under some
    /// timings the second RPC reached the Claude bridge before its
    /// pump had observed the post-interrupt `result`, so
    /// `bridge.sendPrompt` rejected with "Another turn is already in
    /// flight". Collapsing the sequence into a single daemon-side
    /// operation closes that window — the `send_turn` below only fires
    /// after the finish-turn exit path has published `TurnCompleted`,
    /// which means the bridge's `turnInProgress` flag has cleared.
    ///
    /// If no turn is in flight this degrades to a plain `send_turn`.
    /// A small timeout guards against an adapter that (bug or otherwise)
    /// never publishes completion — we fall through to the `send_turn`
    /// anyway and let it surface whatever error the bridge returns.
    async fn steer_turn(
        &self,
        session_id: String,
        input: String,
        images: Vec<ImageAttachment>,
        permission_mode: PermissionMode,
        reasoning_effort: Option<ReasoningEffort>,
        thinking_mode: Option<ThinkingMode>,
    ) -> Result<String, String> {
        // Is there actually a turn in flight for this session right
        // now? Read the live snapshot map rather than inspecting
        // persistence, so we don't race against a turn that just
        // started but hasn't had its first event written back.
        let turn_in_flight = match self.in_flight_turns.read() {
            Ok(map) => map.contains_key(&session_id),
            Err(_) => false,
        };

        if turn_in_flight {
            // Arm the wakeup FIRST so we can't miss the notification
            // if `finish_turn` happens to publish between our
            // interrupt call and our `notified()` await. `Notify`
            // holds a permit for future waits when nobody is
            // waiting — but we explicitly need `notified()` to be
            // registered before the notifier fires. The
            // `notified()` future registers its waiter when polled,
            // so we construct it and pin it before calling
            // `interrupt_turn`. Even if the interrupt races ahead
            // and finish_turn publishes first, `notify_waiters()`
            // will still wake us on the next `finish_turn` exit if
            // one is in progress — see tokio Notify semantics.
            let notifier = {
                let mut guard = self.turn_finalized_notifiers.lock().await;
                guard
                    .entry(session_id.clone())
                    .or_insert_with(|| Arc::new(Notify::new()))
                    .clone()
            };
            let wait = notifier.notified();
            tokio::pin!(wait);
            // Kick the cooperative interrupt. If the session has
            // disappeared between the flight check and here,
            // `interrupt_turn` will surface that as an error and we
            // bail without ever reaching the send.
            self.interrupt_turn(session_id.clone()).await?;

            // Bounded wait. 10s is generous — the SDK's
            // post-interrupt unwind typically resolves in tens of
            // milliseconds (spike logs: ~4ms from `interrupt()` to
            // the error-result being emitted). The timeout exists
            // purely to avoid pinning a task forever if a provider
            // adapter is broken; on expiry we still fall through to
            // `send_turn`, which will surface the real problem.
            let _ = tokio::time::timeout(std::time::Duration::from_secs(10), &mut wait).await;
        }

        self.send_turn(
            session_id,
            input,
            images,
            permission_mode,
            reasoning_effort,
            thinking_mode,
            // Steer is a user-initiated action (the frontend's
            // "interrupt + send" combo) — render the resulting turn
            // as a normal user bubble.
            TurnSource::User,
        )
        .await
    }

    async fn delete_session(&self, session_id: String) -> Result<String, String> {
        if let Some(session) = self.persistence.get_session(&session_id).await {
            let adapter = self.adapters.get(&session.summary.provider).cloned();

            // Best-effort teardown of the provider's long-lived resources.
            if let Some(adapter) = adapter {
                if let Err(e) = adapter.end_session(&session).await {
                    tracing::warn!("end_session error for {session_id}: {e}");
                }
            }

            // Snapshot the session's active scheduled-fire ids BEFORE
            // delete_session FK-cascades the rows away — we still
            // need the ids to cancel the in-memory scheduler heap
            // entries (the heap doesn't watch the rows, just the
            // explicit `scheduler.cancel(id)` calls). Without this,
            // the scheduler keeps trying to fire into a deleted
            // session until process shutdown.
            let active_wakeups = self
                .persistence
                .list_pending_wakeups()
                .await
                .into_iter()
                .filter(|w| w.session_id == session_id)
                .map(|w| w.wakeup_id)
                .collect::<Vec<_>>();
            let active_crons = self
                .persistence
                .list_active_crons()
                .await
                .into_iter()
                .filter(|c| c.session_id == session_id)
                .map(|c| c.cron_id)
                .collect::<Vec<_>>();

            if !self.persistence.delete_session(&session_id) {
                return Err(format!("Session `{session_id}` could not be deleted."));
            }

            if let Some(scheduler) = self.wakeup_scheduler() {
                for wid in &active_wakeups {
                    scheduler.cancel(wid);
                }
            }
            if let Some(scheduler) = self.cron_scheduler() {
                for cid in &active_crons {
                    scheduler.cancel(cid);
                    cron::publish_cron_cancelled(self, &session_id, cid);
                }
            }
        } else if !self.persistence.delete_archived_session(&session_id) {
            return Err(format!("Unknown session `{session_id}`."));
        }

        // Reclaim checkpoint state associated with this session. Fire-
        // and-forget semantics on failure: a logged warning is better
        // than a failed delete when the underlying session rows are
        // already gone. The GC pass will eventually sweep anything we
        // miss here.
        if let Err(e) = self.checkpoints.delete_for_session(&session_id).await {
            tracing::warn!(
                session_id = %session_id,
                error = %e,
                "checkpoint cleanup for deleted session failed",
            );
        }

        // Drop the session's permission policy so it doesn't grow forever.
        self.session_policies.lock().await.remove(&session_id);
        // And drop any in-flight deferred wakeup/cron fires for this
        // session — see the matching cleanup in `ArchiveSession`.
        self.clear_deferred_fires_for_session(&session_id).await;
        // Drop the per-session steer-wakeup notifier. Any `steer_turn`
        // currently awaiting on it will be cancelled by its own session
        // lookup failing before it reaches the wait.
        self.turn_finalized_notifiers
            .lock()
            .await
            .remove(&session_id);

        self.publish(RuntimeEvent::SessionDeleted {
            session_id: session_id.clone(),
        });

        Ok(format!("Session {session_id} deleted."))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use crate::session_ops::OrchestrationService;
    use async_trait::async_trait;
    use zenui_persistence::PersistenceService;
    use zenui_provider_api::{
        ClientMessage, ContentBlock, PermissionMode, ProviderAdapter, ProviderKind, ProviderStatus,
        ProviderStatusLevel, ProviderTurnEvent, ProviderTurnOutput, ReasoningEffort, RuntimeCall,
        RuntimeCallOrigin, RuntimeCallResult, RuntimeEvent, SessionDetail, TerminalActivityState,
        ThinkingMode, ToolCallStatus, TurnEventSink, TurnSource, TurnStatus, UserInput,
    };

    use super::RuntimeCore;

    fn terminal_test_runtime() -> Arc<RuntimeCore> {
        Arc::new(RuntimeCore::new(
            vec![],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp".to_string(),
            "test".to_string(),
        ))
    }

    fn terminal_test_origin() -> RuntimeCallOrigin {
        RuntimeCallOrigin {
            session_id: "origin-session".to_string(),
            turn_id: format!("turn-{}", uuid::Uuid::new_v4()),
        }
    }

    struct FakeAdapter;

    #[async_trait]
    impl ProviderAdapter for FakeAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            _events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            Ok(ProviderTurnOutput {
                output: format!("fake response for {}", input.text),
                provider_state: None,
            })
        }
    }

    #[tokio::test]
    async fn dispatch_terminal_tools_roundtrip_real_pty() {
        if cfg!(windows) {
            return;
        }

        let runtime = terminal_test_runtime();
        let opened = runtime
            .clone()
            .dispatch_runtime_call_external(
                terminal_test_origin(),
                RuntimeCall::TerminalOpen {
                    cwd: None,
                    command: Some("/bin/sh".to_string()),
                    args: vec![
                        "-lc".to_string(),
                        "printf '\\033]9;4;3\\007'; read line; printf 'dispatch:%s\\n' \"$line\"; printf '\\033]9;4;0\\007'"
                            .to_string(),
                    ],
                    env: Default::default(),
                    cols: Some(80),
                    rows: Some(24),
                    visible: Some(false),
                    agent_writable: Some(true),
                },
            )
            .await
            .unwrap();
        let RuntimeCallResult::TerminalOpened { terminal_id } = opened else {
            panic!("wrong result: {opened:?}");
        };

        let loading = runtime
            .clone()
            .dispatch_runtime_call_external(
                terminal_test_origin(),
                RuntimeCall::TerminalAwait {
                    terminal_id: terminal_id.clone(),
                    offset: Some(0),
                    timeout_ms: Some(5_000),
                },
            )
            .await
            .unwrap();
        let RuntimeCallResult::TerminalRead(loading) = loading else {
            panic!("wrong result: {loading:?}");
        };
        assert_eq!(loading.activity_state, TerminalActivityState::Loading);

        let wrote = runtime
            .clone()
            .dispatch_runtime_call_external(
                terminal_test_origin(),
                RuntimeCall::TerminalWrite {
                    terminal_id: terminal_id.clone(),
                    text: "hello".to_string(),
                    submit: Some(true),
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            wrote,
            RuntimeCallResult::TerminalWrite {
                bytes_written: 6,
                ..
            }
        ));

        let mut done = loading;
        let mut transcript = done.text.clone();
        while done.activity_state != TerminalActivityState::Completed {
            let result = runtime
                .clone()
                .dispatch_runtime_call_external(
                    terminal_test_origin(),
                    RuntimeCall::TerminalAwait {
                        terminal_id: terminal_id.clone(),
                        offset: Some(done.next_offset),
                        timeout_ms: Some(5_000),
                    },
                )
                .await
                .unwrap();
            let RuntimeCallResult::TerminalRead(next) = result else {
                panic!("wrong result: {result:?}");
            };
            done = next;
            transcript.push_str(&done.text);
        }
        assert!(
            transcript.contains("dispatch:hello"),
            "terminal text was {:?}",
            transcript
        );
        let full_transcript = runtime.read_terminal_transcript(&terminal_id).unwrap();
        assert!(
            full_transcript.contains("dispatch:hello"),
            "full transcript was {:?}",
            full_transcript
        );

        let snapshot = runtime
            .clone()
            .dispatch_runtime_call_external(
                terminal_test_origin(),
                RuntimeCall::TerminalSnapshot {
                    terminal_id: terminal_id.clone(),
                },
            )
            .await
            .unwrap();
        let RuntimeCallResult::TerminalSnapshot(snapshot) = snapshot else {
            panic!("wrong result: {snapshot:?}");
        };
        assert!(
            snapshot.screen_text.contains("dispatch:hello"),
            "snapshot text was {:?}",
            snapshot.screen_text
        );
        assert!(snapshot.render_version > 0);

        let listed = runtime
            .clone()
            .dispatch_runtime_call_external(terminal_test_origin(), RuntimeCall::TerminalList)
            .await
            .unwrap();
        let RuntimeCallResult::Terminals { terminals } = listed else {
            panic!("wrong result: {listed:?}");
        };
        assert!(terminals.iter().any(|t| t.terminal_id == terminal_id));
    }

    /// Adapter that emits a deliberately interleaved event stream:
    /// `text → tool → text → tool → text`. The runtime accumulator is
    /// expected to capture these in the same order as a `Vec<ContentBlock>`
    /// so the UI can render them faithfully — that's the entire bug
    /// this fix exists for.
    struct InterleavingAdapter;

    #[async_trait]
    impl ProviderAdapter for InterleavingAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            _input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            // Two adjacent deltas to verify they coalesce.
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "Looking it up. ".to_string(),
                })
                .await;
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "One sec.".to_string(),
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallStarted {
                    call_id: "call-a".to_string(),
                    name: "search".to_string(),
                    args: serde_json::json!({"q": "x"}),
                    parent_call_id: None,
                    is_background: false,
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallCompleted {
                    call_id: "call-a".to_string(),
                    output: "ok".to_string(),
                    error: None,
                })
                .await;
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "Found it. Now editing.".to_string(),
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallStarted {
                    call_id: "call-b".to_string(),
                    name: "edit".to_string(),
                    args: serde_json::json!({"path": "f"}),
                    parent_call_id: None,
                    is_background: false,
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallCompleted {
                    call_id: "call-b".to_string(),
                    output: "ok".to_string(),
                    error: None,
                })
                .await;
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "Done.".to_string(),
                })
                .await;
            // Empty output → runtime falls back to accumulated text.
            Ok(ProviderTurnOutput {
                output: String::new(),
                provider_state: None,
            })
        }
    }

    /// Adapter that emits a tool-call started event, signals the test
    /// it's "mid-turn", waits for permission, then completes. Lets the
    /// test inspect `live_session_detail` while the turn is in flight.
    struct PausingAdapter {
        mid_turn_tx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        resume_rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    }

    #[async_trait]
    impl ProviderAdapter for PausingAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            _input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "starting work…".to_string(),
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallStarted {
                    call_id: "stuck-call".to_string(),
                    name: "search".to_string(),
                    args: serde_json::json!({}),
                    is_background: false,
                    parent_call_id: None,
                })
                .await;
            // Yield so the runtime drain loop has a chance to process
            // the events above and write them into in_flight_turns
            // before we open the gate.
            tokio::task::yield_now().await;
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            // Tell the test we're paused mid-turn.
            if let Some(tx) = self.mid_turn_tx.lock().await.take() {
                let _ = tx.send(());
            }
            // Wait until the test releases us.
            if let Some(rx) = self.resume_rx.lock().await.take() {
                let _ = rx.await;
            }
            events
                .send(ProviderTurnEvent::ToolCallCompleted {
                    call_id: "stuck-call".to_string(),
                    output: "ok".to_string(),
                    error: None,
                })
                .await;
            Ok(ProviderTurnOutput {
                output: String::new(),
                provider_state: None,
            })
        }
    }

    #[tokio::test]
    async fn live_session_detail_includes_in_flight_turn() {
        let (mid_tx, mid_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let adapter = Arc::new(PausingAdapter {
            mid_turn_tx: tokio::sync::Mutex::new(Some(mid_tx)),
            resume_rx: tokio::sync::Mutex::new(Some(resume_rx)),
        });
        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;

        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        // Kick off the turn in the background — it will pause partway
        // until we send `resume_tx`.
        let runtime_clone = runtime.clone();
        let sid_clone = session_id.clone();
        let turn_task = tokio::spawn(async move {
            runtime_clone
                .handle_client_message(ClientMessage::SendTurn {
                    session_id: sid_clone,
                    input: "go".to_string(),
                    images: Vec::new(),
                    permission_mode: None,
                    reasoning_effort: None,
                    thinking_mode: None,
                })
                .await
        });

        // Wait for the adapter to signal it's mid-turn.
        mid_rx.await.expect("adapter should signal mid-turn");

        // While the turn is paused, live_session_detail must already
        // surface the in-flight turn with its still-pending tool call.
        // Persistence has nothing for this turn yet — turn_completed
        // hasn't fired — so without the in-flight tracker this would
        // return an empty turns vec.
        let live = runtime
            .live_session_detail(&session_id)
            .await
            .expect("session should exist");
        assert_eq!(
            live.turns.len(),
            1,
            "in-flight turn must appear in live detail"
        );
        let live_turn = &live.turns[0];
        assert_eq!(live_turn.status, TurnStatus::Running);
        assert_eq!(live_turn.tool_calls.len(), 1);
        assert_eq!(live_turn.tool_calls[0].call_id, "stuck-call");
        assert_eq!(
            live_turn.tool_calls[0].status,
            ToolCallStatus::Pending,
            "tool call should still be pending while the turn is mid-flight"
        );
        assert_eq!(live_turn.blocks.len(), 2, "blocks: {:?}", live_turn.blocks);

        // active_session_details should report this session too.
        let active = runtime.active_session_details().await;
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].summary.session_id, session_id);

        // Release the adapter and let the turn finish.
        let _ = resume_tx.send(());
        turn_task.await.expect("turn task should complete");

        // After completion, the in-flight entry must be cleared.
        let active_after = runtime.active_session_details().await;
        assert!(
            active_after.is_empty(),
            "in_flight_turns should be cleared on completion"
        );

        // And the persisted detail now reflects the completed tool call.
        let final_detail = runtime
            .live_session_detail(&session_id)
            .await
            .expect("session should exist");
        assert_eq!(final_detail.turns.len(), 1);
        assert_eq!(final_detail.turns[0].status, TurnStatus::Completed);
        assert_eq!(
            final_detail.turns[0].tool_calls[0].status,
            ToolCallStatus::Completed
        );
    }

    #[tokio::test]
    async fn interleaved_events_become_ordered_blocks() {
        let runtime = RuntimeCore::new(
            vec![Arc::new(InterleavingAdapter)],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        );

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;

        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        runtime
            .handle_client_message(ClientMessage::SendTurn {
                session_id: session_id.clone(),
                input: "go".to_string(),
                images: Vec::new(),
                permission_mode: None,
                reasoning_effort: None,
                thinking_mode: None,
            })
            .await;

        let detail = runtime
            .persistence
            .get_session(&session_id)
            .await
            .expect("session detail should exist");
        assert_eq!(detail.turns.len(), 1);
        let turn = &detail.turns[0];
        assert_eq!(turn.status, TurnStatus::Completed);

        // Five blocks: text, tool, text, tool, text — exactly the order
        // the adapter emitted them. The two leading text deltas must
        // coalesce into a single Text block.
        assert_eq!(turn.blocks.len(), 5, "blocks: {:?}", turn.blocks);
        match &turn.blocks[0] {
            ContentBlock::Text { text } => {
                assert_eq!(text, "Looking it up. One sec.");
            }
            other => panic!("expected Text block 0, got {other:?}"),
        }
        match &turn.blocks[1] {
            ContentBlock::ToolCall { call_id } => assert_eq!(call_id, "call-a"),
            other => panic!("expected ToolCall block 1, got {other:?}"),
        }
        match &turn.blocks[2] {
            ContentBlock::Text { text } => {
                assert_eq!(text, "Found it. Now editing.");
            }
            other => panic!("expected Text block 2, got {other:?}"),
        }
        match &turn.blocks[3] {
            ContentBlock::ToolCall { call_id } => assert_eq!(call_id, "call-b"),
            other => panic!("expected ToolCall block 3, got {other:?}"),
        }
        match &turn.blocks[4] {
            ContentBlock::Text { text } => assert_eq!(text, "Done."),
            other => panic!("expected Text block 4, got {other:?}"),
        }

        // Legacy fields still populated for back-compat.
        assert_eq!(turn.tool_calls.len(), 2);
        assert_eq!(
            turn.output, "Looking it up. One sec.Found it. Now editing.Done.",
            "accumulated text falls into the legacy output field"
        );
    }

    #[tokio::test]
    async fn creates_session_and_turn_snapshot() {
        let runtime = RuntimeCore::new(
            vec![Arc::new(FakeAdapter)],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        );

        let response = runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;
        assert!(matches!(
            response,
            Some(zenui_provider_api::ServerMessage::SessionCreated { .. })
        ));

        let snapshot = runtime.snapshot().await;
        let session = snapshot.sessions.first().expect("session should exist");
        assert_eq!(session.summary.provider, ProviderKind::Codex);

        let response = runtime
            .handle_client_message(ClientMessage::SendTurn {
                session_id: session.summary.session_id.clone(),
                input: "hello".to_string(),
                images: Vec::new(),
                permission_mode: None,
                reasoning_effort: None,
                thinking_mode: None,
            })
            .await;
        assert!(matches!(
            response,
            Some(zenui_provider_api::ServerMessage::Ack { .. })
        ));

        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();
        let detail = runtime
            .persistence
            .get_session(&session_id)
            .await
            .expect("session detail should exist");
        assert_eq!(detail.turns.len(), 1);
        assert_eq!(detail.turns[0].output, "fake response for hello");
    }

    struct SlowFakeAdapter;

    #[async_trait]
    impl ProviderAdapter for SlowFakeAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            _events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            Ok(ProviderTurnOutput {
                output: format!("slow response for {}", input.text),
                provider_state: None,
            })
        }
    }

    /// Proves the turn drain loop does not depend on a live broadcast subscriber.
    /// If it did, `send_turn` would hang forever here and the timeout would fire.
    ///
    /// Runs on a paused virtual clock so the adapter's deliberate 100ms sleep
    /// auto-advances and the test costs near-zero real time.
    #[tokio::test(start_paused = true)]
    async fn turn_completes_without_subscribers() {
        let runtime = RuntimeCore::new(
            vec![Arc::new(SlowFakeAdapter)],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        );

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;

        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        let response = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            runtime.handle_client_message(ClientMessage::SendTurn {
                session_id: session_id.clone(),
                input: "hello".to_string(),
                images: Vec::new(),
                permission_mode: None,
                reasoning_effort: None,
                thinking_mode: None,
            }),
        )
        .await
        .expect("send_turn must complete even with zero subscribers");

        assert!(matches!(
            response,
            Some(zenui_provider_api::ServerMessage::Ack { .. })
        ));

        let detail = runtime
            .persistence
            .get_session(&session_id)
            .await
            .expect("session detail should exist");
        assert_eq!(detail.turns.len(), 1);
        assert_eq!(detail.turns[0].status, TurnStatus::Completed);
        assert_eq!(detail.turns[0].output, "slow response for hello");
    }

    /// Adapter that streams a text delta + tool call, waits for the test
    /// to trigger a mid-turn interrupt, then returns `outcome` (Ok or Err)
    /// once released. Lets us exercise both exit paths of `send_turn` with
    /// the interrupt flag already set.
    struct InterruptingAdapter {
        mid_turn_tx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        resume_rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
        outcome: InterruptOutcome,
    }

    #[derive(Clone, Copy)]
    enum InterruptOutcome {
        OkStub,
        Err,
    }

    #[async_trait]
    impl ProviderAdapter for InterruptingAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            _input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "partial answer".to_string(),
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallStarted {
                    call_id: "tool-1".to_string(),
                    name: "search".to_string(),
                    args: serde_json::json!({"q": "z"}),
                    is_background: false,
                    parent_call_id: None,
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallCompleted {
                    call_id: "tool-1".to_string(),
                    output: "ok".to_string(),
                    error: None,
                })
                .await;

            // Give the runtime drain loop time to process the events and
            // write them into in_flight_turns before we gate the test.
            tokio::task::yield_now().await;
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;

            if let Some(tx) = self.mid_turn_tx.lock().await.take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.resume_rx.lock().await.take() {
                let _ = rx.await;
            }

            match self.outcome {
                InterruptOutcome::OkStub => Ok(ProviderTurnOutput {
                    output: "[interrupted]".to_string(),
                    provider_state: None,
                }),
                InterruptOutcome::Err => Err("adapter stdout closed during interrupt".to_string()),
            }
        }
    }

    /// Adapter that streams one delta then returns `Err`. Used to verify
    /// that a genuine provider failure still merges the streamed blocks
    /// into the failed turn (no content wiped on crash), and still
    /// publishes a `RuntimeEvent::Error`.
    struct FailingAdapter;

    #[async_trait]
    impl ProviderAdapter for FailingAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            _input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "half a thought".to_string(),
                })
                .await;
            // Flush the delta through the drain loop before we explode
            // so the test can observe the merged blocks.
            tokio::task::yield_now().await;
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            Err("boom".to_string())
        }
    }

    async fn run_interrupt_scenario(outcome: InterruptOutcome) -> zenui_provider_api::TurnRecord {
        let (mid_tx, mid_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let adapter = Arc::new(InterruptingAdapter {
            mid_turn_tx: tokio::sync::Mutex::new(Some(mid_tx)),
            resume_rx: tokio::sync::Mutex::new(Some(resume_rx)),
            outcome,
        });
        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));

        // Codex defaults to disabled since the "default only Claude and
        // GitHub Copilot to enabled" change. `send_turn` rejects disabled
        // providers before dispatching to the adapter, which would leave
        // `mid_turn_tx` unfired and the test hanging on `mid_rx.await`.
        // Flip it on for the test runtime so the adapter actually runs.
        runtime
            .set_provider_enabled(ProviderKind::Codex, true)
            .await;

        let mut events = runtime.subscribe();

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;

        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        let runtime_clone = runtime.clone();
        let sid_clone = session_id.clone();
        let turn_task = tokio::spawn(async move {
            runtime_clone
                .handle_client_message(ClientMessage::SendTurn {
                    session_id: sid_clone,
                    input: "go".to_string(),
                    images: Vec::new(),
                    permission_mode: None,
                    reasoning_effort: None,
                    thinking_mode: None,
                })
                .await
        });

        mid_rx.await.expect("adapter should signal mid-turn");

        // Simulate the user clicking stop: interrupt_turn flips the flag
        // and tells the adapter to abort.
        runtime
            .handle_client_message(ClientMessage::InterruptTurn {
                session_id: session_id.clone(),
            })
            .await;

        // Release the adapter so it returns (Ok or Err per `outcome`).
        let _ = resume_tx.send(());
        turn_task.await.expect("turn task should complete");

        // Drain broadcast events looking for the TurnCompleted payload.
        // Assert no `RuntimeEvent::Error` fires on the interrupt path —
        // an interrupted turn is a user action, not a failure.
        let mut turn_completed_turn = None;
        while let Ok(evt) = events.try_recv() {
            match evt {
                RuntimeEvent::TurnCompleted { turn, .. } => {
                    turn_completed_turn = Some(turn);
                }
                RuntimeEvent::Error { message } => {
                    panic!("interrupt path must not publish Error, got: {message}");
                }
                _ => {}
            }
        }
        turn_completed_turn.expect("TurnCompleted must be published on interrupt")
    }

    /// What the adapter returns from `execute_turn` after being released
    /// mid-interrupt. Parallels `InterruptOutcome` but adds the
    /// `OkWithState` variant so we can assert the `(true, Ok(output))`
    /// branch's provider_state update semantics from a test.
    enum InterruptStateOutcome {
        Err,
        OkNoState,
        OkWithState(zenui_provider_api::ProviderSessionState),
    }

    /// Same shape as `InterruptingAdapter` but accepts an arbitrary
    /// `InterruptStateOutcome`. Kept separate so adding the new variant
    /// can't regress the existing interrupt tests.
    struct InterruptStateAdapter {
        mid_turn_tx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        resume_rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
        outcome: tokio::sync::Mutex<Option<InterruptStateOutcome>>,
    }

    #[async_trait]
    impl ProviderAdapter for InterruptStateAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            _input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            events
                .send(ProviderTurnEvent::AssistantTextDelta {
                    delta: "partial".to_string(),
                })
                .await;
            tokio::task::yield_now().await;
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;

            if let Some(tx) = self.mid_turn_tx.lock().await.take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.resume_rx.lock().await.take() {
                let _ = rx.await;
            }

            let outcome = self
                .outcome
                .lock()
                .await
                .take()
                .expect("outcome must be configured");
            match outcome {
                InterruptStateOutcome::Err => Err("adapter stdout closed".to_string()),
                InterruptStateOutcome::OkNoState => Ok(ProviderTurnOutput {
                    output: "[interrupted]".to_string(),
                    provider_state: None,
                }),
                InterruptStateOutcome::OkWithState(state) => Ok(ProviderTurnOutput {
                    output: "[interrupted]".to_string(),
                    provider_state: Some(state),
                }),
            }
        }
    }

    /// Create a session, seed its `provider_state` via the persistence
    /// service, then run one turn that gets interrupted mid-stream.
    /// Returns the session as persisted AFTER the interrupted turn
    /// finalises, so tests can assert on `provider_state` survival.
    async fn run_interrupt_with_seeded_state(
        seed: Option<zenui_provider_api::ProviderSessionState>,
        outcome: InterruptStateOutcome,
    ) -> SessionDetail {
        let (mid_tx, mid_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let adapter = Arc::new(InterruptStateAdapter {
            mid_turn_tx: tokio::sync::Mutex::new(Some(mid_tx)),
            resume_rx: tokio::sync::Mutex::new(Some(resume_rx)),
            outcome: tokio::sync::Mutex::new(Some(outcome)),
        });
        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));

        // Codex defaults to disabled since the "default only Claude and
        // GitHub Copilot to enabled" change. `send_turn` rejects disabled
        // providers before dispatching to the adapter, which would leave
        // `mid_turn_tx` unfired and the test hanging on `mid_rx.await`.
        // Flip it on for the test runtime so the adapter actually runs.
        runtime
            .set_provider_enabled(ProviderKind::Codex, true)
            .await;

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;

        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        // Seed provider_state directly through the persistence service,
        // mimicking what a prior successfully-completed turn would have
        // written. This is the precondition for the steering bug: the
        // session enters the interrupted turn already carrying a
        // committed native_thread_id.
        if seed.is_some() {
            let mut detail = runtime
                .persistence
                .get_session(&session_id)
                .await
                .expect("seed setup: session detail must exist");
            detail.provider_state = seed;
            runtime.persistence.upsert_session(detail).await;
        }

        let runtime_clone = runtime.clone();
        let sid_clone = session_id.clone();
        let turn_task = tokio::spawn(async move {
            runtime_clone
                .handle_client_message(ClientMessage::SendTurn {
                    session_id: sid_clone,
                    input: "go".to_string(),
                    images: Vec::new(),
                    permission_mode: None,
                    reasoning_effort: None,
                    thinking_mode: None,
                })
                .await
        });

        mid_rx.await.expect("adapter should signal mid-turn");

        runtime
            .handle_client_message(ClientMessage::InterruptTurn {
                session_id: session_id.clone(),
            })
            .await;

        let _ = resume_tx.send(());
        turn_task.await.expect("turn task should complete");

        runtime
            .persistence
            .get_session(&session_id)
            .await
            .expect("session must persist after interrupted turn")
    }

    /// User stops the turn; adapter surfaces it as `Err(...)` (the
    /// codex path). The final turn must keep every streamed
    /// block, land in `Interrupted` status, and NOT publish `Error`.
    #[tokio::test]
    async fn interrupt_preserves_blocks_on_err_path() {
        let turn = run_interrupt_scenario(InterruptOutcome::Err).await;
        assert_eq!(turn.status, TurnStatus::Interrupted);
        assert_eq!(turn.blocks.len(), 2, "blocks: {:?}", turn.blocks);
        match &turn.blocks[0] {
            ContentBlock::Text { text } => assert_eq!(text, "partial answer"),
            other => panic!("expected Text block 0, got {other:?}"),
        }
        match &turn.blocks[1] {
            ContentBlock::ToolCall { call_id } => assert_eq!(call_id, "tool-1"),
            other => panic!("expected ToolCall block 1, got {other:?}"),
        }
        assert_eq!(turn.tool_calls.len(), 1);
        assert_eq!(turn.tool_calls[0].status, ToolCallStatus::Completed);
        assert_eq!(turn.output, "partial answer");
    }

    /// Same scenario, but the adapter surfaces the interrupt as
    /// `Ok("[interrupted]")` (the claude-sdk path). The streamed text
    /// must still be preserved as `output` and `blocks`.
    #[tokio::test]
    async fn interrupt_preserves_blocks_on_ok_path() {
        let turn = run_interrupt_scenario(InterruptOutcome::OkStub).await;
        assert_eq!(turn.status, TurnStatus::Interrupted);
        assert_eq!(turn.blocks.len(), 2, "blocks: {:?}", turn.blocks);
        assert_eq!(
            turn.output, "partial answer",
            "accumulated text must win over the adapter's [interrupted] stub"
        );
    }

    /// Regression test for the steering-mode context-loss bug.
    ///
    /// If a session had a committed `provider_state` from a prior
    /// successful turn, an interrupted turn that surfaces as `Err` must
    /// NOT clobber or clear it. Downstream, the provider adapter will
    /// use `provider_state.native_thread_id` to resume the SDK
    /// conversation on the next (steered) turn — losing it here is
    /// exactly the context-loss bug.
    #[tokio::test]
    async fn interrupt_err_preserves_seeded_provider_state() {
        use zenui_provider_api::ProviderSessionState;
        let seeded = ProviderSessionState {
            native_thread_id: Some("sdk-session-ABC".to_string()),
            metadata: None,
        };
        let persisted =
            run_interrupt_with_seeded_state(Some(seeded.clone()), InterruptStateOutcome::Err).await;
        let got = persisted
            .provider_state
            .expect("seeded provider_state must survive Err interrupt");
        assert_eq!(
            got.native_thread_id, seeded.native_thread_id,
            "interrupt-Err path must not clobber committed native_thread_id"
        );
    }

    /// Same invariant for the `Ok(provider_state=None)` interrupt path
    /// (claude-sdk surfaces interrupts as `Ok("[interrupted]")` with
    /// no new provider_state). The seeded id must survive because the
    /// runtime only overwrites on `Some(_)`.
    #[tokio::test]
    async fn interrupt_ok_without_new_state_preserves_seeded_provider_state() {
        use zenui_provider_api::ProviderSessionState;
        let seeded = ProviderSessionState {
            native_thread_id: Some("sdk-session-DEF".to_string()),
            metadata: None,
        };
        let persisted =
            run_interrupt_with_seeded_state(Some(seeded.clone()), InterruptStateOutcome::OkNoState)
                .await;
        let got = persisted
            .provider_state
            .expect("seeded provider_state must survive Ok-no-state interrupt");
        assert_eq!(
            got.native_thread_id, seeded.native_thread_id,
            "interrupt-Ok-no-state path must not clobber committed native_thread_id"
        );
    }

    /// Forward-path semantics: when the adapter explicitly provides a
    /// fresh `provider_state` on an Ok-interrupt (e.g. the bridge's
    /// two-phase scheme promoted a COMPLETED turn's id before the
    /// abort landed), the runtime replaces the prior value. Documents
    /// the non-regression side of the invariant.
    #[tokio::test]
    async fn interrupt_ok_with_new_state_replaces_seeded_provider_state() {
        use zenui_provider_api::ProviderSessionState;
        let seeded = ProviderSessionState {
            native_thread_id: Some("sdk-session-OLD".to_string()),
            metadata: None,
        };
        let refreshed = ProviderSessionState {
            native_thread_id: Some("sdk-session-NEW".to_string()),
            metadata: None,
        };
        let persisted = run_interrupt_with_seeded_state(
            Some(seeded),
            InterruptStateOutcome::OkWithState(refreshed.clone()),
        )
        .await;
        let got = persisted
            .provider_state
            .expect("provider_state must be present after Ok-with-state");
        assert_eq!(
            got.native_thread_id, refreshed.native_thread_id,
            "Ok-with-state must update native_thread_id to the adapter-supplied value"
        );
    }

    /// A genuine adapter failure (no interrupt) still merges the streamed
    /// blocks into the failed turn and still publishes `Error`, so the
    /// UI can surface "Turn failed" without losing partial content.
    #[tokio::test]
    async fn failed_turn_still_merges_blocks() {
        let runtime = Arc::new(RuntimeCore::new(
            vec![Arc::new(FailingAdapter)],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));
        let mut events = runtime.subscribe();

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;
        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        runtime
            .handle_client_message(ClientMessage::SendTurn {
                session_id: session_id.clone(),
                input: "go".to_string(),
                images: Vec::new(),
                permission_mode: None,
                reasoning_effort: None,
                thinking_mode: None,
            })
            .await;

        let detail = runtime
            .persistence
            .get_session(&session_id)
            .await
            .expect("session detail should exist");
        let turn = detail.turns.last().expect("turn should exist");
        assert_eq!(turn.status, TurnStatus::Failed);
        assert_eq!(turn.output, "boom", "failed turn carries the error string");
        assert_eq!(turn.blocks.len(), 1, "streamed block must survive");
        match &turn.blocks[0] {
            ContentBlock::Text { text } => assert_eq!(text, "half a thought"),
            other => panic!("expected Text block, got {other:?}"),
        }

        let mut saw_error = false;
        let mut saw_completed = false;
        while let Ok(evt) = events.try_recv() {
            match evt {
                RuntimeEvent::Error { .. } => saw_error = true,
                RuntimeEvent::TurnCompleted { .. } => saw_completed = true,
                _ => {}
            }
        }
        assert!(saw_error, "failed path must publish Error");
        assert!(saw_completed, "failed path must publish TurnCompleted");
    }

    /// `InterruptTurn` on a session with no streaming turn just flips
    /// the flag. The next `send_turn` should clear the stale flag on
    /// entry and finalise normally, not as Interrupted.
    #[tokio::test]
    async fn stale_interrupt_flag_is_cleared_on_next_turn() {
        let runtime = Arc::new(RuntimeCore::new(
            vec![Arc::new(FakeAdapter)],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));

        // Codex defaults to disabled since the "default only Claude and
        // GitHub Copilot to enabled" change; `send_turn` would reject
        // the turn before producing a TurnRecord, making the later
        // `turns.last()` assertion fail. Enable it for the test runtime.
        runtime
            .set_provider_enabled(ProviderKind::Codex, true)
            .await;

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;
        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        // Plant a stale flag as if a prior turn's interrupt never got
        // consumed. The next `send_turn` must drop it on entry.
        runtime
            .interrupted_sessions
            .lock()
            .await
            .insert(session_id.clone());

        runtime
            .handle_client_message(ClientMessage::SendTurn {
                session_id: session_id.clone(),
                input: "hello".to_string(),
                images: Vec::new(),
                permission_mode: None,
                reasoning_effort: None,
                thinking_mode: None,
            })
            .await;

        let detail = runtime
            .persistence
            .get_session(&session_id)
            .await
            .expect("session detail should exist");
        let turn = detail.turns.last().expect("turn should exist");
        assert_eq!(
            turn.status,
            TurnStatus::Completed,
            "stale flag must not flip a normal turn to Interrupted"
        );
    }

    /// reconcile_startup should flip any session whose persisted status is
    /// Running (because a prior daemon crashed mid-turn) to Interrupted.
    #[tokio::test]
    async fn reconcile_startup_fixes_stuck_running_sessions() {
        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));
        let runtime = RuntimeCore::new(
            vec![Arc::new(FakeAdapter)],
            Arc::new(OrchestrationService::new()),
            persistence.clone(),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        );

        // Create a session and hand-stamp it as Running to simulate a prior
        // daemon crash that never got a chance to flip it back.
        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;

        let snapshot = runtime.snapshot().await;
        let mut session = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .clone();
        session.summary.status = zenui_provider_api::SessionStatus::Running;
        session.turns.push(zenui_provider_api::TurnRecord {
            turn_id: "turn-1".to_string(),
            input: "hi".to_string(),
            output: String::new(),
            status: TurnStatus::Running,
            source: TurnSource::User,
            created_at: chrono::Utc::now().to_rfc3339(),
            updated_at: chrono::Utc::now().to_rfc3339(),
            reasoning: None,
            tool_calls: Vec::new(),
            file_changes: Vec::new(),
            subagents: Vec::new(),
            plan: None,
            permission_mode: None,
            reasoning_effort: None,
            blocks: Vec::new(),
            input_attachments: Vec::new(),
            usage: None,
        });
        persistence.upsert_session(session).await;

        runtime.reconcile_startup().await;

        let snapshot = runtime.snapshot().await;
        let session_id = snapshot
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();
        let detail = persistence
            .get_session(&session_id)
            .await
            .expect("session detail should exist");
        assert_eq!(
            detail.summary.status,
            zenui_provider_api::SessionStatus::Interrupted
        );
        let last_turn = detail.turns.last().expect("turn should exist");
        assert_eq!(last_turn.status, TurnStatus::Interrupted);
    }

    /// Build a `ProviderStatus` suitable for seeding the health cache in
    /// the bootstrap tests. The embedded `models` field is what ships in
    /// `status_json`; the tests assert whether it or `provider_model_cache`
    /// wins during bootstrap.
    fn fake_status_with_models(models: Vec<zenui_provider_api::ProviderModel>) -> ProviderStatus {
        ProviderStatus {
            kind: ProviderKind::Codex,
            label: "Codex".to_string(),
            installed: true,
            authenticated: true,
            version: Some("test".to_string()),
            status: ProviderStatusLevel::Ready,
            message: None,
            models,
            enabled: true,
            features: Default::default(),
        }
    }

    fn model(value: &str, label: &str) -> zenui_provider_api::ProviderModel {
        zenui_provider_api::ProviderModel {
            value: value.to_string(),
            label: label.to_string(),
            ..Default::default()
        }
    }

    /// Refreshed models must survive an app restart. Seeds an old model
    /// list in the health cache and a fresh list in the dedicated model
    /// cache, then spins up a new RuntimeCore reusing the same
    /// persistence Arc (simulating a restart) and asserts the fresh list
    /// wins the bootstrap merge.
    #[tokio::test]
    async fn bootstrap_prefers_provider_model_cache_over_health_cache_models() {
        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));

        // The "last health check" stored [old-model] inside status_json.
        persistence
            .set_cached_health(
                ProviderKind::Codex,
                &fake_status_with_models(vec![model("old-model", "Old")]),
            )
            .await;

        // The user then clicked "Refresh models" which wrote to
        // provider_model_cache (with a fresh, non-stale timestamp).
        persistence
            .set_cached_models(ProviderKind::Codex, &[model("fresh-model", "Fresh")])
            .await;

        // Simulate an app restart: brand-new RuntimeCore against the
        // same persistence. FakeAdapter::health() returns empty models,
        // so any non-empty models vec in the payload must come from
        // the cache merge.
        let runtime = Arc::new(RuntimeCore::new(
            vec![Arc::new(FakeAdapter)],
            Arc::new(OrchestrationService::new()),
            persistence.clone(),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));

        let payload = runtime.bootstrap(Some("ws://test".to_string())).await;
        assert_eq!(payload.providers.len(), 1);
        let models = &payload.providers[0].models;
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].value, "fresh-model");
    }

    /// When provider_model_cache has no row (e.g. upgrading from an
    /// older build that only populated the health cache), bootstrap
    /// must fall back to the models embedded in the health cache
    /// instead of clearing them.
    #[tokio::test]
    async fn bootstrap_falls_back_to_health_cache_models_when_model_cache_missing() {
        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));

        persistence
            .set_cached_health(
                ProviderKind::Codex,
                &fake_status_with_models(vec![model("legacy-model", "Legacy")]),
            )
            .await;

        let runtime = Arc::new(RuntimeCore::new(
            vec![Arc::new(FakeAdapter)],
            Arc::new(OrchestrationService::new()),
            persistence.clone(),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));

        let payload = runtime.bootstrap(Some("ws://test".to_string())).await;
        assert_eq!(payload.providers.len(), 1);
        let models = &payload.providers[0].models;
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].value, "legacy-model");
    }

    /// Adapter whose `fetch_models` returns a known non-empty list and
    /// bumps an atomic counter. Used by the stale-model-cache test to
    /// observe whether bootstrap fired an independent model refresh.
    struct ModelFetchCountingAdapter {
        fetch_count: std::sync::atomic::AtomicUsize,
    }

    #[async_trait]
    impl ProviderAdapter for ModelFetchCountingAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }

        async fn health(&self) -> ProviderStatus {
            fake_status_with_models(vec![])
        }

        async fn fetch_models(&self) -> Result<Vec<zenui_provider_api::ProviderModel>, String> {
            self.fetch_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(vec![model("refreshed-model", "Refreshed")])
        }

        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            _events: TurnEventSink,
        ) -> Result<zenui_provider_api::ProviderTurnOutput, String> {
            Ok(zenui_provider_api::ProviderTurnOutput {
                output: format!("fake response for {}", input.text),
                provider_state: None,
            })
        }
    }

    /// A stale provider_model_cache must trigger an independent model
    /// refresh even when the health cache is fresh. Otherwise a fresh
    /// health cache could pin the frontend to old models past the 24h
    /// model TTL. The refresh is async — we assert it fires by waiting
    /// for the adapter's `fetch_models` counter to increment AND for a
    /// `ProviderModelsUpdated` event to arrive on the runtime bus.
    #[tokio::test]
    async fn bootstrap_triggers_model_refresh_when_model_cache_is_stale() {
        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));

        // Fresh health cache (checked_at = now via set_cached_health).
        persistence
            .set_cached_health(
                ProviderKind::Codex,
                &fake_status_with_models(vec![model("old-model", "Old")]),
            )
            .await;

        // Stale model cache: fetched_at 25h in the past.
        let stale = (chrono::Utc::now() - chrono::Duration::hours(25)).to_rfc3339();
        persistence
            .set_cached_models_at(ProviderKind::Codex, &[model("old-model", "Old")], &stale)
            .await;

        let adapter = Arc::new(ModelFetchCountingAdapter {
            fetch_count: std::sync::atomic::AtomicUsize::new(0),
        });
        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter.clone()],
            Arc::new(OrchestrationService::new()),
            persistence.clone(),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));

        // Subscribe before bootstrapping so we don't miss the event.
        let mut events = runtime.subscribe();
        let payload = runtime.bootstrap(Some("ws://test".to_string())).await;

        // Bootstrap merges the stale (but still present) model cache
        // into the payload, so the frontend still gets SOMETHING to
        // render immediately — the refresh comes in after.
        assert_eq!(payload.providers.len(), 1);
        assert_eq!(payload.providers[0].models.len(), 1);
        assert_eq!(payload.providers[0].models[0].value, "old-model");

        // Poll for the background refresh: fetch counter must bump
        // and ProviderModelsUpdated must fire with the fresh list.
        let mut saw_updated = false;
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            while let Ok(event) = events.try_recv() {
                if let RuntimeEvent::ProviderModelsUpdated { provider, models } = event {
                    if provider == ProviderKind::Codex
                        && models.len() == 1
                        && models[0].value == "refreshed-model"
                    {
                        saw_updated = true;
                    }
                }
            }
            if saw_updated {
                break;
            }
        }
        assert!(
            saw_updated,
            "expected ProviderModelsUpdated event with refreshed-model"
        );
        assert!(
            adapter
                .fetch_count
                .load(std::sync::atomic::Ordering::SeqCst)
                >= 1,
            "expected fetch_models to be called at least once"
        );

        // And the model cache on disk should now have the fresh list
        // with a current timestamp — the next restart won't trigger
        // yet another refresh.
        let (_, cached) = persistence
            .get_cached_models(ProviderKind::Codex)
            .await
            .expect("refreshed model cache row");
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].value, "refreshed-model");
    }

    /// Redundant `set_provider_enabled(kind, true)` broadcasts from the
    /// frontend (one per provider on every `welcome`) must NOT refire
    /// `fetch_models` when the cache is fresh and the provider was
    /// already enabled. This is the regression that caused the
    /// every-launch phantom-spawn burst: bootstrap correctly skipped
    /// the stale-cache check, but the client's post-welcome sync
    /// fired `set_provider_enabled` for all six providers right after
    /// and the old code probed unconditionally on every call.
    #[tokio::test]
    async fn set_provider_enabled_skips_probe_when_cache_fresh_and_state_unchanged() {
        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));

        // Seed fresh health + model caches (both stamped now()).
        persistence
            .set_cached_health(
                ProviderKind::Codex,
                &fake_status_with_models(vec![model("fresh-model", "Fresh")]),
            )
            .await;
        persistence
            .set_cached_models(ProviderKind::Codex, &[model("fresh-model", "Fresh")])
            .await;
        // Record Codex as already-enabled in persisted enablement so
        // RuntimeCore::new picks it up on construction.
        persistence
            .set_provider_enabled(ProviderKind::Codex, true)
            .await;

        let adapter = Arc::new(ModelFetchCountingAdapter {
            fetch_count: std::sync::atomic::AtomicUsize::new(0),
        });
        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter.clone()],
            Arc::new(OrchestrationService::new()),
            persistence.clone(),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));
        // Mirror the daemon-core boot path: seed the in-memory
        // enablement map from persistence before the client gets a
        // chance to talk. Without this, `was_enabled` reads `false`
        // and every redundant `SetProviderEnabled(true)` looks like
        // an off→on transition.
        runtime.seed_provider_enablement().await;

        // Simulate the frontend's post-welcome "sync my config"
        // broadcast: Codex is already enabled, cache is fresh.
        runtime
            .handle_client_message(ClientMessage::SetProviderEnabled {
                provider: ProviderKind::Codex,
                enabled: true,
            })
            .await;

        // Give any (incorrectly-)spawned task room to run so a bug
        // would have a chance to bump the counter.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;

        assert_eq!(
            adapter
                .fetch_count
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "fetch_models must NOT be called when the cache is fresh and \
             the provider was already enabled — this is the regression \
             that caused the every-launch phantom-spawn burst",
        );
    }

    /// Counterpart to the above: an actual off→on toggle DOES probe,
    /// because the user just enabled a provider that may have been
    /// installed / authenticated / updated while it was disabled.
    /// Same cache freshness, but the enablement flag transitioned.
    #[tokio::test]
    async fn set_provider_enabled_probes_on_actual_off_to_on_transition() {
        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));

        // Fresh caches — what would otherwise suppress the probe.
        persistence
            .set_cached_health(
                ProviderKind::Codex,
                &fake_status_with_models(vec![model("old-model", "Old")]),
            )
            .await;
        persistence
            .set_cached_models(ProviderKind::Codex, &[model("old-model", "Old")])
            .await;
        // But Codex starts disabled.
        persistence
            .set_provider_enabled(ProviderKind::Codex, false)
            .await;

        let adapter = Arc::new(ModelFetchCountingAdapter {
            fetch_count: std::sync::atomic::AtomicUsize::new(0),
        });
        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter.clone()],
            Arc::new(OrchestrationService::new()),
            persistence.clone(),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));
        runtime.seed_provider_enablement().await;

        runtime
            .handle_client_message(ClientMessage::SetProviderEnabled {
                provider: ProviderKind::Codex,
                enabled: true,
            })
            .await;

        // Off→on transition must probe, even with a fresh cache —
        // the provider may have been installed/authenticated during
        // the disabled window.
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            if adapter
                .fetch_count
                .load(std::sync::atomic::Ordering::SeqCst)
                >= 1
            {
                break;
            }
        }
        assert!(
            adapter
                .fetch_count
                .load(std::sync::atomic::Ordering::SeqCst)
                >= 1,
            "fetch_models must fire on an actual off→on transition",
        );
    }

    /// Adapter that emits exactly one `ScheduleWakeup` tool call with
    /// canonical Claude-Code-shaped args. Used to exercise the
    /// observation hook end-to-end.
    struct WakeupObservingAdapter {
        prompt: String,
    }

    #[async_trait]
    impl ProviderAdapter for WakeupObservingAdapter {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Codex
        }
        async fn health(&self) -> ProviderStatus {
            ProviderStatus {
                kind: ProviderKind::Codex,
                label: "Codex".to_string(),
                installed: true,
                authenticated: true,
                version: Some("test".to_string()),
                status: ProviderStatusLevel::Ready,
                message: None,
                models: vec![],
                enabled: true,
                features: Default::default(),
            }
        }
        async fn execute_turn(
            &self,
            _session: &SessionDetail,
            _input: &UserInput,
            _permission_mode: PermissionMode,
            _reasoning_effort: Option<ReasoningEffort>,
            _thinking_mode: Option<ThinkingMode>,
            events: TurnEventSink,
        ) -> Result<ProviderTurnOutput, String> {
            events
                .send(ProviderTurnEvent::ToolCallStarted {
                    call_id: "wakeup-call-1".to_string(),
                    name: "ScheduleWakeup".to_string(),
                    args: serde_json::json!({
                        "delaySeconds": 120,
                        "prompt": self.prompt,
                        "reason": "polling the build",
                    }),
                    parent_call_id: None,
                    is_background: false,
                })
                .await;
            events
                .send(ProviderTurnEvent::ToolCallCompleted {
                    call_id: "wakeup-call-1".to_string(),
                    output: "{\"scheduled\": true}".to_string(),
                    error: None,
                })
                .await;
            Ok(ProviderTurnOutput {
                output: "sleeping now".to_string(),
                provider_state: None,
            })
        }
    }

    #[tokio::test]
    async fn observes_schedule_wakeup_tool_call_and_persists_row() {
        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));
        let runtime = Arc::new(RuntimeCore::new(
            vec![Arc::new(WakeupObservingAdapter {
                prompt: "continue polling".to_string(),
            })],
            Arc::new(OrchestrationService::new()),
            Arc::clone(&persistence),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));
        runtime.install_self_ref();
        runtime.init_wakeup_scheduler().await;

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;
        let session_id = runtime
            .snapshot()
            .await
            .sessions
            .first()
            .expect("session created")
            .summary
            .session_id
            .clone();

        runtime
            .handle_client_message(ClientMessage::SendTurn {
                session_id: session_id.clone(),
                input: "go".to_string(),
                images: Vec::new(),
                permission_mode: None,
                reasoning_effort: None,
                thinking_mode: None,
            })
            .await;

        // Observation runs in a tokio::spawn; give it a moment to
        // land its persistence write. Poll briefly — this is the
        // only async-between-drain-loop-and-assertion gap in the
        // feature.
        let mut row: Option<zenui_persistence::ScheduledWakeupRow> = None;
        for _ in 0..50 {
            let pending = persistence.list_pending_wakeups().await;
            if !pending.is_empty() {
                row = pending.into_iter().next();
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let row = row.expect("observer should persist a wakeup row");
        assert_eq!(row.session_id, session_id);
        assert_eq!(row.prompt, "continue polling");
        assert_eq!(row.reason.as_deref(), Some("polling the build"));
        let now = crate::wakeup::now_unix_secs();
        assert!(
            row.fire_at_unix >= now + 115 && row.fire_at_unix <= now + 125,
            "fire_at should be ~now + 120 (got delta {})",
            row.fire_at_unix - now
        );
    }

    #[tokio::test]
    async fn ignores_non_wakeup_tool_calls() {
        // A tool call with a different name must not persist a row.
        struct BoringToolAdapter;
        #[async_trait]
        impl ProviderAdapter for BoringToolAdapter {
            fn kind(&self) -> ProviderKind {
                ProviderKind::Codex
            }
            async fn health(&self) -> ProviderStatus {
                ProviderStatus {
                    kind: ProviderKind::Codex,
                    label: "Codex".to_string(),
                    installed: true,
                    authenticated: true,
                    version: Some("test".to_string()),
                    status: ProviderStatusLevel::Ready,
                    message: None,
                    models: vec![],
                    enabled: true,
                    features: Default::default(),
                }
            }
            async fn execute_turn(
                &self,
                _session: &SessionDetail,
                _input: &UserInput,
                _permission_mode: PermissionMode,
                _reasoning_effort: Option<ReasoningEffort>,
                _thinking_mode: Option<ThinkingMode>,
                events: TurnEventSink,
            ) -> Result<ProviderTurnOutput, String> {
                events
                    .send(ProviderTurnEvent::ToolCallStarted {
                        call_id: "c1".to_string(),
                        name: "Read".to_string(),
                        args: serde_json::json!({"file_path": "/tmp/x"}),
                        parent_call_id: None,
                        is_background: false,
                    })
                    .await;
                events
                    .send(ProviderTurnEvent::ToolCallCompleted {
                        call_id: "c1".to_string(),
                        output: "ok".to_string(),
                        error: None,
                    })
                    .await;
                Ok(ProviderTurnOutput {
                    output: "done".to_string(),
                    provider_state: None,
                })
            }
        }

        let persistence =
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize"));
        let runtime = Arc::new(RuntimeCore::new(
            vec![Arc::new(BoringToolAdapter)],
            Arc::new(OrchestrationService::new()),
            Arc::clone(&persistence),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));
        runtime.install_self_ref();
        runtime.init_wakeup_scheduler().await;

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;
        let session_id = runtime
            .snapshot()
            .await
            .sessions
            .first()
            .unwrap()
            .summary
            .session_id
            .clone();
        runtime
            .handle_client_message(ClientMessage::SendTurn {
                session_id,
                input: "go".to_string(),
                images: Vec::new(),
                permission_mode: None,
                reasoning_effort: None,
                thinking_mode: None,
            })
            .await;

        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(
            persistence.list_pending_wakeups().await.is_empty(),
            "a non-ScheduleWakeup tool call must not persist a wakeup row"
        );
    }

    /// Regression test for the Monitor-vs-peer-send bug.
    ///
    /// Setup:
    /// - An adapter that reports `ProviderKind::Claude` (so the
    ///   feature gate `features_for_kind(...).live_message_injection`
    ///   evaluates to `true`) and pauses `execute_turn` until the test
    ///   releases it. This mimics Claude Code's `Monitor` keeping the
    ///   SDK Query open across many sub-iterations without ever
    ///   crossing a flowstate-visible turn boundary.
    /// - The same adapter records every `append_user_message` call so
    ///   we can assert the peer's payload was injected straight into
    ///   the live turn.
    ///
    /// Invariants asserted:
    /// 1. `dispatch_send` calls `append_user_message` with the peer's
    ///    text while the target's `active_sinks` entry is still
    ///    populated.
    /// 2. The mailbox stays empty — the message must NOT be enqueued
    ///    when injection succeeds, otherwise the legacy completion-
    ///    hook drain at `lib.rs:2987-3013` would re-deliver it as a
    ///    second turn after the held one finishes.
    /// 3. A `RuntimeEvent::PeerMessageInjected` event is broadcast
    ///    so the front-end can render the peer's text as a user
    ///    bubble in the live transcript.
    /// 4. After releasing the held turn, no extra `send_turn` fires
    ///    on the target session (mailbox-drain stays a no-op).
    #[tokio::test]
    async fn dispatch_send_injects_into_live_turn_for_claude_provider() {
        use std::sync::Mutex as StdMutex;
        use zenui_provider_api::{
            ProviderFeatures, RuntimeCall, RuntimeCallOrigin, RuntimeCallResult, features_for_kind,
        };

        struct InjectingPausingAdapter {
            mid_turn_tx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
            resume_rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
            appended: StdMutex<Vec<String>>,
        }

        #[async_trait]
        impl ProviderAdapter for InjectingPausingAdapter {
            fn kind(&self) -> ProviderKind {
                ProviderKind::Claude
            }

            async fn health(&self) -> ProviderStatus {
                ProviderStatus {
                    kind: ProviderKind::Claude,
                    label: "Claude".to_string(),
                    installed: true,
                    authenticated: true,
                    version: Some("test".to_string()),
                    status: ProviderStatusLevel::Ready,
                    message: None,
                    models: vec![],
                    enabled: true,
                    features: ProviderFeatures {
                        live_message_injection: true,
                        ..ProviderFeatures::default()
                    },
                }
            }

            async fn execute_turn(
                &self,
                _session: &SessionDetail,
                _input: &UserInput,
                _permission_mode: PermissionMode,
                _reasoning_effort: Option<ReasoningEffort>,
                _thinking_mode: Option<ThinkingMode>,
                events: TurnEventSink,
            ) -> Result<ProviderTurnOutput, String> {
                events
                    .send(ProviderTurnEvent::AssistantTextDelta {
                        delta: "watching…".to_string(),
                    })
                    .await;
                tokio::task::yield_now().await;
                if let Some(tx) = self.mid_turn_tx.lock().await.take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = self.resume_rx.lock().await.take() {
                    let _ = rx.await;
                }
                Ok(ProviderTurnOutput {
                    output: "watch finished".to_string(),
                    provider_state: None,
                })
            }

            async fn append_user_message(
                &self,
                _session: &SessionDetail,
                text: String,
            ) -> Result<(), String> {
                self.appended.lock().unwrap().push(text);
                Ok(())
            }
        }

        // Sanity: the feature gate this test depends on must actually
        // be on for Claude. If somebody flips it off in the registry
        // the test should fail loudly here, not pretend to pass.
        assert!(
            features_for_kind(ProviderKind::Claude).live_message_injection,
            "ProviderFeatures.live_message_injection must be true for ProviderKind::Claude"
        );

        let (mid_tx, mid_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let adapter = Arc::new(InjectingPausingAdapter {
            mid_turn_tx: tokio::sync::Mutex::new(Some(mid_tx)),
            resume_rx: tokio::sync::Mutex::new(Some(resume_rx)),
            appended: StdMutex::new(Vec::new()),
        });
        let adapter_for_assert = adapter.clone();

        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));
        runtime.install_self_ref();

        // Subscribe BEFORE starting any work so we don't miss events.
        let mut events_rx = runtime.subscribe();

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Claude,
                model: None,
                project_id: None,
            })
            .await;

        let target_session_id = runtime
            .snapshot()
            .await
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        // Kick off a turn that will pause until we release it. While
        // paused, `active_sinks` for this session stays populated —
        // exactly the state Monitor leaves it in between event ticks.
        let runtime_clone = runtime.clone();
        let sid_clone = target_session_id.clone();
        let turn_task = tokio::spawn(async move {
            runtime_clone
                .handle_client_message(ClientMessage::SendTurn {
                    session_id: sid_clone,
                    input: "start watching".to_string(),
                    images: Vec::new(),
                    permission_mode: None,
                    reasoning_effort: None,
                    thinking_mode: None,
                })
                .await
        });

        // Wait until the adapter signals it's paused mid-turn.
        mid_rx.await.expect("adapter should signal mid-turn");

        // Sanity: the runtime really does see the session as in-flight.
        let active_now = runtime.active_session_details().await;
        assert!(
            active_now
                .iter()
                .any(|s| s.summary.session_id == target_session_id),
            "target session should be in active_sinks during paused turn"
        );

        // Peer fires `flowstate_send`. This should hit the busy
        // branch, take the live-injection path, and stay out of the
        // mailbox.
        let peer_origin = RuntimeCallOrigin {
            session_id: "peer-session-id".to_string(),
            turn_id: "peer-turn-id".to_string(),
        };
        let result = runtime
            .clone()
            .dispatch_runtime_call_external(
                peer_origin,
                RuntimeCall::Send {
                    session_id: target_session_id.clone(),
                    message: "hello from peer".to_string(),
                },
            )
            .await
            .expect("dispatch_send should succeed");
        assert!(
            matches!(result, RuntimeCallResult::SentAsync),
            "Send returns SentAsync regardless of injection vs queue"
        );

        // Invariant 1: adapter saw the peer's text on append_user_message.
        let appended_now = adapter_for_assert.appended.lock().unwrap().clone();
        assert_eq!(
            appended_now,
            vec!["hello from peer".to_string()],
            "peer's message must be injected into the live Query via append_user_message"
        );

        // Invariant 2: mailbox is empty. If it weren't, the
        // completion-hook drain would re-deliver this same message
        // as a second turn after we release the held one.
        let mailbox_empty = runtime
            .orchestration_state
            .pop_message(&target_session_id)
            .await
            .is_none();
        assert!(
            mailbox_empty,
            "mailbox must NOT contain the peer message when injection succeeded"
        );

        // Invariant 3: PeerMessageInjected was published.
        let mut saw_injected = false;
        // Drain whatever's already in the broadcast buffer; we
        // subscribed before the work started so the event is in
        // there.
        loop {
            match events_rx.try_recv() {
                Ok(RuntimeEvent::PeerMessageInjected {
                    session_id,
                    from_session_id,
                    message,
                }) => {
                    assert_eq!(session_id, target_session_id);
                    assert_eq!(from_session_id, "peer-session-id");
                    assert_eq!(message, "hello from peer");
                    saw_injected = true;
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        assert!(
            saw_injected,
            "RuntimeEvent::PeerMessageInjected must fire so the front-end renders the peer message"
        );

        // Release the paused adapter and let the original turn finish.
        let _ = resume_tx.send(());
        turn_task.await.expect("paused turn task should complete");

        // Invariant 4: no extra peer-driven turn was queued. After
        // completion the adapter's `appended` log should still be the
        // single peer message — anything else means the mailbox-drain
        // re-delivered.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let appended_after = adapter_for_assert.appended.lock().unwrap().clone();
        assert_eq!(
            appended_after,
            vec!["hello from peer".to_string()],
            "no follow-up peer-driven turn or duplicate inject expected after the held turn ends"
        );
    }

    /// Regression test for the fallback path: when the target's
    /// provider does NOT advertise `live_message_injection`, peer
    /// messages must still reach the session via the legacy mailbox-
    /// drain path. This protects every non-Claude adapter from
    /// silently dropping peer messages once the inject path exists.
    #[tokio::test]
    async fn dispatch_send_falls_back_to_mailbox_when_injection_unsupported() {
        use zenui_provider_api::{RuntimeCall, RuntimeCallOrigin, features_for_kind};

        // FakeAdapter reports `ProviderKind::Codex`, which does NOT
        // advertise `live_message_injection`. Sanity-check that here
        // — if Codex ever gains the flag, this test changes shape.
        assert!(
            !features_for_kind(ProviderKind::Codex).live_message_injection,
            "this test assumes Codex does not support live_message_injection"
        );

        // `PausingAdapter` (kind=Codex) is exactly the right fixture:
        // it pauses execute_turn so we can fire a peer send during
        // the pause; its default `append_user_message` is the trait's
        // no-op (silently returns Ok), but our gate checks the
        // feature flag BEFORE calling it, so we never reach that path.
        let (mid_tx, mid_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let adapter = Arc::new(PausingAdapter {
            mid_turn_tx: tokio::sync::Mutex::new(Some(mid_tx)),
            resume_rx: tokio::sync::Mutex::new(Some(resume_rx)),
        });
        let runtime = Arc::new(RuntimeCore::new(
            vec![adapter],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ));
        runtime.install_self_ref();

        runtime
            .handle_client_message(ClientMessage::StartSession {
                provider: ProviderKind::Codex,
                model: None,
                project_id: None,
            })
            .await;
        let target_session_id = runtime
            .snapshot()
            .await
            .sessions
            .first()
            .expect("session should exist")
            .summary
            .session_id
            .clone();

        let runtime_clone = runtime.clone();
        let sid_clone = target_session_id.clone();
        let turn_task = tokio::spawn(async move {
            runtime_clone
                .handle_client_message(ClientMessage::SendTurn {
                    session_id: sid_clone,
                    input: "go".to_string(),
                    images: Vec::new(),
                    permission_mode: None,
                    reasoning_effort: None,
                    thinking_mode: None,
                })
                .await
        });
        mid_rx.await.expect("adapter should signal mid-turn");

        let peer_origin = RuntimeCallOrigin {
            session_id: "peer-session".to_string(),
            turn_id: "peer-turn".to_string(),
        };
        runtime
            .clone()
            .dispatch_runtime_call_external(
                peer_origin,
                RuntimeCall::Send {
                    session_id: target_session_id.clone(),
                    message: "queue me".to_string(),
                },
            )
            .await
            .expect("dispatch_send should succeed");

        // The mailbox MUST now hold the peer message — Codex doesn't
        // support live injection, so we fell through to enqueue.
        let queued = runtime
            .orchestration_state
            .pop_message(&target_session_id)
            .await
            .expect("peer message must be on mailbox when injection is unsupported");
        assert_eq!(queued.message, "queue me");
        assert_eq!(queued.from_session_id, "peer-session");

        // Cleanup: release the paused turn so the test exits cleanly.
        let _ = resume_tx.send(());
        let _ = turn_task.await;
    }

    // ----------------------------------------------------------------
    // Defer-on-busy tests for `spawn_or_defer_fire`
    //
    // These exercise the addendum behavior added so wakeup/cron fires
    // landing while a turn is already running don't surface a stray
    // synthetic user bubble. We poke `active_sinks` directly to
    // simulate "session busy" without standing up a real long-running
    // turn — the unit-of-work here is just the queue manipulation
    // and dedup logic, not the Tokio adapter machinery.
    // ----------------------------------------------------------------

    fn make_runtime() -> Arc<RuntimeCore> {
        Arc::new(RuntimeCore::new(
            vec![Arc::new(FakeAdapter)],
            Arc::new(OrchestrationService::new()),
            Arc::new(PersistenceService::in_memory().expect("in-memory db should initialize")),
            Arc::new(zenui_checkpoints::NoopCheckpointStore),
            None,
            "/tmp/zenui-test/threads".to_string(),
            "test-app".to_string(),
        ))
    }

    /// Mark a session "busy" by inserting a dummy `TurnEventSink` into
    /// `active_sinks`. The receiver is leaked into `_keepalive` so the
    /// channel stays open for the duration of the test (closing it
    /// would cause `sink.send` to silently drop, but we don't actually
    /// drive the sink — we just need the entry present so the busy
    /// check in `spawn_or_defer_fire` returns true).
    async fn mark_session_busy(runtime: &Arc<RuntimeCore>, session_id: &str) -> SinkKeepalive {
        let (tx, rx) = tokio::sync::mpsc::channel::<ProviderTurnEvent>(8);
        let sink = TurnEventSink::new(tx);
        runtime
            .active_sinks
            .lock()
            .await
            .insert(session_id.to_string(), sink);
        SinkKeepalive { _rx: rx }
    }

    /// Holds the receiver half of the dummy sink's channel so it stays
    /// open. Drop = close = sink sends become no-ops (which is fine,
    /// but be explicit by parking the rx for the duration of the test).
    struct SinkKeepalive {
        _rx: tokio::sync::mpsc::Receiver<ProviderTurnEvent>,
    }

    fn wakeup_fire(wakeup_id: &str, prompt: &str) -> crate::orchestration::DeferredFire {
        crate::orchestration::DeferredFire {
            kind: crate::orchestration::DeferredFireKind::Wakeup {
                wakeup_id: wakeup_id.to_string(),
            },
            prompt: prompt.to_string(),
        }
    }

    fn cron_fire(cron_id: &str, prompt: &str) -> crate::orchestration::DeferredFire {
        crate::orchestration::DeferredFire {
            kind: crate::orchestration::DeferredFireKind::Cron {
                cron_id: cron_id.to_string(),
            },
            prompt: prompt.to_string(),
        }
    }

    #[tokio::test]
    async fn spawn_or_defer_enqueues_when_busy() {
        let runtime = make_runtime();
        let session_id = "s-busy";
        let _keep = mark_session_busy(&runtime, session_id).await;

        runtime
            .spawn_or_defer_fire(session_id.to_string(), wakeup_fire("w-1", "tick"))
            .await;

        let popped = runtime
            .pop_deferred_fire(session_id)
            .await
            .expect("busy session should have queued the fire");
        assert_eq!(popped.prompt, "tick");
        assert!(matches!(
            popped.kind,
            crate::orchestration::DeferredFireKind::Wakeup { .. }
        ));
        // Queue should be empty now.
        assert!(runtime.pop_deferred_fire(session_id).await.is_none());
    }

    #[tokio::test]
    async fn cron_coalesces_duplicate_ids_while_busy() {
        let runtime = make_runtime();
        let session_id = "s-cron-busy";
        let _keep = mark_session_busy(&runtime, session_id).await;

        // Three fires for the same cron during a single busy window.
        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-1", "tick A"))
            .await;
        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-1", "tick B"))
            .await;
        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-1", "tick C"))
            .await;

        let first = runtime
            .pop_deferred_fire(session_id)
            .await
            .expect("first tick should have queued");
        assert_eq!(
            first.prompt, "tick A",
            "the first tick wins; later are dropped"
        );
        assert!(
            runtime.pop_deferred_fire(session_id).await.is_none(),
            "no further entries — coalescing dropped ticks B and C"
        );
    }

    #[tokio::test]
    async fn distinct_crons_do_not_coalesce() {
        // Two different cron rows firing while busy should both queue —
        // dedup is per cron_id, not per session.
        let runtime = make_runtime();
        let session_id = "s-multi-cron";
        let _keep = mark_session_busy(&runtime, session_id).await;

        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-A", "from A"))
            .await;
        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-B", "from B"))
            .await;

        let one = runtime.pop_deferred_fire(session_id).await.unwrap();
        let two = runtime.pop_deferred_fire(session_id).await.unwrap();
        assert_eq!(one.prompt, "from A");
        assert_eq!(two.prompt, "from B");
    }

    #[tokio::test]
    async fn wakeups_do_not_coalesce_even_with_same_prompt() {
        // Wakeups are one-shot by construction (each has a unique
        // wakeup_id from `Uuid::new_v4`) and must never dedup. Belt-
        // and-braces: even if two arrive with the same prompt and the
        // session is busy, both queue.
        let runtime = make_runtime();
        let session_id = "s-wake";
        let _keep = mark_session_busy(&runtime, session_id).await;

        runtime
            .spawn_or_defer_fire(session_id.to_string(), wakeup_fire("w-1", "same prompt"))
            .await;
        runtime
            .spawn_or_defer_fire(session_id.to_string(), wakeup_fire("w-2", "same prompt"))
            .await;

        assert!(runtime.pop_deferred_fire(session_id).await.is_some());
        assert!(runtime.pop_deferred_fire(session_id).await.is_some());
        assert!(runtime.pop_deferred_fire(session_id).await.is_none());
    }

    #[tokio::test]
    async fn clear_deferred_fires_drops_queue() {
        let runtime = make_runtime();
        let session_id = "s-clear";
        let _keep = mark_session_busy(&runtime, session_id).await;

        runtime
            .spawn_or_defer_fire(session_id.to_string(), wakeup_fire("w-1", "p1"))
            .await;
        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-1", "p2"))
            .await;

        runtime.clear_deferred_fires_for_session(session_id).await;
        assert!(
            runtime.pop_deferred_fire(session_id).await.is_none(),
            "clear must drop every queued fire for the session"
        );
    }

    #[tokio::test]
    async fn purge_deferred_cron_fires_drops_only_matching_cron() {
        // Mixed queue: cron c-A, wakeup w-1, cron c-B. Purging c-A
        // must remove only c-A's entry; the wakeup and c-B stay.
        let runtime = make_runtime();
        let session_id = "s-purge";
        let _keep = mark_session_busy(&runtime, session_id).await;

        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-A", "from A"))
            .await;
        runtime
            .spawn_or_defer_fire(session_id.to_string(), wakeup_fire("w-1", "from W"))
            .await;
        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-B", "from B"))
            .await;

        runtime.purge_deferred_cron_fires(session_id, "c-A").await;

        // Drain the queue and assert only the wakeup and c-B remain,
        // in the same FIFO order they were enqueued.
        let one = runtime.pop_deferred_fire(session_id).await.unwrap();
        let two = runtime.pop_deferred_fire(session_id).await.unwrap();
        assert!(runtime.pop_deferred_fire(session_id).await.is_none());
        assert_eq!(one.prompt, "from W");
        assert_eq!(two.prompt, "from B");
    }

    #[tokio::test]
    async fn purge_deferred_cron_fires_unknown_id_is_noop() {
        // CronDelete on an id that was never queued must not panic and
        // must leave the existing queue untouched.
        let runtime = make_runtime();
        let session_id = "s-purge-noop";
        let _keep = mark_session_busy(&runtime, session_id).await;

        runtime
            .spawn_or_defer_fire(session_id.to_string(), cron_fire("c-real", "p"))
            .await;
        runtime
            .purge_deferred_cron_fires(session_id, "c-doesnt-exist")
            .await;

        let kept = runtime.pop_deferred_fire(session_id).await.unwrap();
        assert_eq!(kept.prompt, "p");
    }

    #[test]
    fn deferred_fire_dedup_keys() {
        // Sanity: source/dedup_key behave per spec.
        let w = wakeup_fire("w-1", "p");
        assert_eq!(w.source(), TurnSource::Wakeup);
        assert!(w.dedup_key().is_none());

        let c = cron_fire("c-1", "p");
        assert_eq!(c.source(), TurnSource::Cron);
        assert_eq!(c.dedup_key(), Some("c-1"));
    }
}
