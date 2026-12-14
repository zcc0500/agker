//! Gateway-owned turns. Persistence is the replay queue; sockets hold only cursors.
use super::{App, data_home, node_env, private_bin, resolve_route, workspace};
use agker_agents::{Provider, TurnEvent, TurnSpec, locate, run_claude_turn};
use agker_protocol::methods;
use agker_store::{
    conversation::{ChatClaim, ChatError},
    task_workflow::{TaskEdit, TaskWorkflowError},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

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
fn require_token(app: &App, p: &Value) -> Result<(), (i32, String)> {
    if p.get("token").and_then(Value::as_str) != Some(app.token.as_str()) {
        Err((-32010, "session token required".into()))
    } else {
        Ok(())
    }
}

pub fn handles(method: &str) -> bool {
    matches!(
        method,
        "chat.send"
            | "conversations.watch"
            | "conversations.history"
            | "conversations.unwatch"
            | "conversations.run"
            | "tasks.create"
            | "tasks.get"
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
            | methods::TASKS_EXPLAIN
    )
}

pub fn dispatch(app: &App, method: &str, p: &Value, watches: &Watches) -> RpcResult {
    require_token(app, p)?;
    if method == "chat.send" {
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
    if method == "tasks.run" {
        return task_run(app, p, watches);
    }
    if method == "tasks.delegate" {
        return task_delegate(app, p);
    }
    let store = app.store.lock().map_err(|_| internal("store poisoned"))?;
    if method == "tasks.create" {
        let edit = TaskEdit {
            title: field(p, "title")?.into(),
            description: optional(p, "description")?.unwrap_or("").into(),
            agent: optional(p, "agent")?.map(str::to_string),
            project_id: optional(p, "projectId")?.map(str::to_string),
        };
        let deps = dependencies(p)?.unwrap_or_default();
        let details = store
            .create_task_detailed(&edit, optional(p, "parentId")?, &deps)
            .map_err(task_error)?;
        return Ok(json!(details));
    }
    if method == methods::TASKS_EXPLAIN {
        // Read-only preview: no run, no event, no task update and no CLI launch.
        // The real claim (tasks.run) re-decides inside its own immediate transaction.
        let id = field(p, "id")?;
        let explanation = store.task_explain(id).map_err(task_error)?;
        return Ok(json!(explanation));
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
}

pub(super) async fn run_collaboration_step(
    app: App,
    claim: ChatClaim,
    prompt: String,
    squad_id: String,
) -> Result<(String, bool), (i32, String)> {
    let outcome = run_claim(
        app,
        claim,
        prompt,
        None,
        None,
        None,
        Some(SquadTurn::Collaboration(squad_id)),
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
    let agent = claim.run.agent.clone();
    let worker_app = app.clone();
    let worker_run = run_id.clone();
    let worker_cid = cid.clone();
    let task_id = task.as_ref().map(|t| t.id.clone());
    let collaboration = matches!(squad, Some(SquadTurn::Collaboration(_)));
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
    store
        .chat_finish(
            &run_id,
            &outcome.text,
            outcome.error.as_deref(),
            outcome.code,
            outcome.parse_errors,
        )
        .map_err(chat_error)?;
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
    let collaboration = matches!(squad, Some(SquadTurn::Collaboration(_)));
    let project_id = if collaboration {
        // Collaboration runs intentionally have no project/workspace binding.
        None
    } else {
        app.store
            .lock()
            .map_err(|_| internal("store poisoned"))?
            .get_conversation_configuration(cid)
            .map_err(internal)?
            .and_then(|c| c.project_id)
    };
    let cwd = match project_id {
        Some(id) => Some(workspace::project_path(app, &id).map_err(|e| (-32007, e))?),
        None => None,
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
    });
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
            eprintln!("[agker-chat] event persistence failed: {error}");
            out.error = Some(error);
        }
    })
    .map_err(internal)?;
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

/// Cross-platform gateway tests for the read-only `tasks.explain` preview.
/// They need no fake CLI: a preview must never launch one, and every refusal
/// below is decided by the store before any execution could start.
#[cfg(test)]
mod explain_tests {
    use super::*;
    use agker_store::Store;

    const TOKEN: &str = "explain-fixture-token";

    fn app() -> App {
        App {
            port: 0,
            token: Arc::new(TOKEN.into()),
            public_dir: Arc::new(String::new()),
            store: Arc::new(Mutex::new(Store::open_memory().unwrap())),
            proxy: Arc::new(Mutex::new(None)),
            installing: Arc::new(Mutex::new(Default::default())),
            commands: agker_agentd::commands::CommandManager::default(),
            turn_fixture: None,
        }
    }

    fn raw(app: &App, method: &str, p: Value) -> RpcResult {
        dispatch(app, method, &p, &Arc::new(Mutex::new(HashMap::new())))
    }

    fn call(app: &App, method: &str, mut p: Value) -> RpcResult {
        p["token"] = json!(TOKEN);
        raw(app, method, p)
    }

    fn snapshot(app: &App, id: &str) -> String {
        let store = app.store.lock().unwrap();
        format!("{:?}", store.task_details(id).unwrap())
    }

    fn conversations(app: &App) -> usize {
        app.store
            .lock()
            .unwrap()
            .list_conversations()
            .unwrap()
            .len()
    }

    #[test]
    fn explain_is_routed_and_requires_the_session_token() {
        assert!(handles(methods::TASKS_EXPLAIN));
        let app = app();
        for params in [
            json!({}),
            json!({"token": "wrong"}),
            json!({"token": "wrong", "id": "missing"}),
        ] {
            let error = raw(&app, methods::TASKS_EXPLAIN, params).unwrap_err();
            assert_eq!(error.0, -32010);
            assert_eq!(error.1, "session token required");
        }
        assert_eq!(
            call(&app, methods::TASKS_EXPLAIN, json!({})).unwrap_err().0,
            -32602,
            "id is required"
        );
        let error = call(&app, methods::TASKS_EXPLAIN, json!({"id": "missing"})).unwrap_err();
        assert_eq!(error.0, -32001);
        // A refused preview created nothing.
        assert!(app.store.lock().unwrap().list_tasks().unwrap().is_empty());
        assert_eq!(conversations(&app), 0);
    }

    #[test]
    fn explain_previews_blocked_and_released_tasks_without_launching_anything() {
        let app = app();
        let dependency = call(
            &app,
            "tasks.create",
            json!({"title": "first", "agent": "claude"}),
        )
        .unwrap();
        let dependency_id = dependency["id"].as_str().unwrap().to_string();
        let task = call(
            &app,
            "tasks.create",
            json!({"title": "second", "agent": "claude", "dependencies": [dependency_id.clone()]}),
        )
        .unwrap();
        let id = task["id"].as_str().unwrap().to_string();
        call(
            &app,
            "tasks.submitPlan",
            json!({"id": id, "plan": "approved scope"}),
        )
        .unwrap();
        call(&app, "tasks.approve", json!({"id": id})).unwrap();

        let before = snapshot(&app, &id);
        let blocked = call(&app, methods::TASKS_EXPLAIN, json!({"id": id})).unwrap();
        assert_eq!(blocked["taskId"], json!(id));
        assert_eq!(blocked["status"], json!("ready"));
        assert_eq!(blocked["storeStartable"], json!(false));
        assert_eq!(blocked["reason"], json!("dependencies_not_done"));
        assert_eq!(blocked["blockedDependencies"], json!([dependency_id]));
        assert_eq!(blocked["missingProjectId"], json!(null));
        // No run, no event, no task update, no conversation and no CLI launch.
        assert_eq!(snapshot(&app, &id), before);
        assert_eq!(conversations(&app), 0);

        // The preview and the real start refuse for the same reason.
        let error = call(&app, "tasks.run", json!({"id": id})).unwrap_err();
        assert_eq!(error.0, -32602);
        assert!(error.1.contains("dependencies are not done"), "{error:?}");
        assert_eq!(conversations(&app), 0);

        // Finish the dependency through the store, then preview again.
        {
            let store = app.store.lock().unwrap();
            store
                .task_submit_plan(&dependency_id, "approved scope")
                .unwrap();
            store
                .task_approve(&dependency_id, "test-user", None)
                .unwrap();
            let run = store.task_start(&dependency_id).unwrap();
            store
                .task_submit_review(&dependency_id, &run.run_id, "evidence")
                .unwrap();
            store
                .task_accept(&dependency_id, "test-user", None)
                .unwrap();
        }
        let released = call(&app, methods::TASKS_EXPLAIN, json!({"id": id})).unwrap();
        assert_eq!(released["storeStartable"], json!(true));
        assert_eq!(released["reason"], json!(null));
        assert!(
            released["blockedDependencies"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        // storeStartable is a store fact only; the preview still claimed nothing.
        let details = app
            .store
            .lock()
            .unwrap()
            .task_details(&id)
            .unwrap()
            .unwrap();
        assert_eq!(details.status, "ready");
        assert!(details.current_run_id.is_none());
        assert_eq!(conversations(&app), 0);
    }

    #[test]
    fn a_startable_preview_does_not_authorize_a_later_start() {
        let app = app();
        let task = call(
            &app,
            "tasks.create",
            json!({"title": "race", "agent": "claude"}),
        )
        .unwrap();
        let id = task["id"].as_str().unwrap().to_string();
        call(
            &app,
            "tasks.submitPlan",
            json!({"id": id, "plan": "approved scope"}),
        )
        .unwrap();
        call(&app, "tasks.approve", json!({"id": id})).unwrap();
        assert_eq!(
            call(&app, methods::TASKS_EXPLAIN, json!({"id": id})).unwrap()["storeStartable"],
            json!(true)
        );

        // The state changes after the preview; the real start re-decides for itself.
        call(
            &app,
            "tasks.cancel",
            json!({"id": id, "reason": "changed my mind"}),
        )
        .unwrap();
        let error = call(&app, "tasks.run", json!({"id": id})).unwrap_err();
        assert_eq!(error.0, -32602);
        assert!(
            error.1.contains("cannot start task in state cancelled"),
            "{error:?}"
        );
        let after = call(&app, methods::TASKS_EXPLAIN, json!({"id": id})).unwrap();
        assert_eq!(after["storeStartable"], json!(false));
        assert_eq!(after["reason"], json!("status_not_ready"));
        assert_eq!(conversations(&app), 0);

        // A human rejection is never weakened by a preview.
        let rejected = call(
            &app,
            "tasks.create",
            json!({"title": "rejected", "agent": "claude"}),
        )
        .unwrap();
        let rejected_id = rejected["id"].as_str().unwrap().to_string();
        call(
            &app,
            "tasks.submitPlan",
            json!({"id": rejected_id, "plan": "scope"}),
        )
        .unwrap();
        call(
            &app,
            "tasks.reject",
            json!({"id": rejected_id, "reason": "wrong scope"}),
        )
        .unwrap();
        let explained = call(&app, methods::TASKS_EXPLAIN, json!({"id": rejected_id})).unwrap();
        assert_eq!(explained["status"], json!("rejected"));
        assert_eq!(explained["storeStartable"], json!(false));
        assert_eq!(explained["reason"], json!("status_not_ready"));
        assert!(call(&app, "tasks.run", json!({"id": rejected_id})).is_err());
        assert!(call(&app, "tasks.approve", json!({"id": rejected_id})).is_err());
        assert_eq!(conversations(&app), 0);
    }
}
