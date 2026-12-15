//! One agent turn: spawn the agent's non-interactive entry point through the
//! agentd supervisor and translate its stdout into [`TurnEvent`]s.
//!
//! Which flags to pass and how to read the output is per-agent knowledge and
//! lives in [`crate::launch`]; this module only drives the process.
//!
//! The runner stays deliberately thin: no PTY, no permission-bypass flags, no
//! session state. Scoping (config dir, provider injection) arrives as data in
//! [`TurnSpec`]; the caller owns the directory lifecycle.

use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::runtime::Handle;
use tokio::sync::oneshot;

use crate::launch::{OutputMode, profile_for_session, unsupported_reason};

/// Provider endpoint injected into the agent's environment (scoped mode).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provider {
    pub base_url: String,
    pub token: String,
    pub model: Option<String>,
}

/// Everything the runner needs to start one turn.
#[derive(Debug, Clone)]
pub struct TurnSpec {
    pub program: PathBuf,
    pub prompt: String,
    /// Catalog id, which decides the command line and the output format.
    pub agent: String,
    /// Model override passed to the CLI when it takes a flag for one.
    pub model: Option<String>,
    /// Exact native session/thread id previously emitted for this conversation.
    /// The caller must keep it bound to the same agent/config scope; no global
    /// "latest session" fallback is used if continuation fails.
    pub resume: Option<String>,
    pub cwd: Option<PathBuf>,
    pub config_dir: Option<PathBuf>,
    pub provider: Option<Provider>,
    /// Extra environment for the child, applied last. The gateway uses it to
    /// put the private Node bin/lib in front of PATH and LD_LIBRARY_PATH.
    pub env: Vec<(String, String)>,
}

impl TurnSpec {
    /// Defaults to `claude`, the only agent the original runner knew about.
    pub fn new(program: impl Into<PathBuf>, prompt: impl Into<String>) -> Self {
        Self {
            program: program.into(),
            prompt: prompt.into(),
            agent: "claude".into(),
            model: None,
            resume: None,
            cwd: None,
            config_dir: None,
            provider: None,
            env: Vec::new(),
        }
    }
}

/// Normalised event stream; every turn starts with `Started` and ends with
/// exactly one `Exited`, unless the runtime is torn down first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnEvent {
    Started,
    /// Observed native id, not proof that the turn succeeded. Persist only
    /// against the conversation that launched this turn, never across chats.
    Session {
        id: String,
    },
    Text {
        delta: String,
    },
    ToolUse {
        name: String,
    },
    Result {
        text: String,
        is_error: bool,
    },
    /// The watcher finished. Code `-1` can also mean exit was unconfirmed.
    Exited {
        code: i32,
    },
}

/// Final state of a turn, readable after `wait()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnResult {
    pub code: i32,
    pub parse_errors: usize,
}

/// A cloneable capability to request cancellation of a running turn.
///
/// The first call that delivers the request returns `true`; later calls, or
/// calls after the watcher stops accepting requests, return `false`. Sending a
/// request does not confirm that the process has stopped. If the watcher acts
/// on the request, it emits an error `Result` event and `Exited` with code `-1`.
#[derive(Clone)]
pub struct TurnCancelHandle {
    cancel: Arc<Mutex<Option<oneshot::Sender<()>>>>,
}

impl TurnCancelHandle {
    /// Request cancellation once. Safe to call concurrently from multiple threads.
    pub fn cancel(&self) -> bool {
        let sender = lock(&self.cancel).take();
        sender.is_some_and(|sender| sender.send(()).is_ok())
    }
}

/// Handle to a running turn. Events fire on the callback. Dropping this handle
/// does not request cancellation while a shared `TurnCancelHandle` clone lives.
pub struct TurnHandle {
    parse_errors: Arc<AtomicUsize>,
    exit: tokio::task::JoinHandle<io::Result<i32>>,
    cancel: TurnCancelHandle,
}

impl TurnHandle {
    /// Request cancellation; `wait` still drains output and emits `Exited` last.
    pub fn cancel(&mut self) {
        let _ = self.cancel.cancel();
    }

    /// Obtain a cloneable cancellation capability for another owner.
    pub fn cancel_handle(&self) -> TurnCancelHandle {
        self.cancel.clone()
    }

    /// Live count of stdout lines that were not valid JSON.
    pub fn parse_errors(&self) -> usize {
        self.parse_errors.load(Ordering::Relaxed)
    }

    /// Waits for the watcher, the trailing `Exited` event, and script cleanup.
    /// A cancelled turn with confirmed child exit returns `Ok` with code `-1`.
    /// If waiting for the child fails or times out, this returns an I/O error.
    pub async fn wait(self) -> io::Result<TurnResult> {
        let code = self
            .exit
            .await
            .map_err(|err| io::Error::other(format!("turn watcher task failed: {err}")))??;
        Ok(TurnResult {
            code,
            parse_errors: self.parse_errors.load(Ordering::Relaxed),
        })
    }
}

pub(crate) struct EventSink {
    on_event: Box<dyn FnMut(TurnEvent) + Send>,
    started: bool,
    session_id: Option<String>,
    expected_session: Option<String>,
    failed: bool,
}

pub(crate) type SharedSink = Arc<Mutex<EventSink>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Emits `Started` at most once, before any other event.
fn emit_started(sink: &SharedSink) {
    let mut sink = lock(sink);
    if !sink.started {
        sink.started = true;
        (sink.on_event)(TurnEvent::Started);
    }
}

/// Builds the stdout line handler. A factory is used so a retried `spawn`
/// starts from a fresh `FnMut` (agentd takes ownership on every attempt).
pub(crate) fn emit(sink: &SharedSink, event: TurnEvent) {
    let mut sink = lock(sink);
    if let TurnEvent::Session { id } = &event {
        if !valid_session_id(id)
            || sink
                .expected_session
                .as_ref()
                .is_some_and(|expected| expected != id)
            || sink
                .session_id
                .as_ref()
                .is_some_and(|previous| previous != id)
        {
            sink.failed = true;
            (sink.on_event)(TurnEvent::Result {
                text: "Native session identity changed; continuation refused".into(),
                is_error: true,
            });
            return;
        }
        if sink.session_id.as_ref() == Some(id) {
            return;
        }
        sink.session_id = Some(id.clone());
    }
    if matches!(event, TurnEvent::Result { is_error: true, .. }) {
        sink.failed = true;
    }
    if sink.failed
        && matches!(
            event,
            TurnEvent::Text { .. }
                | TurnEvent::Session { .. }
                | TurnEvent::Result {
                    is_error: false,
                    ..
                }
        )
    {
        return;
    }
    (sink.on_event)(event);
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('-')
        && !id.chars().any(char::is_whitespace)
        && !id.contains('\0')
}

fn line_callback(
    mode: OutputMode,
    sink: &SharedSink,
    lines: &Arc<AtomicUsize>,
    parse_errors: &Arc<AtomicUsize>,
) -> impl FnMut(&'static str, String) + Send + 'static {
    let sink = Arc::clone(sink);
    let lines = Arc::clone(lines);
    let parse_errors = Arc::clone(parse_errors);

    move |stream: &'static str, line: String| {
        // stderr carries diagnostics, not protocol events; dropping it keeps
        // the event model unambiguous.
        if stream != "stdout" {
            return;
        }
        lines.fetch_add(1, Ordering::Relaxed);

        // Plain agents answer in prose: every non-empty line is answer text.
        let events = match mode {
            OutputMode::Plain => {
                if line.trim().is_empty() {
                    return;
                }
                vec![TurnEvent::Text {
                    delta: format!("{line}\n"),
                }]
            }
            OutputMode::Acp => return,
            OutputMode::CodexJsonLines | OutputMode::ClaudeStreamJson => {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    // Blank lines are noise, not protocol failures.
                    if !line.trim().is_empty() {
                        parse_errors.fetch_add(1, Ordering::Relaxed);
                    }
                    return;
                };
                match mode {
                    OutputMode::CodexJsonLines => events_from_codex(&value),
                    _ => events_from_value(&value),
                }
            }
        };

        emit_started(&sink);
        for event in events {
            emit(&sink, event);
        }
    }
}

/// Codex `exec --json` frames: each completed item carries the assistant text,
/// and `turn.completed` ends the run with token accounting we do not use yet.
fn events_from_codex(value: &Value) -> Vec<TurnEvent> {
    let frame = value.get("type").and_then(Value::as_str).unwrap_or("");
    match frame {
        "turn.completed" => {
            return vec![TurnEvent::Result {
                text: String::new(),
                is_error: false,
            }];
        }
        "thread.started" => {
            return value
                .get("thread_id")
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .map(|id| vec![TurnEvent::Session { id: id.to_string() }])
                .unwrap_or_default();
        }
        "turn.failed" => {
            let text = value
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Codex turn failed");
            return vec![TurnEvent::Result {
                text: text.to_string(),
                is_error: true,
            }];
        }
        // Updated message items carry snapshots, not deltas. Only the completed
        // snapshot is emitted or the answer would be repeated as it grows.
        "item.started" | "item.updated" => return Vec::new(),
        _ => {}
    }
    if frame != "item.completed" && frame != "error" {
        return Vec::new();
    }
    let mut events = Vec::new();
    let item = value.get("item").unwrap_or(value);
    let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
    let text = item
        .get("text")
        .and_then(Value::as_str)
        .or_else(|| item.get("message").and_then(Value::as_str));
    match kind {
        "agent_message" | "assistant_message" | "message" => {
            if let Some(text) = text {
                events.push(TurnEvent::Text {
                    delta: text.to_string(),
                });
            }
        }
        "error" => {
            // An error *item* is advisory in Codex; only the top-level error
            // and turn.failed frames are terminal failures.
            if frame == "error" {
                events.push(TurnEvent::Result {
                    text: text.unwrap_or("Codex stream failed").to_string(),
                    is_error: true,
                });
            }
        }
        _ => {}
    }
    events
}

/// Starts a turn. Must be called inside a Tokio runtime (agentd uses
/// `tokio::process` and spawns its line readers).
pub fn run_claude_turn(
    spec: TurnSpec,
    on_event: impl FnMut(TurnEvent) + Send + 'static,
) -> io::Result<TurnHandle> {
    run_turn(spec, on_event)
}

/// Run the verified adapter for `spec.agent`; unsupported routes fail before spawn.
pub fn run_turn(
    spec: TurnSpec,
    on_event: impl FnMut(TurnEvent) + Send + 'static,
) -> io::Result<TurnHandle> {
    run_inner(spec, on_event, None)
}

/// Test helper: writes `script` to an executable temp file (mode 0o700), runs
/// it as the turn program, and removes the file once the process exits.
pub fn run_turn_with_script(
    script: &str,
    mut spec: TurnSpec,
    on_event: impl FnMut(TurnEvent) + Send + 'static,
) -> io::Result<TurnHandle> {
    let path = write_temp_script(script)?;
    spec.program = path.clone();
    match run_inner(spec, on_event, Some(path.clone())) {
        Ok(handle) => Ok(handle),
        Err(err) => {
            let _ = std::fs::remove_file(&path);
            Err(err)
        }
    }
}

fn run_inner(
    spec: TurnSpec,
    on_event: impl FnMut(TurnEvent) + Send + 'static,
    cleanup: Option<PathBuf>,
) -> io::Result<TurnHandle> {
    if Handle::try_current().is_err() {
        return Err(io::Error::other("run_claude_turn requires a Tokio runtime"));
    }

    let program = spec
        .program
        .clone()
        .into_os_string()
        .into_string()
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "program path is not valid UTF-8",
            )
        })?;

    if let Some(id) = &spec.resume {
        if id.is_empty()
            || id.starts_with('-')
            || id.chars().any(char::is_whitespace)
            || id.contains('\0')
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "resume requires an exact non-empty native session id",
            ));
        }
        if !crate::launch::capabilities(&spec.agent).native_session_adapter {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                format!(
                    "{} has no verified native session continuation adapter",
                    spec.agent
                ),
            ));
        }
    }
    let Some(mut profile) = profile_for_session(
        &spec.agent,
        &spec.prompt,
        spec.model.as_deref(),
        spec.resume.as_deref(),
    ) else {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            unsupported_reason(&spec.agent),
        ));
    };
    if let Some(provider) = &spec.provider {
        if spec.agent == "codex" {
            // Codex selects a provider in its config, not from Anthropic env.
            // The secret is an environment reference, never an argv value.
            let base = versioned_base_url(&provider.base_url);
            let table = format!(
                "{{name=\"Agker\",base_url={},env_key=\"AGKER_PROVIDER_API_KEY\",wire_api=\"responses\",requires_openai_auth=false}}",
                serde_json::to_string(&base).unwrap()
            );
            let mut overrides = vec![
                "-c".into(),
                "model_provider=\"agker\"".into(),
                "-c".into(),
                format!("model_providers.agker={table}"),
                "-c".into(),
                "shell_environment_policy.set.AGKER_PROVIDER_API_KEY=\"\"".into(),
            ];
            // `spec.model` is already handled by the launch profile.
            if spec.model.is_none()
                && let Some(model) = &provider.model
            {
                overrides.extend(["-m".into(), model.clone()]);
            }
            overrides.append(&mut profile.args);
            profile.args = overrides;
        } else if spec.agent != "claude" {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                format!(
                    "{} has no verified third-party provider adapter; native credentials were not used as a fallback",
                    spec.agent
                ),
            ));
        }
    }
    let mut command = Command::new(program);
    command
        .args(&profile.args)
        .envs(env_for(&spec))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    command.process_group(0);
    let mut attempt = 0;
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            Err(err) if err.kind() == io::ErrorKind::ExecutableFileBusy && attempt < 20 => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => return Err(err),
        }
    };
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("missing stdout"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("missing stdin"))?;
    let parse_errors = Arc::new(AtomicUsize::new(0));
    let sink: SharedSink = Arc::new(Mutex::new(EventSink {
        on_event: Box::new(on_event),
        started: false,
        session_id: None,
        expected_session: spec.resume.clone(),
        failed: false,
    }));
    emit_started(&sink);
    let (cancel, mut cancelled) = oneshot::channel();
    let cancel = TurnCancelHandle {
        cancel: Arc::new(Mutex::new(Some(cancel))),
    };
    let errors = Arc::clone(&parse_errors);
    let exit = Handle::current().spawn(async move {
        let stderr = child.stderr.take();
        let diagnostics = tokio::spawn(async move {
            if let Some(mut stderr) = stderr {
                let mut buffer = [0u8; 4096];
                while let Ok(size) = stderr.read(&mut buffer).await {
                    if size == 0 {
                        break;
                    }
                }
            }
        });
        let mode = profile.mode;
        let reader_sink = Arc::clone(&sink);
        let mut reader = tokio::spawn(async move {
            if mode == OutputMode::Acp {
                crate::acp::drive(stdout, stdin, &spec, &reader_sink, &errors).await
            } else {
                let input = async move {
                    let mut stdin = stdin;
                    if let Some(input) = profile.stdin {
                        stdin.write_all(input.as_bytes()).await?;
                    }
                    stdin.shutdown().await
                };
                let lines = Arc::new(AtomicUsize::new(0));
                let mut callback = line_callback(mode, &reader_sink, &lines, &errors);
                let mut stdout = BufReader::new(stdout).lines();
                let output = async {
                    while let Some(line) = stdout.next_line().await? {
                        callback("stdout", line);
                    }
                    Ok(())
                };
                let (outcome, _) = tokio::join!(output, input);
                outcome
            }
        });
        let mut protocol_done = false;
        let mut acp_deadline = None;
        let mut was_cancelled = false;
        let mut managed_stop = false;
        let group_pid = child.id();
        let status = loop {
            tokio::select! {
                status = child.wait() => break status,
                result = &mut reader, if !protocol_done => {
                    protocol_done = true;
                    if let Err(error) = result.unwrap_or_else(|error| Err(io::Error::other(error.to_string()))) {
                        emit(&sink, TurnEvent::Result { text: error.to_string(), is_error: true });
                    }
                    if mode == OutputMode::Acp {
                        acp_deadline = Some(tokio::time::Instant::now() + Duration::from_millis(100));
                    }
                }
                _ = async {
                    if let Some(deadline) = acp_deadline {
                        tokio::time::sleep_until(deadline).await;
                    }
                }, if acp_deadline.is_some() => {
                    // Preserve the real exit status if the child exited at the deadline.
                    match child.try_wait() {
                        Ok(None) => {}
                        Ok(Some(status)) => break Ok(status),
                        Err(error) => break Err(error),
                    }
                    managed_stop = true;
                    cancelled.close();
                    break terminate(&mut child).await;
                }
                _ = &mut cancelled => {
                    was_cancelled = true;
                    emit(&sink, TurnEvent::Result { text: "Turn cancelled".into(), is_error: true });
                    break terminate(&mut child).await;
                }
            }
        };
        drop(cancelled);
        if !protocol_done {
            match tokio::time::timeout(Duration::from_secs(2), &mut reader).await {
                Ok(Ok(Ok(()))) => {},
                Ok(Ok(Err(error))) => emit(&sink, TurnEvent::Result { text: error.to_string(), is_error: true }),
                _ => {
                    reader.abort();
                    let _ = reader.await;
                    kill_group(group_pid).await;
                    emit(&sink, TurnEvent::Result { text: "Output did not reach EOF cleanly".into(), is_error: true });
                }
            }
        }
        diagnostics.abort();
        let _ = diagnostics.await;
        let code = match &status {
            Err(error) => {
                emit(&sink, TurnEvent::Result { text: error.to_string(), is_error: true });
                -1
            }
            Ok(_) if was_cancelled => -1,
            Ok(_) if managed_stop => {
                if lock(&sink).failed { 1 } else { 0 }
            }
            Ok(status) => status.code().unwrap_or(-1),
        };
        if status.is_ok() && code != 0 && !was_cancelled {
            emit(&sink, TurnEvent::Result { text: format!("Agent process exited with code {code}"), is_error: true });
        }
        emit(&sink, TurnEvent::Exited { code });
        if let Some(path) = cleanup.as_deref() { let _ = std::fs::remove_file(path); }
        status.map(|_| code)
    });
    Ok(TurnHandle {
        parse_errors,
        exit,
        cancel,
    })
}

fn versioned_base_url(base: &str) -> String {
    let base = base.trim_end_matches('/');
    if base.ends_with("/v1") {
        base.into()
    } else {
        format!("{base}/v1")
    }
}

fn env_for(spec: &TurnSpec) -> Vec<(String, String)> {
    let mut env = Vec::new();
    if let Some(dir) = &spec.config_dir {
        let key = match spec.agent.as_str() {
            "claude" => Some("CLAUDE_CONFIG_DIR"),
            "codex" => Some("CODEX_HOME"),
            "kimi" => Some("KIMI_CODE_HOME"),
            _ => None,
        };
        if let Some(key) = key {
            env.push((key.into(), dir.to_string_lossy().into_owned()));
        }
        if spec.agent == "opencode" {
            for (key, suffix) in [
                ("XDG_CONFIG_HOME", "config"),
                ("XDG_DATA_HOME", "data"),
                ("XDG_STATE_HOME", "state"),
                ("XDG_CACHE_HOME", "cache"),
                ("OPENCODE_CONFIG_DIR", "config/opencode"),
            ] {
                env.push((key.into(), dir.join(suffix).to_string_lossy().into_owned()));
            }
            env.push((
                "OPENCODE_DB".into(),
                dir.join("opencode.db").to_string_lossy().into_owned(),
            ));
        }
    }
    if spec.agent == "opencode" {
        env.push(("OPENCODE_DISABLE_AUTOUPDATE".into(), "1".into()));
    }
    if spec.agent == "kimi" {
        env.push(("KIMI_CODE_NO_AUTO_UPDATE".into(), "1".into()));
    }
    if let Some(provider) = &spec.provider {
        if spec.agent == "codex" {
            env.push(("AGKER_PROVIDER_API_KEY".into(), provider.token.clone()));
        } else if spec.agent == "claude" {
            // Anthropic SDK appends /v1 itself; avoid /v1/v1/messages.
            let base = provider.base_url.trim_end_matches('/');
            let base = base.strip_suffix("/v1").unwrap_or(base);
            env.push(("ANTHROPIC_BASE_URL".into(), base.into()));
            env.push(("ANTHROPIC_AUTH_TOKEN".into(), provider.token.clone()));
            env.push(("ANTHROPIC_API_KEY".into(), String::new()));
            if let Some(model) = &provider.model {
                env.push(("ANTHROPIC_MODEL".into(), model.clone()));
            }
        }
    }
    // Caller-supplied entries come last so they win on duplicate keys.
    env.extend(spec.env.iter().cloned());
    env
}

/// Maps the subset of the stream-json protocol we consume onto events.
fn events_from_value(value: &Value) -> Vec<TurnEvent> {
    let mut events = Vec::new();
    let kind = value.get("type").and_then(Value::as_str);
    // Only native init/result envelopes establish a resumable session. Nested
    // tool output can contain arbitrary session_id fields and must not select it.
    if ((kind == Some("system") && value.get("subtype").and_then(Value::as_str) == Some("init"))
        || kind == Some("result"))
        && let Some(id) = value
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
    {
        events.push(TurnEvent::Session { id: id.to_string() });
    }
    match kind {
        Some("assistant") => {
            let content = value
                .get("message")
                .and_then(|message| message.get("content"))
                .and_then(Value::as_array);
            for block in content.into_iter().flatten() {
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(text) = block.get("text").and_then(Value::as_str) {
                            events.push(TurnEvent::Text {
                                delta: text.to_string(),
                            });
                        }
                    }
                    Some("tool_use") => {
                        if let Some(name) = block.get("name").and_then(Value::as_str) {
                            events.push(TurnEvent::ToolUse {
                                name: name.to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        Some("content_block_start") => {
            let block = value.get("content_block");
            if block
                .and_then(|block| block.get("type"))
                .and_then(Value::as_str)
                == Some("tool_use")
                && let Some(name) = block
                    .and_then(|block| block.get("name"))
                    .and_then(Value::as_str)
            {
                events.push(TurnEvent::ToolUse {
                    name: name.to_string(),
                });
            }
        }
        Some("content_block_delta") => {
            if let Some(text) = value
                .get("delta")
                .and_then(|delta| delta.get("text"))
                .and_then(Value::as_str)
            {
                events.push(TurnEvent::Text {
                    delta: text.to_string(),
                });
            }
        }
        Some("result") => {
            let subtype = value.get("subtype").and_then(Value::as_str).unwrap_or("");
            let errors = value
                .get("errors")
                .and_then(Value::as_array)
                .map(|errors| {
                    errors
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            let is_error = value
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || subtype.starts_with("error")
                || !errors.is_empty();
            let result = value.get("result").and_then(Value::as_str).unwrap_or("");
            let text = if result.is_empty() && is_error {
                if errors.is_empty() {
                    if subtype.is_empty() {
                        "Claude turn failed".into()
                    } else {
                        subtype.to_string()
                    }
                } else {
                    errors
                }
            } else {
                result.to_string()
            };
            events.push(TurnEvent::Result { text, is_error });
        }
        _ => {}
    }
    events
}

/// Attempts process-group termination on Unix. On non-Unix, only the direct
/// child is killed; descendants/process groups are not guaranteed to stop.
async fn terminate(child: &mut Child) -> io::Result<std::process::ExitStatus> {
    kill_group(child.id()).await;
    let _ = child.start_kill();
    wait_after_termination(child.wait(), Duration::from_secs(2)).await
}

async fn wait_after_termination(
    wait: impl Future<Output = io::Result<std::process::ExitStatus>>,
    timeout: Duration,
) -> io::Result<std::process::ExitStatus> {
    tokio::time::timeout(timeout, wait).await.map_err(|_| {
        io::Error::new(
            io::ErrorKind::TimedOut,
            "Timed out waiting for the child process to exit after termination was requested",
        )
    })?
}
async fn kill_group(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        // Only the process group created by this turn, never a name-matched PID.
        let mut command = Command::new("/bin/kill");
        command
            .args(["-KILL", "--", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let _ = tokio::time::timeout(Duration::from_secs(1), command.status()).await;
    }
    #[cfg(not(unix))]
    {
        // No process-group termination implementation is available on non-Unix.
        // Child::start_kill still targets the direct child, not its descendants.
        let _ = pid;
    }
}

fn write_temp_script(script: &str) -> io::Result<PathBuf> {
    let dir = std::env::temp_dir();
    let pid = std::process::id();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let body = if script.starts_with("#!") {
        script.to_string()
    } else {
        format!("#!/bin/sh\n{script}")
    };

    for attempt in 0..100 {
        let path = dir.join(format!("agker-turn-{pid}-{stamp}-{attempt}.sh"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o700);
        }
        match options.open(&path) {
            Ok(mut file) => {
                if let Err(err) = file.write_all(body.as_bytes()).and_then(|_| file.flush()) {
                    let _ = std::fs::remove_file(&path);
                    return Err(err);
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700));
                }
                return Ok(path);
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::other(
        "could not create a unique temporary script",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collector() -> Arc<Mutex<Vec<TurnEvent>>> {
        Arc::new(Mutex::new(Vec::new()))
    }

    fn sink_into(events: &Arc<Mutex<Vec<TurnEvent>>>) -> impl FnMut(TurnEvent) + Send + 'static {
        let events = Arc::clone(events);
        move |event| lock(&events).push(event)
    }

    fn unique_suffix() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    }

    #[test]
    fn shared_cancel_handle_is_thread_safe_and_idempotent() {
        let (sender, mut receiver) = oneshot::channel();
        let handle = TurnCancelHandle {
            cancel: Arc::new(Mutex::new(Some(sender))),
        };
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let workers = (0..2)
            .map(|_| {
                let handle = handle.clone();
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    handle.cancel()
                })
            })
            .collect::<Vec<_>>();
        barrier.wait();
        let delivered = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .filter(|sent| *sent)
            .count();
        assert_eq!(delivered, 1);
        assert!(receiver.try_recv().is_ok());
        assert!(!handle.cancel());

        let (sender, receiver) = oneshot::channel::<()>();
        drop(receiver);
        let finished = TurnCancelHandle {
            cancel: Arc::new(Mutex::new(Some(sender))),
        };
        assert!(!finished.cancel());
        assert!(!finished.cancel());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shared_cancel_is_idempotent_and_cancellation_is_not_success() {
        let script = "#!/bin/sh\nsleep 2\nprintf '%s\\n' '{\"type\":\"result\",\"result\":\"unexpected\",\"is_error\":false}'\n";
        let events = collector();
        let handle =
            run_turn_with_script(script, TurnSpec::new("unused", "hi"), sink_into(&events))
                .unwrap();
        let cancel = handle.cancel_handle();
        let duplicate = cancel.clone();
        assert!(cancel.cancel());
        assert!(!duplicate.cancel());
        let outcome = handle.wait().await.unwrap();
        assert_eq!(outcome.code, -1);
        assert!(lock(&events).contains(&TurnEvent::Result {
            text: "Turn cancelled".into(),
            is_error: true
        }));
        assert_eq!(lock(&events).last(), Some(&TurnEvent::Exited { code: -1 }));
    }

    #[tokio::test]
    async fn termination_wait_timeout_is_an_io_error() {
        let err = wait_after_termination(std::future::pending(), Duration::ZERO)
            .await
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancellation_after_stdout_closes_stops_the_turn() {
        // An unterminated invalid UTF-8 line produces a reader error only at EOF.
        // The watcher emits that error after joining the reader, so it is a
        // deterministic signal to cancel during the post-reader wait.
        let script = r#"#!/bin/sh
printf '\377'
exec 1>&-
exec sleep 10
"#;
        let events = collector();
        let (reader_done, done) = oneshot::channel();
        let mut reader_done = Some(reader_done);
        let mut collect = sink_into(&events);
        let handle = run_turn_with_script(script, TurnSpec::new("unused", "hi"), move |event| {
            let is_reader_error = matches!(event, TurnEvent::Result { is_error: true, .. });
            collect(event);
            if is_reader_error && let Some(sender) = reader_done.take() {
                let _ = sender.send(());
            }
        })
        .unwrap();
        let cancel = handle.cancel_handle();
        tokio::time::timeout(Duration::from_secs(5), done)
            .await
            .expect("watcher observes stdout reader completion")
            .unwrap();
        assert!(cancel.cancel());
        let outcome = tokio::time::timeout(Duration::from_secs(5), handle.wait())
            .await
            .expect("cancellation must not wait for natural process exit")
            .unwrap();
        assert_eq!(outcome.code, -1);
        let events = lock(&events);
        assert!(events.contains(&TurnEvent::Result {
            text: "Turn cancelled".into(),
            is_error: true,
        }));
        assert_eq!(events.last(), Some(&TurnEvent::Exited { code: -1 }));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancel_after_wait_is_a_noop() {
        let handle =
            run_turn_with_script("#!/bin/sh\nexit 0\n", TurnSpec::new("unused", "hi"), |_| {})
                .unwrap();
        let cancel = handle.cancel_handle();
        assert_eq!(handle.wait().await.unwrap().code, 0);
        assert!(!cancel.cancel());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancellation_racing_natural_completion_has_one_unambiguous_outcome() {
        let script = "#!/bin/sh\nsleep 0.05\nexit 0\n";
        let events = collector();
        let handle =
            run_turn_with_script(script, TurnSpec::new("unused", "hi"), sink_into(&events))
                .unwrap();
        let cancel = handle.cancel_handle();
        let worker = std::thread::spawn(move || {
            for _ in 0..100 {
                if cancel.cancel() {
                    return true;
                }
                std::thread::yield_now();
            }
            false
        });
        let outcome = handle.wait().await.unwrap();
        let requested = worker.join().unwrap();
        if outcome.code == -1 {
            assert!(lock(&events).contains(&TurnEvent::Result {
                text: "Turn cancelled".into(),
                is_error: true
            }));
        } else {
            assert_eq!(outcome.code, 0);
            let _request_won_send_race = requested; // completion may win the watcher select
        }
    }

    #[tokio::test]
    async fn emits_text_and_result_in_order() {
        let script = r#"#!/bin/sh
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}'
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"world"}]}}'
printf '%s\n' '{"type":"result","result":"done","is_error":false}'
"#;
        let events = collector();
        let handle =
            run_turn_with_script(script, TurnSpec::new("unused", "hi"), sink_into(&events))
                .expect("spawn fake cli");
        let outcome = handle.wait().await.expect("turn completes");
        assert_eq!(outcome.code, 0);
        assert_eq!(outcome.parse_errors, 0);
        assert_eq!(
            *lock(&events),
            vec![
                TurnEvent::Started,
                TurnEvent::Text {
                    delta: "hello".into()
                },
                TurnEvent::Text {
                    delta: "world".into()
                },
                TurnEvent::Result {
                    text: "done".into(),
                    is_error: false
                },
                TurnEvent::Exited { code: 0 },
            ]
        );
    }

    #[tokio::test]
    async fn injects_provider_and_config_env() {
        let out = std::env::temp_dir().join(format!(
            "agker-env-{}-{}.txt",
            std::process::id(),
            unique_suffix()
        ));
        let script = format!("#!/bin/sh\nenv > {}\n", out.display());
        let mut spec = TurnSpec::new("unused", "hi");
        spec.config_dir = Some(PathBuf::from("/tmp/agker-cfg-test"));
        spec.provider = Some(Provider {
            base_url: "http://127.0.0.1:4321".into(),
            token: "sk-agker-test".into(),
            model: Some("agker-test-model".into()),
        });

        let events = collector();
        let handle =
            run_turn_with_script(&script, spec, sink_into(&events)).expect("spawn fake cli");
        handle.wait().await.expect("turn completes");

        let text = std::fs::read_to_string(&out).expect("env dump");
        let _ = std::fs::remove_file(&out);
        let has = |line: &str| text.lines().any(|l| l == line);
        assert!(
            has("ANTHROPIC_BASE_URL=http://127.0.0.1:4321"),
            "br: {text}"
        );
        assert!(has("ANTHROPIC_AUTH_TOKEN=sk-agker-test"), "token: {text}");
        assert!(has("CLAUDE_CONFIG_DIR=/tmp/agker-cfg-test"), "cfg: {text}");
        assert!(has("ANTHROPIC_MODEL=agker-test-model"), "model: {text}");
        assert!(has("ANTHROPIC_API_KEY="), "api key must be empty: {text}");
    }

    #[tokio::test]
    async fn codex_provider_uses_config_overrides_and_private_key_env() {
        let out = std::env::temp_dir().join(format!(
            "agker-codex-{}-{}",
            std::process::id(),
            unique_suffix()
        ));
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}.args'\nenv > '{}.env'\n",
            out.display(),
            out.display()
        );
        let mut spec = TurnSpec::new("unused", "prompt");
        spec.agent = "codex".into();
        spec.resume = Some("mock-provider-thread".into());
        spec.config_dir = Some("/tmp/agker-private-codex".into());
        spec.provider = Some(Provider {
            base_url: "http://127.0.0.1:9876".into(),
            token: "fake-private-key".into(),
            model: Some("test-model".into()),
        });
        run_turn_with_script(&script, spec, |_| {})
            .unwrap()
            .wait()
            .await
            .unwrap();
        let args = std::fs::read_to_string(out.with_extension("args")).unwrap();
        let env = std::fs::read_to_string(out.with_extension("env")).unwrap();
        assert!(args.contains("model_provider=\"agker\""));
        assert!(args.contains("http://127.0.0.1:9876/v1"));
        assert!(args.contains("wire_api=\"responses\""));
        assert!(args.ends_with("resume\n--\nmock-provider-thread\n-\n"));
        assert!(!args.contains("--ephemeral"));
        assert!(!args.contains("fake-private-key"));
        assert!(
            env.lines()
                .any(|line| line == "AGKER_PROVIDER_API_KEY=fake-private-key")
        );
        assert!(
            env.lines()
                .any(|line| line == "CODEX_HOME=/tmp/agker-private-codex")
        );
        let _ = std::fs::remove_file(out.with_extension("args"));
        let _ = std::fs::remove_file(out.with_extension("env"));
    }

    #[tokio::test]
    async fn unsupported_provider_does_not_fall_back_to_native_credentials() {
        let mut spec = TurnSpec::new("/bin/true", "prompt");
        spec.agent = "gemini".into();
        spec.provider = Some(Provider {
            base_url: "http://127.0.0.1".into(),
            token: "fake-key".into(),
            model: None,
        });
        match run_claude_turn(spec, |_| {}) {
            Ok(_) => panic!("unverified provider must not launch"),
            Err(err) => assert_eq!(err.kind(), io::ErrorKind::Unsupported),
        }
    }

    #[test]
    fn claude_base_url_does_not_duplicate_version() {
        let mut spec = TurnSpec::new("unused", "prompt");
        spec.provider = Some(Provider {
            base_url: "http://127.0.0.1:9876/v1/".into(),
            token: "fake-key".into(),
            model: None,
        });
        assert!(
            env_for(&spec).contains(&("ANTHROPIC_BASE_URL".into(), "http://127.0.0.1:9876".into()))
        );
    }

    #[tokio::test]
    async fn skips_malformed_lines_and_counts_them() {
        let script = r#"#!/bin/sh
printf '%s\n' 'this is not json at all'
printf '%s\n' '{"type":"result","result":"ok","is_error":true}'
"#;
        let events = collector();
        let handle =
            run_turn_with_script(script, TurnSpec::new("unused", "hi"), sink_into(&events))
                .expect("spawn fake cli");
        let outcome = handle.wait().await.expect("turn completes");
        assert_eq!(outcome.parse_errors, 1);
        assert_eq!(
            *lock(&events),
            vec![
                TurnEvent::Started,
                TurnEvent::Result {
                    text: "ok".into(),
                    is_error: true
                },
                TurnEvent::Exited { code: 0 },
            ]
        );
    }

    #[tokio::test]
    async fn missing_program_is_an_error() {
        let spec = TurnSpec::new("/nonexistent/agker-fake-claude-xyz", "hi");
        let result = run_claude_turn(spec, |_| {});
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn plain_agents_stream_every_line_as_text() {
        let script = "#!/bin/sh\necho first line\necho second line\n";
        let mut spec = TurnSpec::new("unused", "hi");
        spec.agent = "gemini".into();
        let events = collector();
        let handle =
            run_turn_with_script(script, spec, sink_into(&events)).expect("spawn fake cli");
        let outcome = handle.wait().await.expect("turn completes");
        assert_eq!(outcome.code, 0);
        assert_eq!(outcome.parse_errors, 0);
        assert_eq!(
            *lock(&events),
            vec![
                TurnEvent::Started,
                TurnEvent::Text {
                    delta: "first line\n".into()
                },
                TurnEvent::Text {
                    delta: "second line\n".into()
                },
                TurnEvent::Exited { code: 0 },
            ]
        );
    }

    #[tokio::test]
    async fn codex_frames_become_text() {
        let script = r#"#!/bin/sh
printf '%s
' '{"type":"item.completed","item":{"type":"agent_message","text":"from codex"}}'
"#;
        let mut spec = TurnSpec::new("unused", "hi");
        spec.agent = "codex".into();
        let events = collector();
        let handle =
            run_turn_with_script(script, spec, sink_into(&events)).expect("spawn fake cli");
        let outcome = handle.wait().await.expect("turn completes");
        assert_eq!(outcome.code, 0);
        assert_eq!(
            *lock(&events),
            vec![
                TurnEvent::Started,
                TurnEvent::Text {
                    delta: "from codex".into()
                },
                TurnEvent::Exited { code: 0 },
            ]
        );
    }

    /// Protocol fixture only: no real CLI or model request is made here.
    #[tokio::test]
    async fn mock_claude_captures_and_deduplicates_native_session_envelopes() {
        let script = r#"#!/bin/sh
printf '%s\n' '{"type":"system","subtype":"init","session_id":"mock-claude-a"}'
printf '%s\n' '{"type":"assistant","session_id":"not-authoritative","message":{"content":[{"type":"text","text":"hello"}]}}'
printf '%s\n' '{"type":"result","session_id":"mock-claude-a","result":"hello","is_error":false}'
"#;
        let events = collector();
        run_turn_with_script(script, TurnSpec::new("unused", "hi"), sink_into(&events))
            .unwrap()
            .wait()
            .await
            .unwrap();
        assert_eq!(
            *lock(&events),
            vec![
                TurnEvent::Started,
                TurnEvent::Session {
                    id: "mock-claude-a".into()
                },
                TurnEvent::Text {
                    delta: "hello".into()
                },
                TurnEvent::Result {
                    text: "hello".into(),
                    is_error: false
                },
                TurnEvent::Exited { code: 0 },
            ]
        );
        assert_eq!(
            events_from_value(
                &serde_json::json!({"type":"result", "session_id":"mock-fallback", "result":"ok"})
            )[0],
            TurnEvent::Session {
                id: "mock-fallback".into()
            }
        );
        assert!(
            events_from_value(
                &serde_json::json!({"type":"system", "subtype":"status", "session_id":"ignored"})
            )
            .is_empty()
        );
    }

    /// Mock argv/stdin roundtrip, not proof of native CLI history continuity.
    #[tokio::test]
    async fn mock_session_ids_roundtrip_without_crossing_conversations() {
        let dir = std::env::temp_dir().join(format!(
            "agker-mock-resume-{}-{}",
            std::process::id(),
            unique_suffix()
        ));
        std::fs::create_dir(&dir).unwrap();
        for agent in ["claude", "codex"] {
            // The fake CLI emits each id; the caller explicitly owns the map.
            let mut sessions = std::collections::HashMap::new();
            for conversation in ["a", "b", "a"] {
                let id = format!("mock-{agent}-{conversation}");
                let args_file = dir.join("args");
                let stdin_file = dir.join("stdin");
                let mut spec = TurnSpec::new("unused", "new prompt\n--not-a-flag");
                spec.agent = agent.into();
                spec.resume = sessions.get(conversation).cloned();
                spec.env = vec![
                    ("MOCK_ARGS".into(), args_file.to_string_lossy().into_owned()),
                    (
                        "MOCK_STDIN".into(),
                        stdin_file.to_string_lossy().into_owned(),
                    ),
                ];
                let frame = if agent == "claude" {
                    serde_json::json!({"type":"system", "subtype":"init", "session_id":id})
                } else {
                    serde_json::json!({"type":"thread.started", "thread_id":id})
                };
                let script = format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$MOCK_ARGS\"\n{}printf '%s\\n' '{}'\n",
                    if agent == "codex" {
                        "tee \"$MOCK_STDIN\" >/dev/null\n"
                    } else {
                        ""
                    },
                    frame
                );
                let events = collector();
                run_turn_with_script(&script, spec.clone(), sink_into(&events))
                    .unwrap()
                    .wait()
                    .await
                    .unwrap();
                let args: Vec<String> = std::fs::read_to_string(&args_file)
                    .unwrap()
                    .lines()
                    .map(str::to_string)
                    .collect();
                if let Some(resume) = &spec.resume {
                    assert_eq!(resume, &id);
                    if agent == "codex" {
                        assert!(args.ends_with(&[
                            "resume".into(),
                            "--".into(),
                            id.clone(),
                            "-".into()
                        ]));
                    } else {
                        assert!(args.windows(2).any(|pair| pair == ["--resume", &id]));
                    }
                } else {
                    assert!(!args.iter().any(|arg| arg == "resume" || arg == "--resume"));
                }
                if agent == "codex" {
                    assert_eq!(std::fs::read_to_string(&stdin_file).unwrap(), spec.prompt);
                    assert!(!args.iter().any(|arg| arg.contains("new prompt")));
                }
                let received = lock(&events)
                    .iter()
                    .find_map(|event| match event {
                        TurnEvent::Session { id } => Some(id.clone()),
                        _ => None,
                    })
                    .unwrap();
                assert_eq!(received, id);
                sessions.insert(conversation, received);
            }
            assert_ne!(sessions["a"], sessions["b"]);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mock_codex_snapshots_do_not_duplicate_text_and_errors_are_terminal() {
        for frame in ["item.started", "item.updated"] {
            assert!(events_from_codex(&serde_json::json!({"type":frame, "item":{"type":"agent_message", "text":"snapshot"}})).is_empty());
        }
        assert_eq!(
            events_from_codex(
                &serde_json::json!({"type":"turn.failed", "error":{"message":"permission denied"}})
            ),
            vec![TurnEvent::Result {
                text: "permission denied".into(),
                is_error: true
            }]
        );
        assert_eq!(
            events_from_codex(
                &serde_json::json!({"type":"error", "message":"authentication failed"})
            ),
            vec![TurnEvent::Result {
                text: "authentication failed".into(),
                is_error: true
            }]
        );
        assert!(
            events_from_codex(&serde_json::json!({"type":"thread.started", "thread_id":""}))
                .is_empty()
        );
        // Codex documents error items as non-fatal, unlike turn.failed.
        assert!(events_from_codex(&serde_json::json!({"type":"item.completed", "item":{"type":"error", "message":"retrying"}})).is_empty());
    }

    #[tokio::test]
    async fn mock_logical_failure_survives_zero_process_exit() {
        for (agent, frame, expected) in [
            (
                "codex",
                r#"{"type":"turn.failed","error":{"message":"mock denial"}}"#,
                "mock denial",
            ),
            (
                "claude",
                r#"{"type":"result","subtype":"error_during_execution","errors":["mock denial"]}"#,
                "mock denial",
            ),
            (
                "claude",
                r#"{"type":"result","is_error":true}"#,
                "Claude turn failed",
            ),
        ] {
            let mut spec = TurnSpec::new("unused", "hi");
            spec.agent = agent.into();
            let events = collector();
            let script = format!("#!/bin/sh\nprintf '%s\\n' '{frame}'\nexit 0\n");
            assert_eq!(
                run_turn_with_script(&script, spec, sink_into(&events))
                    .unwrap()
                    .wait()
                    .await
                    .unwrap()
                    .code,
                0
            );
            assert!(lock(&events).contains(&TurnEvent::Result {
                text: expected.into(),
                is_error: true
            }));
        }
    }

    #[tokio::test]
    async fn resume_rejects_empty_or_option_like_ids_and_unverified_adapters() {
        for id in ["", " ", "--last", "id with spaces", "bad\0id"] {
            let mut spec = TurnSpec::new("/bin/true", "hi");
            spec.resume = Some(id.into());
            match run_claude_turn(spec, |_| {}) {
                Ok(_) => panic!("invalid native id must not launch"),
                Err(err) => assert_eq!(err.kind(), io::ErrorKind::InvalidInput),
            }
        }
        let mut spec = TurnSpec::new("/bin/true", "hi");
        spec.agent = "gemini".into();
        spec.resume = Some("native-id".into());
        match run_claude_turn(spec, |_| {}) {
            Ok(_) => panic!("unverified adapter must not silently start a new session"),
            Err(err) => assert_eq!(err.kind(), io::ErrorKind::Unsupported),
        }
    }

    #[tokio::test]
    async fn unimplemented_agent_is_refused_with_a_hint() {
        let mut spec = TurnSpec::new("/bin/true", "hi");
        spec.agent = "codebuddy".into();
        match run_claude_turn(spec, |_| {}) {
            Ok(_) => panic!("kimi has no one-shot mode"),
            Err(err) => {
                assert_eq!(err.kind(), io::ErrorKind::Unsupported);
                assert!(err.to_string().contains("codebuddy"), "{err}");
            }
        }
    }

    #[tokio::test]
    async fn maps_tool_use_and_streamed_deltas() {
        let script = r#"#!/bin/sh
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}'
printf '%s\n' '{"type":"content_block_delta","delta":{"text":"patching"}}'
"#;
        let events = collector();
        let handle =
            run_turn_with_script(script, TurnSpec::new("unused", "hi"), sink_into(&events))
                .expect("spawn fake cli");
        let outcome = handle.wait().await.expect("turn completes");
        assert_eq!(outcome.code, 0);
        assert_eq!(
            *lock(&events),
            vec![
                TurnEvent::Started,
                TurnEvent::ToolUse {
                    name: "Bash".into()
                },
                TurnEvent::Text {
                    delta: "patching".into()
                },
                TurnEvent::Exited { code: 0 },
            ]
        );
    }
}
