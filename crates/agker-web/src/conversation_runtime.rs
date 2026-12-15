//! Gateway-owned turns. Persistence is the replay queue; sockets hold only cursors.
use super::{App, data_home, node_env, private_bin, resolve_route, workspace};
use agker_agents::turn::TurnCancelHandle;
use agker_agents::{Provider, TurnEvent, TurnSpec, locate, run_claude_turn};
use agker_protocol::methods;
use agker_store::{
    conversation::{ChatClaim, ChatError},
    task_workflow::{TaskEdit, TaskWorkflowError},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

type CancelSignal = Arc<dyn Fn() -> bool + Send + Sync>;

struct CancelEntry {
    conversation_id: String,
    request_id: Option<String>,
    plain: bool,
    signal: Option<CancelSignal>,
    cancel_pending: usize,
    cancel_committed: bool,
    signalled: bool,
    /// The run owner has ended; no handle can attach after this point.
    attach_closed: bool,
    unregister_pending: bool,
}

/// Outcome of committing a Store-accepted cancellation to the in-memory registry.
/// Every variant is a real state: none of them may be reported as `pending`.
enum CommitOutcome {
    /// A handle is attached; the caller must invoke it outside the registry lock.
    Deliver(CancelSignal),
    /// No handle has attached yet; `attach_signal` will deliver exactly once.
    AwaitingAttach,
    /// The run ended before a handle attached; the Store recorded cancellation,
    /// but there is no live handle to signal and no future attach is possible.
    NoHandleTerminal,
    /// An earlier stop already delivered the signal for this run.
    AlreadyRequested,
    /// The entry vanished or the registry is poisoned after Store committed.
    Unavailable,
}
static CANCELS: OnceLock<Mutex<HashMap<String, CancelEntry>>> = OnceLock::new();
fn cancels() -> &'static Mutex<HashMap<String, CancelEntry>> {
    CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn register(run_id: &str, cid: &str, request_id: Option<String>, plain: bool) -> bool {
    if let Ok(mut entries) = cancels().lock() {
        if entries.contains_key(run_id) {
            return false;
        }
        entries.insert(
            run_id.to_string(),
            CancelEntry {
                conversation_id: cid.into(),
                request_id,
                plain,
                signal: None,
                cancel_pending: 0,
                cancel_committed: false,
                signalled: false,
                attach_closed: false,
                unregister_pending: false,
            },
        );
        true
    } else {
        false
    }
}
fn cancel_committed(run_id: &str) -> bool {
    cancels()
        .lock()
        .ok()
        .and_then(|entries| entries.get(run_id).map(|entry| entry.cancel_committed))
        .unwrap_or(false)
}
fn has_cancel_entry(run_id: &str) -> bool {
    cancels()
        .lock()
        .ok()
        .is_some_and(|entries| entries.contains_key(run_id))
}
fn prepare_cancel(
    run_id: &str,
    cid: &str,
    request_id: Option<&str>,
) -> Result<bool, (i32, String)> {
    let mut entries = cancels()
        .lock()
        .map_err(|_| internal("cancel registry poisoned"))?;
    let Some(entry) = entries.get_mut(run_id) else {
        return Ok(false);
    };
    if !entry.plain {
        return Err(invalid(
            "only plain chat runs can be stopped; task runs do not support in-flight cancellation and squad runs cancel between steps",
        ));
    }
    if entry.conversation_id != cid
        || request_id.is_some_and(|r| entry.request_id.as_deref() != Some(r))
    {
        return Err(invalid(
            "cancellation identifiers do not match the registered run",
        ));
    }
    entry.cancel_pending += 1;
    Ok(true)
}
/// Drop an entry whose lifecycle is over: its owner unregistered it and no stop
/// is still in flight for it. An attached-but-unsignalled commit must be kept for
/// the later `attach_signal`.
fn reap_locked(entries: &mut HashMap<String, CancelEntry>, run_id: &str) {
    let settled = entries.get(run_id).is_some_and(|entry| {
        entry.unregister_pending
            && entry.cancel_pending == 0
            && (entry.attach_closed || !entry.cancel_committed || entry.signalled)
    });
    if settled {
        entries.remove(run_id);
    }
}
fn reap(run_id: &str) {
    if let Ok(mut entries) = cancels().lock() {
        reap_locked(&mut entries, run_id);
    }
}
fn rollback_cancel_intent(run_id: &str) {
    if let Ok(mut entries) = cancels().lock() {
        if let Some(entry) = entries.get_mut(run_id) {
            entry.cancel_pending = entry.cancel_pending.saturating_sub(1);
        }
        reap_locked(&mut entries, run_id);
    }
}
fn take_committed_signal(entry: &mut CancelEntry) -> Option<CancelSignal> {
    if entry.cancel_committed
        && !entry.signalled
        && let Some(signal) = entry.signal.clone()
    {
        entry.signalled = true;
        return Some(signal);
    }
    None
}
fn commit_cancel(run_id: &str) -> CommitOutcome {
    let mut entries = match cancels().lock() {
        Ok(entries) => entries,
        Err(_) => return CommitOutcome::Unavailable,
    };
    let Some(entry) = entries.get_mut(run_id) else {
        return CommitOutcome::Unavailable;
    };
    entry.cancel_pending = entry.cancel_pending.saturating_sub(1);
    entry.cancel_committed = true;
    if entry.signalled {
        // A repeated stop: the Store is idempotent, the signal already fired.
        reap_locked(&mut entries, run_id);
        return CommitOutcome::AlreadyRequested;
    }
    match entry.signal.clone() {
        Some(signal) => {
            entry.signalled = true;
            CommitOutcome::Deliver(signal)
        }
        None if entry.attach_closed => {
            reap_locked(&mut entries, run_id);
            CommitOutcome::NoHandleTerminal
        }
        None => CommitOutcome::AwaitingAttach,
    }
}
fn attach_signal(run_id: &str, signal: CancelSignal) -> bool {
    let signal_to_call = match cancels().lock() {
        Ok(mut entries) => match entries.get_mut(run_id) {
            Some(entry) if !entry.attach_closed => {
                entry.signal = Some(signal);
                take_committed_signal(entry)
            }
            Some(_) => return false,
            None => return false,
        },
        Err(_) => return false,
    };
    let delivered = signal_to_call.is_some_and(|f| f());
    // Delivery is the last event an entry needs; a deferred unregister is now safe.
    reap(run_id);
    delivered
}
/// A turn that lost the Store race to a cancellation is a cancellation, never a
/// failure. Only a plain chat stop that is still submitting or already committed
/// qualifies: task/squad runs (`plain == false`) are never swallowed, and a
/// naturally finished turn has no cancel state to match (the stop would have seen
/// `AlreadyTerminal` and rolled its intent back).
fn not_running_is_cancelled(run_id: &str, plain_chat: bool) -> bool {
    plain_chat
        && cancels()
            .lock()
            .ok()
            .and_then(|entries| {
                entries
                    .get(run_id)
                    .map(|entry| entry.plain && entry.cancel_committed)
            })
            .unwrap_or(false)
}
fn attach(run_id: &str, handle: TurnCancelHandle) -> bool {
    attach_signal(run_id, Arc::new(move || handle.cancel()))
}
struct CancelRegistration(String);
impl Drop for CancelRegistration {
    fn drop(&mut self) {
        unregister(&self.0);
    }
}
fn unregister(run_id: &str) {
    if let Ok(mut entries) = cancels().lock()
        && let Some(entry) = entries.get_mut(run_id)
    {
        entry.attach_closed = true;
        if entry.cancel_pending > 0
            || (entry.cancel_committed && !entry.signalled && entry.signal.is_some())
        {
            entry.unregister_pending = true;
        } else {
            entries.remove(run_id);
        }
    }
}
fn lookup(run_id: &str) -> Option<(String, Option<String>, bool, bool)> {
    cancels().lock().ok()?.get(run_id).map(|entry| {
        (
            entry.conversation_id.clone(),
            entry.request_id.clone(),
            entry.plain,
            entry.cancel_pending > 0 || entry.cancel_committed,
        )
    })
}

/// Lifetime owner lock prevents two gateways recovering each other's live runs.
#[cfg(unix)]
pub fn claim_gateway_home(home: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(home.join(".gateway.lock"))?;
    // SAFETY: flock borrows a valid file descriptor; File retains ownership and
    // automatically releases the advisory lock on gateway exit.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(std::io::Error::other(
            "another gateway owns this AGKER_HOME",
        ));
    }
    Ok(file)
}
#[cfg(not(unix))]
pub fn claim_gateway_home(_home: &std::path::Path) -> std::io::Result<std::fs::File> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "exclusive gateway home locking is unavailable on this platform",
    ))
}

pub(super) type RpcResult = Result<Value, (i32, String)>;
pub type Watches = Arc<Mutex<HashMap<String, i64>>>;
pub(super) fn internal(message: impl ToString) -> (i32, String) {
    (-32603, message.to_string())
}
pub(super) fn invalid(message: impl ToString) -> (i32, String) {
    (-32602, message.to_string())
}
fn chat_error(error: ChatError) -> (i32, String) {
    let code = match &error {
        ChatError::NotFound => -32001,
        ChatError::Busy(_) => -32009,
        ChatError::RequestConflict | ChatError::InvalidCursor => -32602,
        ChatError::MissingSession => -32005,
        _ => -32603,
    };
    (code, error.to_string())
}
pub(super) fn task_error(error: TaskWorkflowError) -> (i32, String) {
    let code = match &error {
        TaskWorkflowError::NotFound(_) => -32001,
        TaskWorkflowError::Database(_) => -32603,
        _ => -32602,
    };
    (code, error.to_string())
}
pub(super) fn field<'a>(p: &'a Value, key: &str) -> Result<&'a str, (i32, String)> {
    p.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| invalid(format!("{key} required")))
}
fn optional<'a>(p: &'a Value, key: &str) -> Result<Option<&'a str>, (i32, String)> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        _ => Err(invalid(format!("{key} must be a string"))),
    }
}
fn dependencies(p: &Value) -> Result<Option<Vec<String>>, (i32, String)> {
    match p.get("dependencies") {
        None => Ok(None),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| invalid("dependencies must contain strings"))
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Some),
        _ => Err(invalid("dependencies must be an array")),
    }
}
fn watch(watches: &Watches, cid: &str, cursor: i64) -> Result<(), (i32, String)> {
    let mut w = watches
        .lock()
        .map_err(|_| internal("watch state poisoned"))?;
    if !w.contains_key(cid) && w.len() >= 32 {
        return Err(invalid("at most 32 watched conversations per socket"));
    }
    w.insert(cid.to_string(), cursor);
    Ok(())
}
fn token_matches(expected: &str, supplied: Option<&str>) -> bool {
    supplied == Some(expected)
}
fn require_token(app: &App, p: &Value) -> Result<(), (i32, String)> {
    if !token_matches(&app.token, p.get("token").and_then(Value::as_str)) {
        Err((-32010, "session token required".into()))
    } else {
        Ok(())
    }
}

pub fn handles(method: &str) -> bool {
    matches!(
        method,
        methods::CHAT_SEND
            | methods::CHAT_STOP
            | "conversations.watch"
            | "conversations.history"
            | "conversations.unwatch"
            | "conversations.run"
            | "tasks.create"
            | "tasks.get"
            | "tasks.draftPlan"
            | "tasks.update"
            | "tasks.submit"
            | "tasks.submitPlan"
            | "tasks.approve"
            | "tasks.reject"
            | "tasks.accept"
            | "tasks.rework"
            | "tasks.cancel"
            | "tasks.dependencies"
            | "tasks.setDependencies"
            | "tasks.run"
            | "tasks.delegate"
            | "tasks.setStatus"
    )
}

fn finalize_registration_conflict(
    app: &App,
    run_id: &str,
    task: Option<&TaskAttempt>,
    message: &str,
) {
    match app.store.lock() {
        Ok(store) => {
            if let Err(error) = store.chat_finish(run_id, "", Some(message), -1, 0) {
                eprintln!("[agker-chat] failed to finalize registration conflict: {error}");
            }
            if let Some(task) = task
                && let Err(error) = store.task_fail(&task.id, &task.run_id, message)
            {
                eprintln!("[agker-task] failed to finalize registration conflict: {error}");
            }
        }
        Err(_) => eprintln!("[agker-chat] store poisoned while finalizing registration conflict"),
    }
}
fn stop_without_entry(app: &App, cid: &str, run_id: &str, request_id: Option<&str>) -> RpcResult {
    let observed = app
        .store
        .lock()
        .map_err(|_| internal("store poisoned"))?
        .chat_run(run_id)
        .map_err(chat_error)?
        .ok_or_else(|| (-32001, "run not found".into()))?;
    if observed.conversation_id != cid {
        return Err(invalid(
            "cancellation identifiers do not match the stored run",
        ));
    }
    if observed.status == "running" {
        return Err(invalid(
            "run is running but has no cancellable registration in this gateway",
        ));
    }
    let result = app
        .store
        .lock()
        .map_err(|_| internal("store poisoned"))?
        .chat_cancel(run_id, request_id, Some(cid));
    match result {
        Ok(run) => {
            let delivery = "not-available";
            Ok(
                json!({"conversationId":cid,"runId":run_id,"cancelRecorded":false,"runStatus":run.status,"signalRequested":false,"signalDelivery":delivery}),
            )
        }
        Err(ChatError::AlreadyTerminal(status)) => Ok(
            json!({"conversationId":cid,"runId":run_id,"cancelRecorded":false,"runStatus":status,"signalRequested":false,"signalDelivery":"not-available"}),
        ),
        Err(ChatError::NotFound) => Err((-32001, "run not found".into())),
        Err(ChatError::NotCurrent) => Err(invalid(
            "cancellation identifiers do not match the stored run",
        )),
        Err(error) => Err(chat_error(error)),
    }
}

pub fn dispatch(app: &App, method: &str, p: &Value, watches: &Watches) -> RpcResult {
    require_token(app, p)?;
    if method == methods::CHAT_STOP {
        let cid = field(p, "conversationId")?;
        let run_id = field(p, "runId")?;
        let request_id = optional(p, "requestId")?;
        // Reaped registrations cannot signal; let Store validate and report state.
        if !has_cancel_entry(run_id) {
            return stop_without_entry(app, cid, run_id, request_id);
        }
        // Acquire and release registry before Store; intent closes the unregister race.
        if !prepare_cancel(run_id, cid, request_id)? {
            return stop_without_entry(app, cid, run_id, request_id);
        }
        let cancelled = app
            .store
            .lock()
            .map_err(|_| {
                rollback_cancel_intent(run_id);
                internal("store poisoned")
            })?
            .chat_cancel(run_id, request_id, Some(cid));
        let run = match cancelled {
            Ok(run) => run,
            Err(ChatError::NotCurrent) => {
                rollback_cancel_intent(run_id);
                return Err(invalid("cancel target is no longer current"));
            }
            Err(ChatError::NotFound) => {
                rollback_cancel_intent(run_id);
                return Err((-32001, "run not found".into()));
            }
            Err(ChatError::AlreadyTerminal(status)) => {
                rollback_cancel_intent(run_id);
                return Ok(
                    json!({"conversationId":cid,"runId":run_id,"cancelRecorded":false,"runStatus":status,"signalRequested":false,"signalDelivery":"not-available"}),
                );
            }
            Err(error) => {
                rollback_cancel_intent(run_id);
                return Err(chat_error(error));
            }
        };
        // Store accepted cancellation: commit under lock, invoke closure outside it.
        // Every branch reports the real state; a lost registry entry is an error,
        // never a fabricated `cancelRecorded` success.
        let (signal, signal_requested) = match commit_cancel(run_id) {
            CommitOutcome::Deliver(signal) => {
                let delivered = signal();
                reap(run_id);
                (
                    if delivered {
                        "delivered"
                    } else {
                        "not-available"
                    },
                    true,
                )
            }
            // This is a present-tense report, never a promise of future delivery.
            CommitOutcome::AwaitingAttach => ("pending-attach", true),
            CommitOutcome::NoHandleTerminal => ("not-available", false),
            CommitOutcome::AlreadyRequested => ("already-requested", true),
            CommitOutcome::Unavailable => {
                return Err(internal(
                    "cancellation was stored but its run registration is gone",
                ));
            }
        };
        return Ok(
            json!({"conversationId":cid,"runId":run_id,"cancelRecorded":true,"runStatus":run.status,"signalRequested":signal_requested,"signalDelivery":signal}),
        );
    }
    if method == methods::CHAT_SEND {
        let cid = field(p, "conversationId")?;
        let prompt = field(p, "prompt")?;
        if prompt.len() > 1024 * 1024 {
            return Err(invalid("prompt exceeds 1 MiB"));
        }
        let request_id = optional(p, "requestId")?;
        if request_id.is_some_and(|s| s.is_empty() || s.len() > 200) {
            return Err(invalid("requestId must contain 1..200 bytes"));
        }
        let model = optional(p, "model")?.map(str::to_string);
        let provider = p.get("provider").cloned();
        // Hash only what determines this request. Credentials are never stored in events.
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(json!([prompt, model, provider]).to_string().as_bytes())
        );
        // Reserve the socket subscription before committing acceptance; a full watch set
        // must not return an error after it has already launched an unseen run.
        let old = watches
            .lock()
            .map_err(|_| internal("watch state poisoned"))?
            .get(cid)
            .copied();
        watch(watches, cid, old.unwrap_or(0))?;
        let claim = app
            .store
            .lock()
            .map_err(|_| internal("store poisoned"))?
            .chat_begin(cid, prompt, request_id, &fingerprint)
            .map_err(chat_error)?;
        // Existing watchers already have their own cursor. Retrying a send does not rewind it.
        if old.is_none() {
            watch(watches, cid, claim.first_seq - 1)?;
        }
        let response = json!({"accepted":true,"runId":claim.run.id,"conversationId":cid,"status":claim.run.status,"duplicate":claim.duplicate});
        if !claim.duplicate {
            if !register(&claim.run.id, cid, request_id.map(str::to_string), true) {
                finalize_registration_conflict(
                    app,
                    &claim.run.id,
                    None,
                    "run registration conflict",
                );
                return Err(invalid("run is already registered"));
            }
            spawn_claim(
                app.clone(),
                claim,
                prompt.to_string(),
                provider,
                model,
                None,
                None,
            );
        }
        return Ok(response);
    }
    if matches!(
        method,
        "conversations.watch"
            | "conversations.history"
            | "conversations.run"
            | "conversations.unwatch"
    ) {
        let cid = field(p, "conversationId")?;
        if method == "conversations.unwatch" {
            watches
                .lock()
                .map_err(|_| internal("watch state poisoned"))?
                .remove(cid);
            return Ok(json!({"ok":true}));
        }
        let after = match p.get("afterSeq") {
            None => 0,
            Some(v) => v
                .as_i64()
                .filter(|n| *n >= 0)
                .ok_or_else(|| invalid("afterSeq must be a nonnegative integer"))?,
        };
        let limit = match p.get("limit") {
            None => 100,
            Some(v) => v
                .as_u64()
                .filter(|n| *n > 0 && *n <= 500)
                .ok_or_else(|| invalid("limit must be 1..500"))? as usize,
        };
        let page = app
            .store
            .lock()
            .map_err(|_| internal("store poisoned"))?
            .chat_history(cid, after, limit)
            .map_err(chat_error)?;
        if method == "conversations.watch" {
            watch(watches, cid, page.next_seq)?;
        }
        return serde_json::to_value(page).map_err(internal);
    }
    if method == "tasks.draftPlan" {
        return Err((
            -32601,
            "tasks.draftPlan is disabled until a verified read-only planning adapter is available"
                .into(),
        ));
    }
    if method == "tasks.run" {
        return task_run(app, p, watches);
    }
    if method == "tasks.delegate" {
        return task_delegate(app, p);
    }
    let store = app.store.lock().map_err(|_| internal("store poisoned"))?;
    if method == "tasks.create" {
        let agent = field(p, "agent")?;
        if !agker_agents::AGENTS.contains(&agent) {
            return Err(invalid(format!("unknown agent: {agent}")));
        }
        if !agker_agents::capabilities(agent).conversation_adapter {
            return Err((-32005, agker_agents::unsupported_reason(agent)));
        }
        if !super::conversation_agent_installed(app, agent) {
            return Err((-32002, format!("agent not installed: {agent}")));
        }
        let edit = TaskEdit {
            title: field(p, "title")?.into(),
            description: optional(p, "description")?.unwrap_or("").into(),
            agent: Some(agent.to_string()),
            project_id: optional(p, "projectId")?.map(str::to_string),
        };
        let deps = dependencies(p)?.unwrap_or_default();
        let details = store
            .create_task_detailed(&edit, optional(p, "parentId")?, &deps)
            .map_err(task_error)?;
        return Ok(json!(details));
    }
    let id = field(p, "id")?;
    let result = match method {
        "tasks.get" => store
            .task_details(id)
            .map_err(task_error)?
            .ok_or_else(|| (-32001, "task not found".into())),
        "tasks.update" => {
            let edit = TaskEdit {
                title: field(p, "title")?.into(),
                description: optional(p, "description")?.unwrap_or("").into(),
                agent: optional(p, "agent")?.map(str::to_string),
                project_id: optional(p, "projectId")?.map(str::to_string),
            };
            let deps = dependencies(p)?;
            store
                .update_task_with_dependencies(id, &edit, deps.as_deref())
                .map_err(task_error)
        }
        "tasks.submit" | "tasks.submitPlan" => store
            .task_submit_plan(id, field(p, "plan")?)
            .map_err(task_error),
        "tasks.approve" => store
            .task_approve(id, "session-user", optional(p, "note")?)
            .map_err(task_error),
        "tasks.accept" => store
            .task_accept(id, "session-user", optional(p, "note")?)
            .map_err(task_error),
        "tasks.reject" | "tasks.rework" | "tasks.cancel" => {
            let reason = optional(p, "reason")?
                .or(optional(p, "note")?)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| invalid("reason required"))?;
            match method {
                "tasks.reject" => store.task_reject(id, "session-user", reason),
                "tasks.rework" => store.task_rework(id, "session-user", reason),
                _ => store.task_cancel(id, "session-user", reason),
            }
            .map_err(task_error)
        }
        "tasks.dependencies" | "tasks.setDependencies" => store
            .set_task_dependencies(
                id,
                &dependencies(p)?.ok_or_else(|| invalid("dependencies required"))?,
            )
            .map_err(task_error),
        "tasks.setStatus" => {
            return Err(invalid(
                "use explicit task planning, approval, review and acceptance actions",
            ));
        }
        _ => return Err((-32601, format!("unknown method: {method}"))),
    }?;
    Ok(json!(result))
}

#[derive(Default)]
struct TurnOutcome {
    code: i32,
    parse_errors: usize,
    text: String,
    error: Option<String>,
    has_result: bool,
}

struct TaskAttempt {
    id: String,
    run_id: String,
}

fn spawn_claim(
    app: App,
    claim: ChatClaim,
    prompt: String,
    provider: Option<Value>,
    model: Option<String>,
    task: Option<TaskAttempt>,
    squad: Option<SquadTurn>,
) {
    tokio::spawn(async move {
        if let Err(error) = run_claim(app, claim, prompt, provider, model, task, squad).await {
            eprintln!("[agker-chat] turn finalization failed: {}", error.1);
        }
    });
}

enum SquadTurn {
    Broadcast(String),
    Collaboration(String),
    /// Frozen project directory of a collaboration run. Never falls back to the gateway cwd.
    CollaborationCwd {
        squad_id: String,
        cwd: String,
    },
}

pub(super) async fn run_collaboration_step(
    app: App,
    claim: ChatClaim,
    prompt: String,
    squad_id: String,
    cwd: Option<String>,
) -> Result<(String, bool), (i32, String)> {
    let outcome = run_claim(
        app,
        claim,
        prompt,
        None,
        None,
        None,
        Some(match cwd {
            Some(cwd) => SquadTurn::CollaborationCwd { squad_id, cwd },
            None => SquadTurn::Collaboration(squad_id),
        }),
    )
    .await?;
    Ok((outcome.text, outcome.error.is_some()))
}

async fn run_claim(
    app: App,
    claim: ChatClaim,
    prompt: String,
    provider: Option<Value>,
    model: Option<String>,
    task: Option<TaskAttempt>,
    squad: Option<SquadTurn>,
) -> Result<TurnOutcome, (i32, String)> {
    let run_id = claim.run.id.clone();
    let cid = claim.run.conversation_id.clone();
    if lookup(&run_id).is_none() && !register(&run_id, &cid, None, false) {
        let message = "run registration conflict";
        finalize_registration_conflict(&app, &run_id, task.as_ref(), message);
        return Err(invalid("run is already registered"));
    }
    let _registration = CancelRegistration(run_id.clone());
    let agent = claim.run.agent.clone();
    let worker_app = app.clone();
    let worker_run = run_id.clone();
    let worker_cid = cid.clone();
    let task_id = task.as_ref().map(|t| t.id.clone());
    let collaboration = matches!(
        squad,
        Some(SquadTurn::Collaboration(_) | SquadTurn::CollaborationCwd { .. })
    );
    let plain_chat = task.is_none() && squad.is_none();
    // Join a separate worker so a panic is terminal, visible and persisted too.
    let joined = tokio::spawn(async move {
        execute(
            &worker_app,
            Execution {
                run_id: &worker_run,
                cid: &worker_cid,
                agent: &agent,
                prompt: &prompt,
                provider_param: provider.as_ref(),
                model: model.as_deref(),
                task_id: task_id.as_deref(),
                squad: squad.as_ref(),
            },
        )
        .await
    })
    .await;
    let outcome = match joined {
        Ok(Ok(outcome)) => outcome,
        Ok(Err((_, message))) => TurnOutcome {
            code: -1,
            error: Some(if collaboration {
                "could not execute collaboration step".into()
            } else {
                message
            }),
            ..Default::default()
        },
        Err(error) => TurnOutcome {
            code: -1,
            error: Some(if collaboration {
                "collaboration step worker failed".into()
            } else {
                format!("turn worker failed: {error}")
            }),
            ..Default::default()
        },
    };
    let store = app.store.lock().map_err(|_| internal("store poisoned"))?;
    let finish = store.chat_finish(
        &run_id,
        &outcome.text,
        outcome.error.as_deref(),
        outcome.code,
        outcome.parse_errors,
    );
    drop(store);
    match finish {
        Ok(_) => {}
        Err(ChatError::NotRunning) if not_running_is_cancelled(&run_id, plain_chat) => {
            return Ok(outcome);
        }
        Err(ChatError::NotRunning) => return Err(chat_error(ChatError::NotRunning)),
        Err(error) => return Err(chat_error(error)),
    }
    let store = app.store.lock().map_err(|_| internal("store poisoned"))?;
    if let Some(task) = task {
        if let Some(error) = &outcome.error {
            store
                .task_fail(&task.id, &task.run_id, error)
                .map_err(task_error)?;
        } else {
            let summary = if outcome.text.trim().is_empty() {
                "Agent completed with no textual output; review the persisted conversation/tool events.".to_string()
            } else {
                outcome.text.chars().take(100_000).collect::<String>()
            };
            if let Err(error) = store.task_submit_review(&task.id, &task.run_id, &summary) {
                // Never leave a task running when its CLI is already terminal.
                let message = format!("could not submit review: {error}");
                store
                    .task_fail(&task.id, &task.run_id, &message)
                    .map_err(task_error)?;
                return Err(task_error(error));
            }
        }
    }
    Ok(outcome)
}

struct Execution<'a> {
    run_id: &'a str,
    cid: &'a str,
    agent: &'a str,
    prompt: &'a str,
    provider_param: Option<&'a Value>,
    model: Option<&'a str>,
    task_id: Option<&'a str>,
    squad: Option<&'a SquadTurn>,
}

async fn execute(app: &App, execution: Execution<'_>) -> Result<TurnOutcome, (i32, String)> {
    let Execution {
        run_id,
        cid,
        agent,
        prompt,
        provider_param,
        model,
        task_id,
        squad,
    } = execution;
    #[cfg(test)]
    let program = app
        .turn_fixture
        .as_ref()
        .map(|p| p.as_ref().clone())
        .or_else(|| locate(agent, Some(&private_bin())));
    #[cfg(not(test))]
    let program = locate(agent, Some(&private_bin()));
    if cancel_committed(run_id) {
        return Ok(TurnOutcome {
            code: -1,
            error: Some("cancelled before start".into()),
            ..Default::default()
        });
    }
    let program = program.ok_or_else(|| (-32002, format!("agent not installed: {agent}")))?;
    #[cfg(test)]
    let home = app
        .turn_fixture
        .as_ref()
        .and_then(|p| p.parent())
        .map(|p| p.join("home"))
        .unwrap_or_else(data_home);
    #[cfg(not(test))]
    let home = data_home();
    let config_dir = home.join("sessions").join(cid).join("homes").join(agent);
    std::fs::create_dir_all(&config_dir).map_err(internal)?;
    let collaboration = matches!(
        squad,
        Some(SquadTurn::Collaboration(_) | SquadTurn::CollaborationCwd { .. })
    );
    let frozen_cwd = match squad {
        Some(SquadTurn::CollaborationCwd { cwd, .. }) => {
            let path = std::fs::canonicalize(cwd)
                .map_err(|_| (-32007, "团队运行绑定的项目目录已不存在".to_string()))?;
            if !path.is_dir() {
                return Err((-32007, "团队运行绑定的项目路径不是目录".into()));
            }
            if !workspace::roots(app)
                .iter()
                .any(|(_, allowed)| path.starts_with(allowed))
            {
                return Err((
                    -32007,
                    "团队运行绑定的项目目录已不在允许的工作区根目录内".into(),
                ));
            }
            Some(path)
        }
        Some(SquadTurn::Collaboration(_)) => {
            return Err((
                -32007,
                "团队运行缺少登记项目，已拒绝使用网关目录启动".into(),
            ));
        }
        _ => None,
    };
    let project_id = if collaboration {
        // Collaboration runs use the frozen project cwd; never the gateway directory.
        None
    } else {
        app.store
            .lock()
            .map_err(|_| internal("store poisoned"))?
            .get_conversation_configuration(cid)
            .map_err(internal)?
            .and_then(|c| c.project_id)
    };
    let cwd = match (frozen_cwd, project_id) {
        (Some(path), _) => Some(path),
        (None, Some(id)) => Some(workspace::project_path(app, &id).map_err(|e| (-32007, e))?),
        (None, None) => None,
    };
    let route = resolve_route(app, agent, provider_param, model)?;
    let model = route.model.as_deref();
    if !agker_agents::capabilities(agent).conversation_adapter {
        return Err((-32005, agker_agents::unsupported_reason(agent)));
    }
    // The lease covers CLI execution and stream finalization. Never point a CLI
    // at the mutable compatibility proxy: a parallel provider edit must not reroute it.
    let proxy_lease = match route.upstream {
        Some(upstream) => Some(
            agker_proxy::IsolatedProxy::start(upstream, uuid::Uuid::new_v4().simple().to_string())
                .await
                .map_err(|_| internal("cannot start isolated provider proxy"))?,
        ),
        None => None,
    };
    let provider = proxy_lease.as_ref().map(|lease| Provider {
        base_url: lease.base_url.clone(),
        token: lease.token.clone(),
        model: route.model.clone(),
    });
    let scope = format!(
        "{:x}",
        Sha256::digest(
            json!([agent, config_dir, cwd, route.scope])
                .to_string()
                .as_bytes()
        )
    );
    let (resume, scope) = app
        .store
        .lock()
        .map_err(|_| internal("store poisoned"))?
        .chat_prepare_context_scope(cid, run_id, &scope)
        .map_err(chat_error)?;
    let spec = TurnSpec {
        program,
        prompt: prompt.into(),
        agent: agent.into(),
        model: model.map(str::to_string),
        cwd,
        config_dir: Some(config_dir),
        provider,
        resume,
        env: node_env(&home),
    };
    let state = Arc::new(Mutex::new(TurnOutcome::default()));
    let sink = state.clone();
    let store = app.store.clone();
    let run = run_id.to_string();
    let cid = cid.to_string();
    let task = task_id.map(str::to_string);
    let squad = squad.map(|turn| match turn {
        SquadTurn::Broadcast(id) | SquadTurn::Collaboration(id) => id.clone(),
        SquadTurn::CollaborationCwd { squad_id, .. } => squad_id.clone(),
    });
    // Only a plain chat turn may treat a lost Store race as its own cancellation.
    let plain_turn = task.is_none() && squad.is_none();
    let mut exited = false;
    let handle = run_claude_turn(spec, move |event| {
        // A descendant can keep stdout open after the CLI exits. Terminal
        // events are final for every turn, not just collaboration output.
        if exited {
            return;
        }
        exited = matches!(event, TurnEvent::Exited { .. });
        let mut out = match sink.lock() {
            Ok(s) => s,
            Err(_) => {
                eprintln!("[agker-chat] outcome state poisoned");
                return;
            }
        };
        let mut payload = match &event {
            TurnEvent::Started => json!({"type":"started"}),
            TurnEvent::Session { id } => json!({"type":"session","id":id}),
            TurnEvent::Text { delta } => {
                out.text.push_str(delta);
                json!({"type":"text","delta":delta})
            }
            TurnEvent::ToolUse { name } => json!({"type":"tool","name":name}),
            TurnEvent::Result { text, is_error } => {
                out.has_result = true;
                // Provider failures may echo credentials or raw responses. Do not
                // persist that diagnostic as collaboration output or chat history.
                let text = if collaboration && *is_error {
                    "agent reported a turn error"
                } else {
                    text.as_str()
                };
                if *is_error {
                    out.error = Some(text.to_string());
                }
                if out.text.is_empty() && !(collaboration && *is_error) {
                    out.text.push_str(text);
                }
                json!({"type":"result","text":text,"isError":is_error})
            }
            TurnEvent::Exited { code } => json!({"type":"exited","code":code}),
        };
        if let Some(id) = &task {
            payload["taskId"] = json!(id);
        }
        if let Some(id) = &squad {
            payload["squadId"] = json!(id);
        }
        let result = store
            .lock()
            .map_err(|_| "store poisoned".to_string())
            .and_then(|s| {
                if let TurnEvent::Session { id } = &event {
                    s.chat_save_session(&cid, &scope, id)
                        .map_err(|e| e.to_string())?;
                }
                s.chat_append(&run, payload).map_err(|e| e.to_string())?;
                Ok(())
            });
        if let Err(error) = result {
            if error == ChatError::NotRunning.to_string()
                && not_running_is_cancelled(&run, plain_turn)
            {
                return;
            }
            eprintln!("[agker-chat] event persistence failed: {error}");
            out.error = Some(error);
        }
    })
    .map_err(internal)?;
    // attach returning true means attach_signal delivered the committed signal there.
    let _ = attach(run_id, handle.cancel_handle());
    let result = handle.wait().await;
    let mut out = state
        .lock()
        .map_err(|_| internal("outcome state poisoned"))?;
    match result {
        Ok(result) => {
            out.code = result.code;
            out.parse_errors = result.parse_errors;
            if result.code != 0 && out.error.is_none() {
                out.error = Some(format!("agent exited with code {}", result.code));
            }
            if result.parse_errors > 0 && out.error.is_none() {
                out.error = Some(format!(
                    "agent output contained {} invalid protocol lines",
                    result.parse_errors
                ));
            }
        }
        Err(error) => {
            out.code = -1;
            out.error = Some(if collaboration {
                "could not wait for collaboration agent".into()
            } else {
                format!("agent wait failed: {error}")
            });
        }
    }
    if out.error.is_none() {
        // Structured protocols must positively report a completed turn. An exit
        // code of zero (or valid but unknown JSON) is not completion evidence.
        // The legacy plain-text adapter can only attest nonempty output + exit.
        let has_output = if agker_agents::capabilities(agent).protocol == "gemini-print" {
            !out.text.trim().is_empty()
        } else {
            out.has_result
        };
        if !has_output {
            out.error = Some("agent exited without a completed response".into());
        }
    }
    Ok(std::mem::take(&mut *out))
}

fn task_run(app: &App, p: &Value, watches: &Watches) -> RpcResult {
    let id = field(p, "id")?;
    for key in ["prompt", "provider", "model", "agent", "projectId"] {
        if p.get(key).is_some() {
            return Err(invalid(
                "tasks.run uses the approved snapshot; runtime overrides are not allowed",
            ));
        }
    }
    let attempt = app
        .store
        .lock()
        .map_err(|_| internal("store poisoned"))?
        .task_start(id)
        .map_err(task_error)?;
    let preparation: Result<(String, String, ChatClaim), (i32, String)> = (|| {
        let store = app.store.lock().map_err(|_| internal("store poisoned"))?;
        let conversation = store
            .create_conversation(&attempt.task.title, attempt.task.agent.as_deref())
            .map_err(internal)?;
        store
            .set_conversation_project(&conversation.id, attempt.task.project_id.as_deref())
            .map_err(internal)?;
        store
            .task_attach_conversation(id, &attempt.run_id, &conversation.id)
            .map_err(task_error)?;
        let prompt = format!(
            "{}\n\n{}\n\nApproved plan:\n{}",
            attempt.task.title,
            attempt.task.description,
            attempt.task.plan.as_deref().unwrap_or("")
        );
        let claim = store
            .chat_begin(&conversation.id, &prompt, None, &attempt.run_id)
            .map_err(chat_error)?;
        Ok((conversation.id, prompt, claim))
    })();
    let (cid, prompt, claim) = match preparation {
        Ok(prepared) => prepared,
        Err(error) => {
            if let Ok(store) = app.store.lock()
                && let Err(failure) = store.task_fail(id, &attempt.run_id, &error.1)
            {
                eprintln!("[agker-task] failed to persist launch failure: {failure}");
            }
            return Err(error);
        }
    };
    // Subscription exhaustion must not strand an already-claimed task. It is okay
    // to launch without auto-watch: acceptance contains cid for an explicit watch.
    if let Err(error) = watch(watches, &cid, claim.first_seq - 1) {
        eprintln!("[agker-task] auto-watch failed: {}", error.1);
    }
    let response = json!({"accepted":true,"taskId":id,"conversationId":cid,"runId":attempt.run_id,"chatRunId":claim.run.id,"status":"running"});
    spawn_claim(
        app.clone(),
        claim,
        prompt,
        None,
        None,
        Some(TaskAttempt {
            id: id.into(),
            run_id: attempt.run_id,
        }),
        None,
    );
    Ok(response)
}

fn task_delegate(app: &App, p: &Value) -> RpcResult {
    let parent_id = field(p, "id")?;
    let store = app.store.lock().map_err(|_| internal("store poisoned"))?;
    let parent = store
        .task_details(parent_id)
        .map_err(task_error)?
        .ok_or_else(|| (-32001, "task not found".into()))?;
    let prompt = optional(p, "prompt")?
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&parent.title);
    let edit = TaskEdit {
        title: super::task_title_from(prompt, &parent.title),
        description: prompt.into(),
        agent: optional(p, "agent")?
            .map(str::to_string)
            .or(parent.agent.clone()),
        project_id: parent.project_id.clone(),
    };
    let task = store
        .create_task_detailed(&edit, Some(parent_id), &[])
        .map_err(task_error)?;
    Ok(json!({"taskId":task.id,"status":"pending","requiresApproval":true,"task":task}))
}

pub async fn squad_send(app: &App, p: &Value, watches: &Watches) -> RpcResult {
    require_token(app, p)?;
    let id = field(p, "squadId")?;
    let prompt = field(p, "prompt")?;
    let squad = app
        .store
        .lock()
        .map_err(|_| internal("store poisoned"))?
        .get_squad(id)
        .map_err(internal)?
        .ok_or_else(|| (-32001, "squad not found".into()))?;
    let mut replies = Vec::new();
    for agent in &squad.members {
        let (claim, cid) = {
            let store = app.store.lock().map_err(|_| internal("store poisoned"))?;
            let conversation = store
                .create_conversation(&format!("团队 · {} · {}", squad.name, agent), Some(agent))
                .map_err(internal)?;
            let claim = store
                .chat_begin(&conversation.id, prompt, None, "")
                .map_err(chat_error)?;
            (claim, conversation.id)
        };
        if let Err(error) = watch(watches, &cid, claim.first_seq - 1) {
            eprintln!("[agker-squad] auto-watch failed: {}", error.1);
        }
        match run_claim(app.clone(),claim,prompt.into(),p.get("provider").cloned(),optional(p,"model")?.map(str::to_string),None,Some(SquadTurn::Broadcast(id.into()))).await {
            Ok(out)=>replies.push(json!({"agent":agent,"conversationId":cid,"ok":out.error.is_none(),"code":out.code,"text":out.text,"error":out.error})),
            Err((code,message))=>replies.push(json!({"agent":agent,"conversationId":cid,"ok":false,"code":code,"text":message})),
        }
    }
    Ok(json!({"replies":replies}))
}

#[cfg(all(test, unix))]
#[path = "conversation_runtime_tests.rs"]
mod tests;

#[cfg(test)]
mod cancellation_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn unique() -> String {
        format!("cancel-test-{}", uuid::Uuid::new_v4())
    }
    fn cleanup(id: &str) {
        unregister(id);
    }

    fn test_app() -> App {
        use agker_store::Store;
        use std::collections::HashSet;
        App {
            port: 0,
            home: std::env::temp_dir(),
            workspace_roots: Vec::new(),
            token: Arc::new("test-token".into()),
            public_dir: Arc::new(String::new()),
            store: Arc::new(Mutex::new(Store::open_memory().unwrap())),
            proxy: Arc::new(Mutex::new(None)),
            installing: Arc::new(Mutex::new(HashSet::new())),
            commands: agker_agentd::commands::CommandManager::default(),
            turn_fixture: None,
        }
    }

    #[test]
    fn pending_intent_is_not_cancelled_before_start_until_committed() {
        let id = unique();
        assert!(register(&id, "cid", None, true));
        prepare_cancel(&id, "cid", None).unwrap();
        assert!(!cancel_committed(&id));
        assert!(matches!(commit_cancel(&id), CommitOutcome::AwaitingAttach));
        assert!(cancel_committed(&id));
        cleanup(&id);
    }

    #[test]
    fn stop_without_entry_returns_persisted_terminal_state_after_reap() {
        let app = test_app();
        let cid = app
            .store
            .lock()
            .unwrap()
            .create_conversation("race", None)
            .unwrap()
            .id;
        let claim = app
            .store
            .lock()
            .unwrap()
            .chat_begin(&cid, "prompt", None, "fp")
            .unwrap();
        app.store
            .lock()
            .unwrap()
            .chat_finish(&claim.run.id, "done", None, 0, 0)
            .unwrap();
        assert!(stop_without_entry(&app, &cid, &claim.run.id, None).is_ok());
        let result = stop_without_entry(&app, &cid, &claim.run.id, None).unwrap();
        assert_eq!(result["runStatus"], "completed");
        assert_eq!(result["signalDelivery"], "not-available");
    }

    #[test]
    fn stop_without_entry_refuses_running_run_without_cancelling_it() {
        let app = test_app();
        let cid = app
            .store
            .lock()
            .unwrap()
            .create_conversation("no entry", None)
            .unwrap()
            .id;
        let claim = app
            .store
            .lock()
            .unwrap()
            .chat_begin(&cid, "prompt", None, "fp")
            .unwrap();
        let error = stop_without_entry(&app, &cid, &claim.run.id, None).unwrap_err();
        assert_eq!(error.0, -32602);
        assert!(
            error
                .1
                .contains("run is running but has no cancellable registration in this gateway")
        );
        assert_eq!(
            app.store
                .lock()
                .unwrap()
                .chat_run(&claim.run.id)
                .unwrap()
                .unwrap()
                .status,
            "running"
        );
    }

    #[test]
    fn finalize_registration_conflict_marks_run_and_task_terminal() {
        let app = test_app();
        let (cid, claim, task_attempt) = {
            let store = app.store.lock().unwrap();
            let cid = store.create_conversation("conflict", None).unwrap().id;
            let claim = store.chat_begin(&cid, "prompt", None, "fp").unwrap();
            let task = store.create_task("conflicting task", None).unwrap();
            store.task_submit_plan(&task.id, "approved scope").unwrap();
            store.task_approve(&task.id, "test-user", None).unwrap();
            let attempt = store.task_start(&task.id).unwrap();
            (
                cid,
                claim,
                TaskAttempt {
                    id: task.id,
                    run_id: attempt.run_id,
                },
            )
        };
        let run_id = claim.run.id.clone();
        assert!(register(&run_id, &cid, None, true));
        finalize_registration_conflict(
            &app,
            &run_id,
            Some(&task_attempt),
            "run registration conflict",
        );
        let store = app.store.lock().unwrap();
        assert_ne!(store.chat_run(&run_id).unwrap().unwrap().status, "running");
        assert_ne!(
            store
                .task_details(&task_attempt.id)
                .unwrap()
                .unwrap()
                .task
                .status,
            "running"
        );
        drop(store);
        cleanup(&run_id);
    }

    #[test]
    fn repeated_register_does_not_replace_entry() {
        let id = unique();
        assert!(register(&id, "cid-a", Some("req-a".into()), true));
        assert!(!register(&id, "cid-b", Some("req-b".into()), false));
        assert_eq!(lookup(&id).unwrap().0, "cid-a");
        assert_eq!(lookup(&id).unwrap().1.as_deref(), Some("req-a"));
        cleanup(&id);
    }

    #[test]
    fn intent_before_attach_delivers_once() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", Some("req".into()), true));
        prepare_cancel(&id, "cid", Some("req")).unwrap();
        assert!(matches!(commit_cancel(&id), CommitOutcome::AwaitingAttach));
        let count = calls.clone();
        assert!(attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        cleanup(&id);
    }

    #[test]
    fn attach_before_intent_and_identity_rejections_are_safe() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", Some("req".into()), true));
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        assert!(prepare_cancel(&id, "wrong", Some("req")).is_err());
        assert!(prepare_cancel(&id, "cid", Some("wrong")).is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(prepare_cancel(&id, "cid", Some("req")).is_ok());
        let CommitOutcome::Deliver(signal_fn) = commit_cancel(&id) else {
            panic!("an attached commit must deliver");
        };
        assert!(signal_fn());
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        cleanup(&id);
    }

    #[test]
    fn plain_false_and_unknown_runs_never_get_cancel_intent() {
        let id = unique();
        assert_eq!(prepare_cancel("missing", "cid", None), Ok(false));
        assert!(register(&id, "cid", None, false));
        assert!(prepare_cancel(&id, "cid", None).is_err());
        assert!(!not_running_is_cancelled(&id, true));
        assert!(token_matches("secret", Some("secret")));
        assert!(!token_matches("secret", None));
        assert!(!token_matches("secret", Some("wrong")));
        cleanup(&id);
    }

    #[test]
    fn terminal_store_error_rolls_back_intent_without_signalling() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", None, true));
        prepare_cancel(&id, "cid", None).unwrap();
        rollback_cancel_intent(&id); // Store::chat_cancel returned an AlreadyTerminal/error.
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(!not_running_is_cancelled(&id, true));
        cleanup(&id);
    }

    #[test]
    fn store_failure_after_attach_does_not_signal() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", None, true));
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        prepare_cancel(&id, "cid", None).unwrap();
        rollback_cancel_intent(&id);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(!not_running_is_cancelled(&id, true));
        cleanup(&id);
    }

    #[test]
    fn not_running_needs_a_live_plain_cancel_and_never_swallows_task_or_squad() {
        let id = unique();
        assert!(register(&id, "cid", None, true));
        // Nothing cancelled this run: losing the Store race is a real failure.
        assert!(!not_running_is_cancelled(&id, true));
        // A reversible Store intent cannot excuse NotRunning before commit.
        prepare_cancel(&id, "cid", None).unwrap();
        assert!(!not_running_is_cancelled(&id, true));
        // A task/squad turn is never excused by a plain-chat cancellation...
        assert!(!not_running_is_cancelled(&id, false));
        // ...and an unknown run has no cancellation state to trust.
        assert!(!not_running_is_cancelled("missing-cancel-entry", true));
        rollback_cancel_intent(&id);
        assert!(!not_running_is_cancelled(&id, true));
        // A committed stop whose handle has not attached yet also qualifies.
        prepare_cancel(&id, "cid", None).unwrap();
        assert!(matches!(commit_cancel(&id), CommitOutcome::AwaitingAttach));
        assert!(not_running_is_cancelled(&id, true));
        cleanup(&id);
    }

    #[test]
    fn non_plain_registration_is_never_treated_as_plain_cancel() {
        let id = unique();
        assert!(register(&id, "cid", None, false));
        let error = prepare_cancel(&id, "cid", None).unwrap_err();
        assert_eq!(error.0, -32602);
        assert_eq!(
            error.1,
            "only plain chat runs can be stopped; task runs do not support in-flight cancellation and squad runs cancel between steps"
        );
        assert!(!not_running_is_cancelled(&id, true));
        assert!(!lookup(&id).unwrap().2);
        cleanup(&id);
    }

    #[test]
    fn unregister_during_store_request_reaps_without_future_attach() {
        let id = unique();
        assert!(register(&id, "cid", None, true));
        prepare_cancel(&id, "cid", None).unwrap();
        // Keep the registry entry only until the in-flight Store request settles.
        unregister(&id);
        assert!(lookup(&id).is_some());
        assert!(matches!(
            commit_cancel(&id),
            CommitOutcome::NoHandleTerminal
        ));
        assert!(lookup(&id).is_none());
    }

    #[test]
    fn attach_then_commit_then_unregister_also_reaps_the_entry() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", None, true));
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        prepare_cancel(&id, "cid", None).unwrap();
        unregister(&id);
        let CommitOutcome::Deliver(signal) = commit_cancel(&id) else {
            panic!("an attached commit must deliver");
        };
        assert!(signal());
        reap(&id);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(lookup(&id).is_none());
    }

    #[test]
    fn repeated_stop_reports_already_requested_instead_of_pending() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", None, true));
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        prepare_cancel(&id, "cid", None).unwrap();
        let CommitOutcome::Deliver(signal) = commit_cancel(&id) else {
            panic!("the first commit must deliver");
        };
        assert!(signal());
        // Store::chat_cancel is idempotent for a cancelled run; the gateway must
        // report that honestly instead of claiming another pending delivery.
        prepare_cancel(&id, "cid", None).unwrap();
        assert!(matches!(
            commit_cancel(&id),
            CommitOutcome::AlreadyRequested
        ));
        assert_eq!(calls.load(Ordering::SeqCst), 1, "signal fires exactly once");
        cleanup(&id);
    }

    #[test]
    fn committed_without_handle_unregister_converges_without_signalling() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", None, true));
        prepare_cancel(&id, "cid", None).unwrap();
        assert!(matches!(commit_cancel(&id), CommitOutcome::AwaitingAttach));
        unregister(&id);
        assert!(
            lookup(&id).is_none(),
            "terminal no-handle entry must be reaped"
        );
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn pending_store_request_delays_no_handle_reaping_until_commit() {
        let id = unique();
        assert!(register(&id, "cid", None, true));
        prepare_cancel(&id, "cid", None).unwrap();
        unregister(&id);
        assert!(lookup(&id).is_some(), "in-flight Store request keeps entry");
        assert!(matches!(
            commit_cancel(&id),
            CommitOutcome::NoHandleTerminal
        ));
        assert!(lookup(&id).is_none(), "settled no-handle request is reaped");
    }

    #[test]
    fn signalled_run_unregister_reaps_normally() {
        let id = unique();
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(register(&id, "cid", None, true));
        let count = calls.clone();
        assert!(!attach_signal(
            &id,
            Arc::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                true
            })
        ));
        prepare_cancel(&id, "cid", None).unwrap();
        let CommitOutcome::Deliver(signal) = commit_cancel(&id) else {
            panic!("attached handle must receive signal");
        };
        assert!(signal());
        unregister(&id);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(lookup(&id).is_none());
    }

    #[test]
    fn commit_without_an_entry_is_reported_as_unavailable() {
        let id = unique();
        assert!(matches!(commit_cancel(&id), CommitOutcome::Unavailable));
        assert!(register(&id, "cid", None, true));
        prepare_cancel(&id, "cid", None).unwrap();
        rollback_cancel_intent(&id);
        cleanup(&id);
        assert!(lookup(&id).is_none());
        // The registration ended before the Store call settled: the RPC must not
        // fabricate a success out of a vanished entry.
        assert!(matches!(commit_cancel(&id), CommitOutcome::Unavailable));
    }

    #[test]
    fn chat_stop_rpc_dispatch_checks_store_identity_terminal_state_and_scope() {
        use agker_store::Store;
        use std::collections::HashSet;
        fn app() -> super::super::App {
            super::super::App {
                port: 0,
                home: std::env::temp_dir(),
                workspace_roots: Vec::new(),
                token: Arc::new("rpc-token".into()),
                public_dir: Arc::new(String::new()),
                store: Arc::new(Mutex::new(Store::open_memory().unwrap())),
                proxy: Arc::new(Mutex::new(None)),
                installing: Arc::new(Mutex::new(HashSet::new())),
                commands: agker_agentd::commands::CommandManager::default(),
                turn_fixture: None,
            }
        }
        let app = app();
        let watches = Arc::new(Mutex::new(HashMap::new()));
        let cid = app
            .store
            .lock()
            .unwrap()
            .create_conversation("rpc", None)
            .unwrap()
            .id;
        let req = uuid::Uuid::new_v4().to_string();
        let run = app
            .store
            .lock()
            .unwrap()
            .chat_begin(&cid, "prompt", Some(&req), "fp")
            .unwrap()
            .run
            .id;
        let params = |token: &str, cid: &str, run: &str, req: &str| json!({"token":token,"conversationId":cid,"runId":run,"requestId":req});
        assert!(
            dispatch(
                &app,
                "chat.stop",
                &params("wrong", &cid, &run, &req),
                &watches
            )
            .is_err()
        );
        assert!(
            dispatch(
                &app,
                "chat.stop",
                &params("rpc-token", &cid, &uuid::Uuid::new_v4().to_string(), &req),
                &watches
            )
            .is_err()
        );
        assert!(
            dispatch(
                &app,
                "chat.stop",
                &params("rpc-token", "wrong-cid", &run, &req),
                &watches
            )
            .is_err()
        );
        assert!(
            dispatch(
                &app,
                "chat.stop",
                &params("rpc-token", &cid, &run, "wrong-req"),
                &watches
            )
            .is_err()
        );
        assert!(register(&run, &cid, Some(req.clone()), true));
        let first = dispatch(
            &app,
            "chat.stop",
            &params("rpc-token", &cid, &run, &req),
            &watches,
        )
        .unwrap();
        assert_eq!(first["cancelRecorded"], true);
        assert_eq!(first["runStatus"], "cancelled");
        assert_eq!(first["signalDelivery"], "pending-attach");
        assert_eq!(first["signalRequested"], true);
        unregister(&run);
        let retry = dispatch(
            &app,
            "chat.stop",
            &params("rpc-token", &cid, &run, &req),
            &watches,
        )
        .unwrap();
        assert_eq!(retry["cancelRecorded"], false);
        assert_eq!(retry["runStatus"], "cancelled");
        assert_eq!(retry["signalDelivery"], "not-available");
        assert_eq!(retry["signalRequested"], false);
        for (status, error, code) in [("completed", None, 0), ("failed", Some("fail"), -1)] {
            let c = app
                .store
                .lock()
                .unwrap()
                .create_conversation("terminal", None)
                .unwrap()
                .id;
            let r = uuid::Uuid::new_v4().to_string();
            let claim = app
                .store
                .lock()
                .unwrap()
                .chat_begin(&c, "prompt", Some(&r), "fp")
                .unwrap();
            app.store
                .lock()
                .unwrap()
                .chat_finish(&claim.run.id, "done", error, code, 0)
                .unwrap();
            let before = app
                .store
                .lock()
                .unwrap()
                .chat_history(&c, 0, 100)
                .unwrap()
                .events
                .len();
            let response = dispatch(
                &app,
                "chat.stop",
                &params("rpc-token", &c, &claim.run.id, &r),
                &watches,
            )
            .unwrap();
            assert_eq!(response["cancelRecorded"], false);
            assert_eq!(response["runStatus"], status);
            assert_eq!(response["signalRequested"], false);
            assert_eq!(
                app.store
                    .lock()
                    .unwrap()
                    .chat_history(&c, 0, 100)
                    .unwrap()
                    .events
                    .len(),
                before
            );
        }
        let c = app
            .store
            .lock()
            .unwrap()
            .create_conversation("nonplain", None)
            .unwrap()
            .id;
        let r = uuid::Uuid::new_v4().to_string();
        let claim = app
            .store
            .lock()
            .unwrap()
            .chat_begin(&c, "prompt", Some(&r), "fp")
            .unwrap();
        assert!(register(&claim.run.id, &c, Some(r.clone()), false));
        assert!(
            dispatch(
                &app,
                "chat.stop",
                &params("rpc-token", &c, &claim.run.id, &r),
                &watches
            )
            .is_err(),
            "task/squad scope rejected"
        );
        unregister(&claim.run.id);
    }
}
