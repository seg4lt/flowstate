use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use uuid::Uuid;
use zenui_provider_api::{
    RuntimeCallError, TerminalActivityState, TerminalReadResult, TerminalSessionInfo,
    TerminalSnapshotResult,
};

const TERMINAL_SCROLLBACK_ROWS: usize = 2_000;

#[derive(Debug, Clone)]
pub struct TerminalOpenRequest {
    pub cwd: Option<String>,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    pub visible: bool,
    pub agent_writable: bool,
    pub owner: String,
}

#[derive(Default)]
pub struct TerminalManager {
    sessions: Mutex<HashMap<String, Arc<TerminalSession>>>,
}

struct TerminalSession {
    meta: Mutex<TerminalMeta>,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
    state: Mutex<TerminalState>,
    changed: Condvar,
}

struct TerminalMeta {
    terminal_id: String,
    cwd: String,
    command: String,
    args: Vec<String>,
    owner: String,
    visible: bool,
    agent_writable: bool,
    created_at: String,
}

struct TerminalState {
    raw_output: Vec<u8>,
    transcript: String,
    render: TerminalRenderState,
    running: bool,
    exit_code: Option<i32>,
    activity_state: TerminalActivityState,
    title: Option<String>,
    updated_at: String,
}

struct TerminalRenderState {
    parser: vt100::Parser,
    version: u64,
}

#[derive(Debug, Clone)]
pub struct TerminalRawReadResult {
    pub terminal_id: String,
    pub bytes: Vec<u8>,
    pub next_offset: u64,
    pub running: bool,
    pub exit_code: Option<i32>,
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        let _ = self.child.lock().unwrap().kill();
    }
}

impl TerminalManager {
    pub fn open(&self, request: TerminalOpenRequest) -> Result<String, RuntimeCallError> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: request.rows.unwrap_or(24),
                cols: request.cols.unwrap_or(80),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(internal)?;

        let command =
            normalize_shell_command(request.command.clone()).unwrap_or_else(default_shell);
        let mut cmd = CommandBuilder::new(&command);
        let args: Vec<String> = if should_spawn_as_login_shell(&request, &command) {
            login_shell_args_for(&command)
                .iter()
                .map(|s| (*s).to_string())
                .chain(request.args.iter().cloned())
                .collect()
        } else {
            request.args.clone()
        };
        cmd.args(args.iter().map(String::as_str));
        let cwd = request
            .cwd
            .filter(|s| !s.is_empty())
            .or_else(|| {
                std::env::current_dir()
                    .ok()
                    .map(|p| p.to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| ".".to_string());
        cmd.cwd(&cwd);
        for (key, value) in std::env::vars() {
            cmd.env(key, value);
        }
        for (key, value) in &request.env {
            cmd.env(key, value);
        }
        insert_terminal_env(&mut cmd);

        let child = pair.slave.spawn_command(cmd).map_err(internal)?;
        drop(pair.slave);

        let reader = pair.master.try_clone_reader().map_err(internal)?;
        let writer = pair.master.take_writer().map_err(internal)?;
        let now = Utc::now().to_rfc3339();
        let terminal_id = format!("term_{}", Uuid::new_v4().simple());
        let session = Arc::new(TerminalSession {
            meta: Mutex::new(TerminalMeta {
                terminal_id: terminal_id.clone(),
                cwd,
                command,
                args: request.args,
                owner: request.owner,
                visible: request.visible,
                agent_writable: request.agent_writable,
                created_at: now.clone(),
            }),
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            child: Mutex::new(child),
            state: Mutex::new(TerminalState {
                raw_output: Vec::new(),
                transcript: String::new(),
                render: TerminalRenderState::new(
                    request.rows.unwrap_or(24),
                    request.cols.unwrap_or(80),
                ),
                running: true,
                exit_code: None,
                activity_state: TerminalActivityState::Idle,
                title: None,
                updated_at: now,
            }),
            changed: Condvar::new(),
        });

        self.sessions
            .lock()
            .unwrap()
            .insert(terminal_id.clone(), session.clone());
        spawn_reader(session, reader);
        Ok(terminal_id)
    }

    pub fn list(&self) -> Vec<TerminalSessionInfo> {
        self.sessions
            .lock()
            .unwrap()
            .values()
            .map(|session| session.info())
            .collect()
    }

    pub fn contains(&self, terminal_id: &str) -> bool {
        self.sessions.lock().unwrap().contains_key(terminal_id)
    }

    pub fn write(
        &self,
        terminal_id: &str,
        text: &str,
        submit: Option<bool>,
    ) -> Result<u64, RuntimeCallError> {
        let session = self.get(terminal_id)?;
        if !session.meta.lock().unwrap().agent_writable {
            return Err(RuntimeCallError::PermissionDenied);
        }
        let bytes = decode_terminal_write_text(text, submit);
        session.write_bytes(&bytes)?;
        Ok(bytes.len() as u64)
    }

    pub fn write_unchecked(&self, terminal_id: &str, data: &[u8]) -> Result<(), RuntimeCallError> {
        self.get(terminal_id)?.write_bytes(data)
    }

    pub fn resize(&self, terminal_id: &str, cols: u16, rows: u16) -> Result<(), RuntimeCallError> {
        let session = self.get(terminal_id)?;
        session
            .master
            .lock()
            .unwrap()
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(internal)?;
        let mut state = session.state.lock().unwrap();
        state.render.resize(rows, cols);
        state.render.version = state.render.version.saturating_add(1);
        state.updated_at = Utc::now().to_rfc3339();
        session.changed.notify_all();
        Ok(())
    }

    pub fn read(
        &self,
        terminal_id: &str,
        offset: u64,
    ) -> Result<TerminalReadResult, RuntimeCallError> {
        let session = self.get(terminal_id)?;
        Ok(session.read_from(offset))
    }

    pub fn await_change(
        &self,
        terminal_id: &str,
        offset: u64,
        timeout_ms: u64,
    ) -> Result<TerminalReadResult, RuntimeCallError> {
        let session = self.get(terminal_id)?;
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.min(600_000));
        let mut state = session.state.lock().unwrap();
        let initial_activity = state.activity_state;
        let initial_render_version = state.render.version;
        while state.transcript.len() as u64 <= offset
            && state.running
            && state.activity_state == initial_activity
            && state.render.version == initial_render_version
        {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let wait = deadline.saturating_duration_since(now);
            let (next, timeout) = session.changed.wait_timeout(state, wait).unwrap();
            state = next;
            if timeout.timed_out() {
                break;
            }
        }
        Ok(session.read_from_locked(offset, &state))
    }

    pub fn read_raw(
        &self,
        terminal_id: &str,
        offset: u64,
    ) -> Result<TerminalRawReadResult, RuntimeCallError> {
        Ok(self.get(terminal_id)?.read_raw_from(offset))
    }

    pub fn snapshot(&self, terminal_id: &str) -> Result<TerminalSnapshotResult, RuntimeCallError> {
        Ok(self.get(terminal_id)?.snapshot())
    }

    pub fn await_raw_change(
        &self,
        terminal_id: &str,
        offset: u64,
        timeout_ms: u64,
    ) -> Result<TerminalRawReadResult, RuntimeCallError> {
        let session = self.get(terminal_id)?;
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.min(600_000));
        let mut state = session.state.lock().unwrap();
        while state.raw_output.len() as u64 <= offset && state.running {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let wait = deadline.saturating_duration_since(now);
            let (next, timeout) = session.changed.wait_timeout(state, wait).unwrap();
            state = next;
            if timeout.timed_out() {
                break;
            }
        }
        Ok(session.read_raw_from_locked(offset, &state))
    }

    pub fn kill(&self, terminal_id: &str) -> Result<(), RuntimeCallError> {
        let session = self
            .sessions
            .lock()
            .unwrap()
            .remove(terminal_id)
            .ok_or_else(|| RuntimeCallError::SessionNotFound {
                session_id: terminal_id.to_string(),
            })?;
        let _ = session.child.lock().unwrap().kill();
        let mut state = session.state.lock().unwrap();
        state.running = false;
        state.updated_at = Utc::now().to_rfc3339();
        session.changed.notify_all();
        Ok(())
    }

    pub fn kill_all(&self) {
        let sessions: Vec<_> = {
            let mut map = self.sessions.lock().unwrap();
            map.drain().map(|(_, session)| session).collect()
        };
        for session in sessions {
            let _ = session.child.lock().unwrap().kill();
            let mut state = session.state.lock().unwrap();
            state.running = false;
            state.updated_at = Utc::now().to_rfc3339();
            session.changed.notify_all();
        }
    }

    fn get(&self, terminal_id: &str) -> Result<Arc<TerminalSession>, RuntimeCallError> {
        self.sessions
            .lock()
            .unwrap()
            .get(terminal_id)
            .cloned()
            .ok_or_else(|| RuntimeCallError::SessionNotFound {
                session_id: terminal_id.to_string(),
            })
    }
}

impl TerminalSession {
    fn write_bytes(&self, data: &[u8]) -> Result<(), RuntimeCallError> {
        let mut writer = self.writer.lock().unwrap();
        writer.write_all(data).map_err(internal)?;
        writer.flush().map_err(internal)
    }

    fn info(&self) -> TerminalSessionInfo {
        let meta = self.meta.lock().unwrap();
        let state = self.state.lock().unwrap();
        TerminalSessionInfo {
            terminal_id: meta.terminal_id.clone(),
            cwd: meta.cwd.clone(),
            title: state.title.clone(),
            command: meta.command.clone(),
            args: meta.args.clone(),
            owner: meta.owner.clone(),
            visible: meta.visible,
            agent_writable: meta.agent_writable,
            running: state.running,
            activity_state: state.activity_state,
            transcript_offset: state.transcript.len() as u64,
            exit_code: state.exit_code,
            created_at: meta.created_at.clone(),
            updated_at: state.updated_at.clone(),
        }
    }

    fn read_from(&self, offset: u64) -> TerminalReadResult {
        let state = self.state.lock().unwrap();
        self.read_from_locked(offset, &state)
    }

    fn read_from_locked(&self, offset: u64, state: &TerminalState) -> TerminalReadResult {
        let start = (offset as usize).min(state.transcript.len());
        TerminalReadResult {
            terminal_id: self.meta.lock().unwrap().terminal_id.clone(),
            text: state.transcript[start..].to_string(),
            next_offset: state.transcript.len() as u64,
            activity_state: state.activity_state,
            running: state.running,
            exit_code: state.exit_code,
        }
    }

    fn read_raw_from(&self, offset: u64) -> TerminalRawReadResult {
        let state = self.state.lock().unwrap();
        self.read_raw_from_locked(offset, &state)
    }

    fn read_raw_from_locked(&self, offset: u64, state: &TerminalState) -> TerminalRawReadResult {
        let start = (offset as usize).min(state.raw_output.len());
        TerminalRawReadResult {
            terminal_id: self.meta.lock().unwrap().terminal_id.clone(),
            bytes: state.raw_output[start..].to_vec(),
            next_offset: state.raw_output.len() as u64,
            running: state.running,
            exit_code: state.exit_code,
        }
    }

    fn snapshot(&self) -> TerminalSnapshotResult {
        let state = self.state.lock().unwrap();
        TerminalSnapshotResult {
            terminal_id: self.meta.lock().unwrap().terminal_id.clone(),
            screen_text: state.render.screen_text(),
            scrollback_text: state.render.scrollback_text(),
            render_version: state.render.version,
            raw_offset: state.raw_output.len() as u64,
            transcript_offset: state.transcript.len() as u64,
            activity_state: state.activity_state,
            alternate_screen: state.render.alternate_screen(),
            running: state.running,
            exit_code: state.exit_code,
        }
    }
}

impl TerminalRenderState {
    fn new(rows: u16, cols: u16) -> Self {
        Self {
            parser: vt100::Parser::new(rows, cols, TERMINAL_SCROLLBACK_ROWS),
            version: 0,
        }
    }

    fn process(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
        self.version = self.version.saturating_add(1);
    }

    fn resize(&mut self, rows: u16, cols: u16) {
        self.parser.screen_mut().set_size(rows, cols);
    }

    fn screen_text(&self) -> String {
        trim_terminal_text(self.parser.screen().contents())
    }

    fn scrollback_text(&self) -> String {
        let screen = self.parser.screen();
        if screen.alternate_screen() {
            return String::new();
        }
        let max_scrollback = max_scrollback(screen);
        if max_scrollback == 0 {
            return String::new();
        }
        let (rows, cols) = screen.size();
        let rows = usize::from(rows.max(1));
        let mut chunks = Vec::new();
        let mut offset = max_scrollback;
        while offset > 0 {
            let mut view = screen.clone();
            view.set_scrollback(offset);
            let take_rows = offset.min(rows);
            for row in view.rows(0, cols).take(take_rows) {
                chunks.push(row);
            }
            offset = offset.saturating_sub(rows);
        }
        trim_terminal_text(chunks.join("\n"))
    }

    fn alternate_screen(&self) -> bool {
        self.parser.screen().alternate_screen()
    }
}

fn max_scrollback(screen: &vt100::Screen) -> usize {
    let mut view = screen.clone();
    view.set_scrollback(usize::MAX);
    view.scrollback()
}

fn trim_terminal_text(mut text: String) -> String {
    while text.ends_with(['\n', '\r']) {
        text.pop();
    }
    text
}

fn spawn_reader(session: Arc<TerminalSession>, mut reader: Box<dyn Read + Send>) {
    std::thread::Builder::new()
        .name("flowstate-terminal-reader".to_string())
        .spawn(move || {
            let mut parser = TerminalOutputParser::default();
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let parsed = parser.feed(&buf[..n]);
                        let mut state = session.state.lock().unwrap();
                        state.raw_output.extend_from_slice(&buf[..n]);
                        state.render.process(&buf[..n]);
                        if !parsed.text.is_empty() {
                            append_transcript(&mut state.transcript, &parsed.text);
                            if state.activity_state == TerminalActivityState::NeedsAttention {
                                state.activity_state = TerminalActivityState::Loading;
                            }
                        }
                        if let Some(title) = parsed.title {
                            state.title = Some(title);
                        }
                        for event in parsed.events {
                            state.activity_state = apply_event(state.activity_state, event);
                        }
                        state.updated_at = Utc::now().to_rfc3339();
                        session.changed.notify_all();
                    }
                    Err(_) => break,
                }
            }
            let mut state = session.state.lock().unwrap();
            state.running = false;
            state.updated_at = Utc::now().to_rfc3339();
            session.changed.notify_all();
        })
        .expect("spawn terminal reader");
}

#[derive(Default)]
struct TerminalOutputParser {
    mode: ParserMode,
    osc: Vec<u8>,
    dcs: Vec<u8>,
}

#[derive(Default)]
enum ParserMode {
    #[default]
    Normal,
    Escape,
    Osc,
    OscSt,
    Csi,
    Dcs,
    DcsSt,
}

#[derive(Default)]
struct ParsedChunk {
    text: String,
    title: Option<String>,
    events: Vec<TerminalEvent>,
}

enum TerminalEvent {
    Progress(u8),
    Notify(String),
    Bell,
}

impl TerminalOutputParser {
    fn feed(&mut self, input: &[u8]) -> ParsedChunk {
        let mut out = Vec::new();
        let mut parsed = ParsedChunk::default();
        for &byte in input {
            match self.mode {
                ParserMode::Normal => {
                    if byte == 0x1b {
                        self.mode = ParserMode::Escape;
                    } else if byte == 0x07 {
                        parsed.events.push(TerminalEvent::Bell);
                    } else {
                        out.push(byte);
                    }
                }
                ParserMode::Escape => match byte {
                    b']' => {
                        self.osc.clear();
                        self.mode = ParserMode::Osc;
                    }
                    b'[' => self.mode = ParserMode::Csi,
                    b'P' => {
                        self.dcs.clear();
                        self.mode = ParserMode::Dcs;
                    }
                    _ => {
                        out.push(0x1b);
                        out.push(byte);
                        self.mode = ParserMode::Normal;
                    }
                },
                ParserMode::Osc => {
                    if byte == 0x07 {
                        apply_osc(&self.osc, &mut parsed);
                        self.mode = ParserMode::Normal;
                    } else if byte == 0x1b {
                        self.mode = ParserMode::OscSt;
                    } else {
                        self.osc.push(byte);
                    }
                }
                ParserMode::OscSt => {
                    if byte == b'\\' {
                        apply_osc(&self.osc, &mut parsed);
                    }
                    self.mode = ParserMode::Normal;
                }
                ParserMode::Csi => {
                    if (0x40..=0x7e).contains(&byte) {
                        self.mode = ParserMode::Normal;
                    }
                }
                ParserMode::Dcs => {
                    if byte == 0x1b {
                        self.mode = ParserMode::DcsSt;
                    } else {
                        self.dcs.push(byte);
                    }
                }
                ParserMode::DcsSt => {
                    if byte == b'\\' {
                        apply_dcs(&self.dcs, &mut parsed);
                        self.mode = ParserMode::Normal;
                    } else {
                        self.dcs.push(0x1b);
                        self.dcs.push(byte);
                        self.mode = ParserMode::Dcs;
                    }
                }
            }
        }
        parsed.text = String::from_utf8_lossy(&out).into_owned();
        parsed
    }
}

fn apply_dcs(raw: &[u8], parsed: &mut ParsedChunk) {
    let Some(rest) = raw.strip_prefix(b"tmux;") else {
        return;
    };
    let mut unescaped = Vec::with_capacity(rest.len());
    let mut i = 0;
    while i < rest.len() {
        if rest[i] == 0x1b && rest.get(i + 1) == Some(&0x1b) {
            unescaped.push(0x1b);
            i += 2;
        } else {
            unescaped.push(rest[i]);
            i += 1;
        }
    }
    if unescaped.starts_with(&[0x1b, b']']) {
        if let Some(end) = unescaped.iter().position(|b| *b == 0x07) {
            apply_osc(&unescaped[2..end], parsed);
        }
    }
}

fn apply_osc(raw: &[u8], parsed: &mut ParsedChunk) {
    let payload = String::from_utf8_lossy(raw);
    let parts: Vec<&str> = payload.split(';').collect();
    match parts.as_slice() {
        ["0" | "1" | "2", title @ ..] => parsed.title = Some(title.join(";")),
        ["9", "4", state, ..] => {
            if let Ok(state) = state.parse::<u8>() {
                parsed.events.push(TerminalEvent::Progress(state));
            }
        }
        ["9", body @ ..] => parsed.events.push(TerminalEvent::Notify(body.join(";"))),
        ["777", "notify", rest @ ..] | ["99", rest @ ..] => {
            parsed.events.push(TerminalEvent::Notify(rest.join(";")));
        }
        _ => {}
    }
}

fn apply_event(previous: TerminalActivityState, event: TerminalEvent) -> TerminalActivityState {
    match event {
        TerminalEvent::Progress(1 | 3) => TerminalActivityState::Loading,
        TerminalEvent::Progress(0) => {
            if matches!(
                previous,
                TerminalActivityState::Loading | TerminalActivityState::NeedsAttention
            ) {
                TerminalActivityState::Completed
            } else {
                previous
            }
        }
        TerminalEvent::Progress(2) => TerminalActivityState::Error,
        TerminalEvent::Progress(4) => TerminalActivityState::NeedsAttention,
        TerminalEvent::Progress(_) => previous,
        TerminalEvent::Notify(message) => {
            let lower = message.to_ascii_lowercase();
            if lower.contains("complete")
                || lower.contains("finished")
                || lower.contains(" done")
                || lower.ends_with("done")
                || lower.contains("success")
            {
                TerminalActivityState::Completed
            } else if lower.contains("approv")
                || lower.contains("permission")
                || lower.contains("confirm")
                || lower.contains("waiting")
                || lower.contains("input")
                || lower.contains("question")
            {
                TerminalActivityState::NeedsAttention
            } else {
                previous
            }
        }
        TerminalEvent::Bell => {
            if matches!(
                previous,
                TerminalActivityState::Loading | TerminalActivityState::Completed
            ) {
                TerminalActivityState::NeedsAttention
            } else {
                previous
            }
        }
    }
}

/// Minimum normalized size before treating a chunk as a scroll redraw duplicate.
const MIN_DEDUP_FRAME_CHARS: usize = 200;

/// Append PTY text to the orchestration transcript, dropping TUI scroll redraws and
/// overlapping suffix/prefix repeats (common in Copilot / Claude full-screen UIs).
fn append_transcript(transcript: &mut String, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    if transcript.ends_with(chunk) {
        return;
    }
    if is_redundant_tui_frame(transcript, chunk) {
        return;
    }
    let overlap = suffix_prefix_overlap(transcript, chunk);
    if overlap > 0 {
        if overlap >= chunk.len() {
            return;
        }
        if chunk.is_char_boundary(overlap) {
            transcript.push_str(&chunk[overlap..]);
            return;
        }
    }
    transcript.push_str(chunk);
}

fn normalize_transcript_key(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_redundant_tui_frame(transcript: &str, chunk: &str) -> bool {
    let key = normalize_transcript_key(chunk);
    if key.chars().count() < MIN_DEDUP_FRAME_CHARS {
        return false;
    }
    normalize_transcript_key(transcript).contains(&key)
}

fn suffix_prefix_overlap(base: &str, chunk: &str) -> usize {
    let max = base.len().min(chunk.len());
    for len in (1..=max).rev() {
        if base.is_char_boundary(base.len() - len) && chunk.is_char_boundary(len) {
            if base.ends_with(&chunk[..len]) {
                return len;
            }
        }
    }
    0
}

fn insert_terminal_env(cmd: &mut CommandBuilder) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("FLOWSTATE_TERM", "true");
    // Do not advertise Ghostty/Kitty here — the default frontend renderer
    // was xterm.js, which cannot answer Kitty keyboard queries. Interactive
    // CLIs (`copilot`, `claude`, …) then enable enhanced keyboard mode and
    // every key (including Enter) stops working. The WASM renderer uses
    // Ghostty VT and handles those sequences; identify as flowstate so
    // apps do not assume capabilities the webview may not provide.
    cmd.env("TERM_PROGRAM", "flowstate");
    cmd.env("TERM_PROGRAM_VERSION", "flowstate");
    cmd.env("ConEmuANSI", "ON");
}

fn default_shell() -> String {
    std::env::var("SHELL").unwrap_or_else(|_| {
        if cfg!(windows) {
            "cmd.exe".to_string()
        } else {
            "/bin/sh".to_string()
        }
    })
}

/// Use the user's login shell (same as Terminal.app / VS Code) so
/// `.zprofile` / `.profile` / mise / nvm / Homebrew run before the
/// first prompt — not just `.zshrc` on a non-login interactive shell.
fn should_spawn_as_login_shell(request: &TerminalOpenRequest, resolved_shell: &str) -> bool {
    if !request.args.is_empty() {
        return false;
    }
    match request
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => true,
        Some(cmd) if normalize_shell_command(Some(cmd.to_string())).is_none() => true,
        Some(cmd) if shell_basename(cmd) == shell_basename(resolved_shell) => true,
        _ => false,
    }
}

fn shell_basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn login_shell_args_for(shell: &str) -> &'static [&'static str] {
    if cfg!(windows) {
        return &[];
    }
    match shell_basename(shell) {
        "fish" => &["--login"],
        _ => &["-l"],
    }
}

/// Agents often send `\\r\\n` as four literal characters in JSON. Decode
/// common C-style escapes so Enter and control sequences reach the PTY.
///
/// - explicit `submit: true` appends `\r` after text
/// - explicit `submit: false` leaves `\n` as newline-only input
/// - omitted `submit` preserves legacy behavior: a trailing newline is Enter
fn decode_terminal_write_text(text: &str, submit: Option<bool>) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            push_utf8_char(&mut out, ch);
            continue;
        }
        match chars.peek().copied() {
            Some('n') => {
                chars.next();
                out.push(b'\n');
            }
            Some('r') => {
                chars.next();
                out.push(b'\r');
            }
            Some('t') => {
                chars.next();
                out.push(b'\t');
            }
            Some('\\') => {
                chars.next();
                out.push(b'\\');
            }
            Some('a') => {
                chars.next();
                out.push(0x07);
            }
            Some('b') => {
                chars.next();
                out.push(0x08);
            }
            Some('e') | Some('E') => {
                chars.next();
                out.push(0x1b);
            }
            Some('x') => {
                chars.next();
                let hi = chars.next().and_then(|c| c.to_digit(16));
                let lo = chars.next().and_then(|c| c.to_digit(16));
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push(((h << 4) | l) as u8);
                } else {
                    out.push(b'\\');
                    out.push(b'x');
                }
            }
            Some('u') => {
                chars.next();
                if chars.peek() == Some(&'{') {
                    chars.next();
                    let mut hex = String::new();
                    while let Some(&c) = chars.peek() {
                        if c == '}' {
                            chars.next();
                            break;
                        }
                        hex.push(c);
                        chars.next();
                    }
                    if let Ok(code) = u32::from_str_radix(&hex, 16) {
                        if let Some(escaped) = char::from_u32(code) {
                            push_utf8_char(&mut out, escaped);
                            continue;
                        }
                    }
                    out.extend_from_slice(b"\\u{");
                    out.extend_from_slice(hex.as_bytes());
                    out.push(b'}');
                } else {
                    let mut hex = String::new();
                    for _ in 0..4 {
                        match chars.peek().copied() {
                            Some(c) if c.is_ascii_hexdigit() => {
                                hex.push(c);
                                chars.next();
                            }
                            _ => break,
                        }
                    }
                    if hex.len() == 4 {
                        if let Ok(code) = u16::from_str_radix(&hex, 16) {
                            if let Some(escaped) = char::from_u32(code as u32) {
                                push_utf8_char(&mut out, escaped);
                                continue;
                            }
                        }
                    }
                    out.extend_from_slice(b"\\u");
                    out.extend_from_slice(hex.as_bytes());
                }
            }
            _ => out.push(b'\\'),
        }
    }
    finalize_terminal_write_bytes(out, submit)
}

fn finalize_terminal_write_bytes(mut bytes: Vec<u8>, submit: Option<bool>) -> Vec<u8> {
    if bytes.ends_with(b"\r\n") || bytes.ends_with(b"\r") {
        return bytes;
    }
    match submit {
        Some(false) => bytes,
        Some(true) => {
            if bytes.ends_with(b"\n") {
                bytes.pop();
            }
            bytes.push(b'\r');
            bytes
        }
        None => {
            if bytes.ends_with(b"\n") {
                bytes.pop();
                bytes.push(b'\r');
            }
            bytes
        }
    }
}

fn push_utf8_char(out: &mut Vec<u8>, ch: char) {
    let mut buf = [0u8; 4];
    let encoded = ch.encode_utf8(&mut buf);
    out.extend_from_slice(encoded.as_bytes());
}

/// Bare `bash`/`sh` from agents should use the user's login shell (`$SHELL`).
fn normalize_shell_command(command: Option<String>) -> Option<String> {
    match command {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            match trimmed {
                "bash" | "/bin/bash" | "sh" | "/bin/sh" => None,
                other => Some(other.to_string()),
            }
        }
    }
}

fn internal(error: impl std::fmt::Display) -> RuntimeCallError {
    RuntimeCallError::Internal {
        message: error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_shell_args_for_posix_shells() {
        assert_eq!(login_shell_args_for("/bin/zsh"), &["-l"]);
        assert_eq!(login_shell_args_for("/opt/homebrew/bin/fish"), &["--login"]);
    }

    #[test]
    fn should_use_login_shell_for_default_user_terminal() {
        let req = TerminalOpenRequest {
            cwd: None,
            command: None,
            args: vec![],
            env: BTreeMap::new(),
            cols: None,
            rows: None,
            visible: true,
            agent_writable: false,
            owner: "user".into(),
        };
        assert!(should_spawn_as_login_shell(&req, "/bin/zsh"));
    }

    #[test]
    fn should_not_add_login_flags_when_args_present() {
        let req = TerminalOpenRequest {
            cwd: None,
            command: None,
            args: vec!["-lc".into(), "echo hi".into()],
            env: BTreeMap::new(),
            cols: None,
            rows: None,
            visible: true,
            agent_writable: true,
            owner: "agent".into(),
        };
        assert!(!should_spawn_as_login_shell(&req, "/bin/zsh"));
    }

    #[test]
    fn parser_strips_ansi_and_tracks_osc_activity_across_chunks() {
        let mut parser = TerminalOutputParser::default();
        let first = parser.feed(b"\x1b]9;4;3\x07hello \x1b[31mred");
        assert_eq!(first.text, "hello red");
        assert!(matches!(
            first.events.as_slice(),
            [TerminalEvent::Progress(3)]
        ));
        let second = parser.feed(b"\x1b]9;4;0\x07");
        assert!(second.text.is_empty());
        assert!(matches!(
            second.events.as_slice(),
            [TerminalEvent::Progress(0)]
        ));
    }

    #[test]
    fn parser_handles_codex_tmux_wrapped_osc9() {
        let mut parser = TerminalOutputParser::default();
        let parsed = parser.feed(b"\x1bPtmux;\x1b\x1b]9;Approval requested: git status\x07\x1b\\");
        assert!(parsed.text.is_empty());
        assert!(matches!(
            parsed.events.as_slice(),
            [TerminalEvent::Notify(message)] if message == "Approval requested: git status"
        ));
    }

    #[test]
    fn spawned_terminal_receives_agent_notification_env() {
        if cfg!(windows) {
            return;
        }

        let manager = TerminalManager::default();
        let terminal_id = manager
            .open(TerminalOpenRequest {
                cwd: None,
                command: Some("/bin/sh".to_string()),
                args: vec![
                    "-lc".to_string(),
                    "printf '%s|%s|%s\\n' \"$TERM_PROGRAM\" \"$TERM_PROGRAM_VERSION\" \"$ConEmuANSI\""
                        .to_string(),
                ],
                env: BTreeMap::new(),
                cols: Some(80),
                rows: Some(24),
                visible: false,
                agent_writable: false,
                owner: "test".to_string(),
            })
            .unwrap();

        let mut read = manager.await_change(&terminal_id, 0, 5_000).unwrap();
        let mut transcript = read.text.clone();
        while read.running {
            read = manager
                .await_change(&terminal_id, read.next_offset, 5_000)
                .unwrap();
            transcript.push_str(&read.text);
        }

        assert!(
            transcript.contains("flowstate|flowstate|ON"),
            "terminal env missing agent notification markers:\n{transcript}"
        );
    }

    #[test]
    fn append_transcript_skips_duplicate_tui_frame_with_different_wrapping() {
        let first = "Since the user asked me to write it, I will create SPEC.md with +655 lines summarizing the project. \
            Same tools, same response, listing the directory, reading README, reading CONTRIBUTING, thinking through the spec.";
        let second = "Since the user  asked me to write  it, I will  create SPEC.md  with +655  lines summarizing  the project.  \
            Same tools, same response, listing the directory, reading README, reading CONTRIBUTING, thinking through the spec.";
        let mut transcript = String::new();
        append_transcript(&mut transcript, first);
        assert_eq!(transcript, first);
        append_transcript(&mut transcript, second);
        assert_eq!(transcript, first);
    }

    #[test]
    fn append_transcript_appends_only_non_overlapping_suffix() {
        let mut transcript = String::from("hello world");
        append_transcript(&mut transcript, "world!");
        assert_eq!(transcript, "hello world!");
    }

    #[test]
    fn append_transcript_keeps_incremental_unique_output() {
        let mut transcript = String::new();
        append_transcript(&mut transcript, "line one\n");
        append_transcript(&mut transcript, "line two\n");
        assert_eq!(transcript, "line one\nline two\n");
    }

    #[test]
    fn render_state_tracks_cursor_addressed_redraws_without_duplicates() {
        let mut render = TerminalRenderState::new(4, 24);
        render.process(b"Status: loading\nAnswer: pending");
        assert!(render.screen_text().contains("Answer: pending"));

        render.process(b"\x1b[2;1HAnswer: complete\x1b[K");
        let screen = render.screen_text();
        assert!(screen.contains("Status: loading"), "{screen:?}");
        assert!(screen.contains("Answer: complete"), "{screen:?}");
        assert!(!screen.contains("pending"), "{screen:?}");
        assert_eq!(screen.matches("Answer:").count(), 1, "{screen:?}");
    }

    #[test]
    fn render_state_reports_alternate_screen_context_separately() {
        let mut render = TerminalRenderState::new(4, 24);
        render.process(b"shell output\n");
        render.process(b"\x1b[?1049hTUI frame");
        assert!(render.alternate_screen());
        assert!(render.screen_text().contains("TUI frame"));
        assert!(render.scrollback_text().is_empty());

        render.process(b"\x1b[?1049lback");
        assert!(!render.alternate_screen());
        assert!(render.screen_text().contains("shell output"));
    }

    #[test]
    fn decode_terminal_write_unescapes_crlf_and_controls() {
        let bytes = decode_terminal_write_text("hello\\r\\n\\x1b[B", Some(false));
        assert_eq!(
            bytes,
            b"hello\r\n\x1b[B".as_slice(),
            "got {:?}",
            String::from_utf8_lossy(&bytes)
        );
    }

    #[test]
    fn decode_terminal_write_preserves_literal_backslash_when_unknown() {
        let bytes = decode_terminal_write_text("a\\z", Some(false));
        assert_eq!(bytes, b"a\\z".as_slice());
    }

    #[test]
    fn decode_terminal_write_newline_without_submit() {
        let bytes = decode_terminal_write_text("line1\\nline2", Some(false));
        assert_eq!(bytes, b"line1\nline2".as_slice());
    }

    #[test]
    fn decode_terminal_write_submit_appends_cr() {
        let bytes = decode_terminal_write_text("hello", Some(true));
        assert_eq!(bytes, b"hello\r".as_slice());
    }

    #[test]
    fn decode_terminal_write_submit_converts_trailing_lf_to_cr() {
        let bytes = decode_terminal_write_text("hello\\n", Some(true));
        assert_eq!(bytes, b"hello\r".as_slice());
    }

    #[test]
    fn decode_terminal_write_submit_empty_sends_enter() {
        let bytes = decode_terminal_write_text("", Some(true));
        assert_eq!(bytes, b"\r".as_slice());
    }

    #[test]
    fn decode_terminal_write_omitted_submit_keeps_legacy_trailing_lf_as_enter() {
        let bytes = decode_terminal_write_text("hello\\n", None);
        assert_eq!(bytes, b"hello\r".as_slice());
    }

    #[test]
    fn decode_terminal_write_omitted_submit_preserves_internal_lf() {
        let bytes = decode_terminal_write_text("line1\\nline2", None);
        assert_eq!(bytes, b"line1\nline2".as_slice());
    }

    #[test]
    fn write_denied_without_agent_permission() {
        if cfg!(windows) {
            return;
        }

        let manager = TerminalManager::default();
        let terminal_id = manager
            .open(TerminalOpenRequest {
                cwd: None,
                command: Some("/bin/sh".to_string()),
                args: vec!["-lc".to_string(), "sleep 1".to_string()],
                env: BTreeMap::new(),
                cols: Some(80),
                rows: Some(24),
                visible: false,
                agent_writable: false,
                owner: "user".to_string(),
            })
            .unwrap();

        assert!(matches!(
            manager.write(&terminal_id, "echo nope\n", Some(false)),
            Err(RuntimeCallError::PermissionDenied)
        ));
        manager.kill(&terminal_id).unwrap();
    }

    #[test]
    fn real_pty_roundtrip_tracks_completion_and_offsets() {
        if cfg!(windows) {
            return;
        }

        let manager = TerminalManager::default();
        let terminal_id = manager
            .open(TerminalOpenRequest {
                cwd: None,
                command: Some("/bin/sh".to_string()),
                args: vec![
                    "-lc".to_string(),
                    "printf '\\033]9;4;3\\007'; read line; printf 'reply:%s\\n' \"$line\"; printf '\\033]9;4;0\\007'"
                        .to_string(),
                ],
                env: BTreeMap::new(),
                cols: Some(80),
                rows: Some(24),
                visible: false,
                agent_writable: true,
                owner: "agent:test".to_string(),
            })
            .unwrap();

        let initial = manager.await_change(&terminal_id, 0, 5_000).unwrap();
        assert_eq!(initial.activity_state, TerminalActivityState::Loading);
        assert_eq!(manager.write(&terminal_id, "hello", Some(true)).unwrap(), 6);

        let mut done = manager.await_change(&terminal_id, 0, 5_000).unwrap();
        let mut transcript = done.text.clone();
        while done.activity_state != TerminalActivityState::Completed {
            done = manager
                .await_change(&terminal_id, done.next_offset, 5_000)
                .unwrap();
            transcript.push_str(&done.text);
        }
        assert!(
            transcript.contains("reply:hello"),
            "transcript was {:?}",
            transcript
        );
        assert_eq!(done.activity_state, TerminalActivityState::Completed);

        let reread = manager.read(&terminal_id, done.next_offset).unwrap();
        assert!(reread.text.is_empty());
        assert_eq!(reread.next_offset, done.next_offset);
    }
}
