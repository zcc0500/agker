//! Persistent task planning, human decisions and attempt-scoped execution.
//!
//! Workflow approval is consent to a task plan, NOT approval of any CLI tool call.
//! Callers must authenticate human actions and separately enforce CLI permissions.
//! All writes acquire an SQLite immediate transaction, including across connections.

use std::{collections::HashSet, fmt, ops::Deref};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;

use crate::{Store, Task, now};

/// Full editable snapshot. `None` explicitly clears agent/project, it is not a patch.
#[derive(Debug, Clone)]
pub struct TaskEdit {
    pub title: String,
    pub description: String,
    pub agent: Option<String>,
    pub project_id: Option<String>,
}

/// Audited task action, ordered by its database sequence (not wall-clock time).
#[derive(Debug, Clone, Serialize)]
pub struct TaskEvent {
    pub id: i64,
    pub kind: String,
    pub from_status: Option<String>,
    pub to_status: String,
    pub actor: String,
    pub note: Option<String>,
    pub run_id: Option<String>,
    pub conversation_id: Option<String>,
    pub created_at: i64,
}

/// Task snapshot with planning, references and immutable decision/run history.
#[derive(Debug, Clone, Serialize)]
pub struct TaskDetails {
    #[serde(flatten)]
    pub task: Task,
    pub description: String,
    pub project_id: Option<String>,
    pub plan: Option<String>,
    pub dependencies: Vec<String>,
    pub events: Vec<TaskEvent>,
    pub current_run_id: Option<String>,
    /// Last execution conversation, retained across rework and replaced on the next bind.
    pub conversation_id: Option<String>,
}
impl Deref for TaskDetails {
    type Target = Task;
    fn deref(&self) -> &Task {
        &self.task
    }
}

/// A single claimed attempt. Use this snapshot to launch; do not accept run-time overrides.
#[derive(Debug, Clone, Serialize)]
pub struct TaskRun {
    pub task: TaskDetails,
    pub run_id: String,
}

/// Stable reason codes for a refused run claim. Clients may switch on these; the
/// human-readable text stays in [`TaskWorkflowError`].
pub const REASON_STATUS_NOT_READY: &str = "status_not_ready";
pub const REASON_NO_APPROVED_PLAN: &str = "no_approved_plan";
pub const REASON_PROJECT_REFERENCE_MISSING: &str = "project_reference_missing";
pub const REASON_DEPENDENCIES_NOT_DONE: &str = "dependencies_not_done";

/// Read-only verdict on whether the store would claim a run for this task now.
/// `store_startable` is a store fact only: it says nothing about agent
/// installation, authentication, model routing or any other runtime readiness.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TaskStartCheck {
    pub store_startable: bool,
    pub reason: Option<&'static str>,
    pub blocked_dependencies: Vec<String>,
    pub missing_project_id: Option<String>,
}

impl TaskStartCheck {
    /// The refusal `task_start` raises for this verdict, so a preview and the
    /// real claim can never disagree about what blocks a run.
    fn refusal(&self, status: &str) -> Option<TaskWorkflowError> {
        match self.reason? {
            REASON_STATUS_NOT_READY => Some(TaskWorkflowError::InvalidTransition {
                status: status.into(),
                action: "start",
            }),
            REASON_NO_APPROVED_PLAN => Some(TaskWorkflowError::InvalidInput(
                "task has no approved plan".into(),
            )),
            REASON_PROJECT_REFERENCE_MISSING => Some(TaskWorkflowError::MissingReference {
                kind: "project",
                id: self.missing_project_id.clone().unwrap_or_default(),
            }),
            REASON_DEPENDENCIES_NOT_DONE => Some(TaskWorkflowError::DependenciesNotDone(
                self.blocked_dependencies.clone(),
            )),
            _ => None,
        }
    }
}

/// `tasks.explain` payload: what the store would answer right now, decided from
/// reads alone. Serialized in camelCase for the RPC surface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStartExplanation {
    pub task_id: String,
    pub status: String,
    pub store_startable: bool,
    pub reason: Option<&'static str>,
    pub blocked_dependencies: Vec<String>,
    pub missing_project_id: Option<String>,
}

/// Domain failures are distinct from SQLite failures for accurate RPC error mapping.
#[derive(Debug)]
pub enum TaskWorkflowError {
    Database(rusqlite::Error),
    NotFound(String),
    InvalidInput(String),
    InvalidTransition {
        status: String,
        action: &'static str,
    },
    MissingReference {
        kind: &'static str,
        id: String,
    },
    DependencyCycle,
    DependenciesNotDone(Vec<String>),
    StaleRun,
}
impl fmt::Display for TaskWorkflowError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(e) => write!(f, "task database error: {e}"),
            Self::NotFound(id) => write!(f, "task not found: {id}"),
            Self::InvalidInput(s) => f.write_str(s),
            Self::InvalidTransition { status, action } => {
                write!(f, "cannot {action} task in state {status}")
            }
            Self::MissingReference { kind, id } => write!(f, "{kind} not found: {id}"),
            Self::DependencyCycle => f.write_str("task dependency cycle is not allowed"),
            Self::DependenciesNotDone(ids) => {
                write!(f, "dependencies are not done: {}", ids.join(", "))
            }
            Self::StaleRun => f.write_str("task attempt is stale or not running"),
        }
    }
}
impl std::error::Error for TaskWorkflowError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Database(e) => Some(e),
            _ => None,
        }
    }
}
impl From<rusqlite::Error> for TaskWorkflowError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Database(e)
    }
}
type Result<T> = std::result::Result<T, TaskWorkflowError>;

pub(crate) fn legacy_error(error: TaskWorkflowError) -> rusqlite::Error {
    match error {
        TaskWorkflowError::Database(e) => e,
        e => rusqlite::Error::ToSqlConversionFailure(Box::new(e)),
    }
}

pub(crate) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(r#"
        CREATE TABLE IF NOT EXISTS task_details (
            task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
            description TEXT NOT NULL DEFAULT '',
            project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
            plan TEXT,
            approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0,1)),
            current_run_id TEXT,
            conversation_id TEXT REFERENCES conversations(id) ON DELETE RESTRICT
        );
        CREATE TABLE IF NOT EXISTS task_dependencies (
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            dependency_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
            PRIMARY KEY(task_id, dependency_id),
            CHECK(task_id <> dependency_id)
        );
        CREATE INDEX IF NOT EXISTS task_dependencies_reverse ON task_dependencies(dependency_id);
        CREATE TABLE IF NOT EXISTS task_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            from_status TEXT,
            to_status TEXT NOT NULL,
            actor TEXT NOT NULL,
            note TEXT,
            run_id TEXT,
            conversation_id TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS task_events_by_task ON task_events(task_id,id);
        INSERT INTO task_details(task_id) SELECT id FROM tasks WHERE id NOT IN (SELECT task_id FROM task_details);
        INSERT INTO task_events(task_id,kind,to_status,actor,note,created_at)
            SELECT id,'legacy_import',status,'migration','Legacy state preserved; no approval inferred',updated_at
            FROM tasks WHERE NOT EXISTS (SELECT 1 FROM task_events WHERE task_id=tasks.id);
    "#)?;
    tx.commit()
}

fn text(value: &str, name: &str, max: usize) -> Result<()> {
    if value.trim().is_empty() || value.len() > max || value.contains('\0') {
        return Err(TaskWorkflowError::InvalidInput(format!(
            "{name} must be nonempty and at most {max} bytes"
        )));
    }
    Ok(())
}
fn validate_edit(conn: &Connection, edit: &TaskEdit) -> Result<()> {
    text(&edit.title, "title", 4096)?;
    if edit.description.len() > 1_048_576 || edit.description.contains('\0') {
        return Err(TaskWorkflowError::InvalidInput(
            "description exceeds 1 MiB or contains NUL".into(),
        ));
    }
    if let Some(agent) = &edit.agent {
        text(agent, "agent", 256)?;
    }
    if let Some(project) = &edit.project_id {
        reference(conn, "projects", "project", project)?;
    }
    Ok(())
}
fn exists(conn: &Connection, table: &str, id: &str) -> Result<bool> {
    Ok(conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1)"),
        [id],
        |r| r.get(0),
    )?)
}
fn reference(conn: &Connection, table: &str, kind: &'static str, id: &str) -> Result<()> {
    if !exists(conn, table, id)? {
        return Err(TaskWorkflowError::MissingReference {
            kind,
            id: id.into(),
        });
    }
    Ok(())
}

/// The single read-only judgement behind both `task_explain` and `task_start`.
/// It runs inside the caller's transaction and writes nothing.
fn start_check(conn: &Connection, task: &TaskDetails) -> Result<TaskStartCheck> {
    let blocked = |reason| TaskStartCheck {
        store_startable: false,
        reason: Some(reason),
        blocked_dependencies: Vec::new(),
        missing_project_id: None,
    };
    if task.status != "ready" {
        return Ok(blocked(REASON_STATUS_NOT_READY));
    }
    let approved: bool = conn.query_row(
        "SELECT approved FROM task_details WHERE task_id=?1",
        [&task.id],
        |r| r.get(0),
    )?;
    if !approved || task.plan.as_deref().is_none_or(|p| p.trim().is_empty()) {
        return Ok(blocked(REASON_NO_APPROVED_PLAN));
    }
    if let Some(project) = &task.project_id
        && !exists(conn, "projects", project)?
    {
        return Ok(TaskStartCheck {
            store_startable: false,
            reason: Some(REASON_PROJECT_REFERENCE_MISSING),
            blocked_dependencies: Vec::new(),
            missing_project_id: Some(project.clone()),
        });
    }
    let blocked_dependencies = conn
        .prepare("SELECT d.dependency_id FROM task_dependencies d LEFT JOIN tasks t ON t.id=d.dependency_id WHERE d.task_id=?1 AND (t.id IS NULL OR t.status<>'done') ORDER BY d.dependency_id")?
        .query_map([&task.id], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    if !blocked_dependencies.is_empty() {
        return Ok(TaskStartCheck {
            store_startable: false,
            reason: Some(REASON_DEPENDENCIES_NOT_DONE),
            blocked_dependencies,
            missing_project_id: None,
        });
    }
    Ok(TaskStartCheck {
        store_startable: true,
        reason: None,
        blocked_dependencies: Vec::new(),
        missing_project_id: None,
    })
}
fn read_details(conn: &Connection, id: &str) -> Result<Option<TaskDetails>> {
    let found = conn.query_row(
        "SELECT t.id,t.title,t.status,t.agent,t.parent_id,t.created_at,t.updated_at,d.description,d.project_id,d.plan,d.current_run_id,d.conversation_id FROM tasks t JOIN task_details d ON d.task_id=t.id WHERE t.id=?1",
        [id], |r| Ok(TaskDetails {
            task: Task { id:r.get(0)?, title:r.get(1)?, status:r.get(2)?, agent:r.get(3)?, parent_id:r.get(4)?, created_at:r.get(5)?, updated_at:r.get(6)? },
            description:r.get(7)?, project_id:r.get(8)?, plan:r.get(9)?, current_run_id:r.get(10)?, conversation_id:r.get(11)?, dependencies:Vec::new(), events:Vec::new(),
        }),
    ).optional()?;
    let Some(mut details) = found else {
        return Ok(None);
    };
    details.dependencies = conn
        .prepare(
            "SELECT dependency_id FROM task_dependencies WHERE task_id=?1 ORDER BY dependency_id",
        )?
        .query_map([id], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    details.events = conn.prepare("SELECT id,kind,from_status,to_status,actor,note,run_id,conversation_id,created_at FROM task_events WHERE task_id=?1 ORDER BY id")?
        .query_map([id], |r| Ok(TaskEvent { id:r.get(0)?, kind:r.get(1)?, from_status:r.get(2)?, to_status:r.get(3)?, actor:r.get(4)?, note:r.get(5)?, run_id:r.get(6)?, conversation_id:r.get(7)?, created_at:r.get(8)? }))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Some(details))
}
fn required(conn: &Connection, id: &str) -> Result<TaskDetails> {
    read_details(conn, id)?.ok_or_else(|| TaskWorkflowError::NotFound(id.into()))
}
fn state(task: &TaskDetails, allowed: &[&str], action: &'static str) -> Result<()> {
    if !allowed.contains(&task.status.as_str()) {
        return Err(TaskWorkflowError::InvalidTransition {
            status: task.status.clone(),
            action,
        });
    }
    Ok(())
}
#[expect(
    clippy::too_many_arguments,
    reason = "internal event writer mirrors the fixed audit columns"
)]
fn record(
    conn: &Connection,
    task: &TaskDetails,
    kind: &str,
    target: &str,
    actor: &str,
    note: Option<&str>,
    run_id: Option<&str>,
    conversation_id: Option<&str>,
) -> Result<()> {
    text(actor, "actor", 256)?;
    if note.is_some_and(|note| note.len() > 1_048_576) {
        return Err(TaskWorkflowError::InvalidInput("note exceeds 1 MiB".into()));
    }
    let time = now();
    conn.execute(
        "UPDATE tasks SET status=?1,updated_at=?2 WHERE id=?3",
        params![target, time, task.id],
    )?;
    conn.execute("INSERT INTO task_events(task_id,kind,from_status,to_status,actor,note,run_id,conversation_id,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![task.id,kind,task.status,target,actor,note,run_id,conversation_id,time])?;
    Ok(())
}
fn replace_dependencies(conn: &Connection, id: &str, deps: &[String]) -> Result<()> {
    if deps.len() > 1024 {
        return Err(TaskWorkflowError::InvalidInput(
            "at most 1024 dependencies allowed".into(),
        ));
    }
    let mut seen = HashSet::new();
    for dep in deps {
        reference(conn, "tasks", "dependency", dep)?;
        if dep == id {
            return Err(TaskWorkflowError::DependencyCycle);
        }
        if !seen.insert(dep) {
            return Err(TaskWorkflowError::InvalidInput(
                "duplicate dependency".into(),
            ));
        }
        let cycle: bool = conn.query_row(
            "WITH RECURSIVE reachable(id) AS (SELECT ?1 UNION SELECT dependency_id FROM task_dependencies JOIN reachable ON task_id=reachable.id) SELECT EXISTS(SELECT 1 FROM reachable WHERE id=?2)",
            params![dep,id], |r| r.get(0),
        )?;
        if cycle {
            return Err(TaskWorkflowError::DependencyCycle);
        }
    }
    conn.execute("DELETE FROM task_dependencies WHERE task_id=?1", [id])?;
    for dep in deps {
        conn.execute(
            "INSERT INTO task_dependencies(task_id,dependency_id) VALUES(?1,?2)",
            params![id, dep],
        )?;
    }
    Ok(())
}
fn check_run(task: &TaskDetails, run_id: &str) -> Result<()> {
    if task.status != "running" || task.current_run_id.as_deref() != Some(run_id) {
        return Err(TaskWorkflowError::StaleRun);
    }
    Ok(())
}

impl Store {
    fn task_write<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    /// Read a consistent details/dependency/history snapshot without mutating the task.
    pub fn task_details(&self, id: &str) -> Result<Option<TaskDetails>> {
        let tx = self.conn.unchecked_transaction()?;
        let result = read_details(&tx, id)?;
        tx.commit()?;
        Ok(result)
    }

    /// Create a draft and all its references atomically. Parent/project/dependencies must exist.
    pub fn create_task_detailed(
        &self,
        edit: &TaskEdit,
        parent_id: Option<&str>,
        dependencies: &[String],
    ) -> Result<TaskDetails> {
        self.task_write(|conn| {
            validate_edit(conn, edit)?;
            if let Some(parent) = parent_id { reference(conn, "tasks", "parent task", parent)?; }
            let id = uuid::Uuid::new_v4().to_string();
            let time = now();
            conn.execute("INSERT INTO tasks(id,title,status,agent,parent_id,created_at,updated_at) VALUES(?1,?2,'pending',?3,?4,?5,?5)", params![id,edit.title,edit.agent,parent_id,time])?;
            conn.execute("INSERT INTO task_details(task_id,description,project_id) VALUES(?1,?2,?3)", params![id,edit.description,edit.project_id])?;
            replace_dependencies(conn, &id, dependencies)?;
            conn.execute("INSERT INTO task_events(task_id,kind,to_status,actor,created_at) VALUES(?1,'created','pending','system',?2)", params![id,time])?;
            required(conn, &id)
        })
    }

    /// Replace draft details only. Approved/active plans cannot be changed under execution.
    pub fn update_task(&self, id: &str, edit: &TaskEdit) -> Result<TaskDetails> {
        self.update_task_with_dependencies(id, edit, None)
    }

    /// Atomic full details/dependency save. `None` preserves edges; `Some(&[])` clears edges.
    pub fn update_task_with_dependencies(
        &self,
        id: &str,
        edit: &TaskEdit,
        dependencies: Option<&[String]>,
    ) -> Result<TaskDetails> {
        self.task_write(|conn| {
            let task = required(conn,id)?;
            state(&task, &["pending"], "edit")?;
            validate_edit(conn,edit)?;
            if let Some(deps) = dependencies { replace_dependencies(conn,id,deps)?; }
            conn.execute("UPDATE tasks SET title=?1,agent=?2 WHERE id=?3", params![edit.title,edit.agent,id])?;
            conn.execute("UPDATE task_details SET description=?1,project_id=?2,plan=NULL,approved=0 WHERE task_id=?3", params![edit.description,edit.project_id,id])?;
            record(conn,&task,"updated","pending","system",None,None,None)?;
            required(conn,id)
        })
    }

    /// Replace draft dependency edges, rejecting missing IDs, duplicates and transitive cycles.
    pub fn set_task_dependencies(&self, id: &str, dependencies: &[String]) -> Result<TaskDetails> {
        self.task_write(|conn| {
            let task = required(conn, id)?;
            state(&task, &["pending"], "change dependencies")?;
            replace_dependencies(conn, id, dependencies)?;
            conn.execute(
                "UPDATE task_details SET plan=NULL,approved=0 WHERE task_id=?1",
                [id],
            )?;
            record(
                conn,
                &task,
                "dependencies_updated",
                "pending",
                "system",
                Some(&dependencies.join(",")),
                None,
                None,
            )?;
            required(conn, id)
        })
    }

    /// Freeze a proposed plan for human review. This does not permit execution.
    pub fn task_submit_plan(&self, id: &str, plan: &str) -> Result<TaskDetails> {
        text(plan, "plan", 1_048_576)?;
        self.task_write(|conn| {
            let task = required(conn, id)?;
            state(&task, &["pending"], "submit plan")?;
            conn.execute(
                "UPDATE task_details SET plan=?1,approved=0 WHERE task_id=?2",
                params![plan, id],
            )?;
            record(
                conn,
                &task,
                "plan_submitted",
                "awaiting_approval",
                "system",
                Some(plan),
                None,
                None,
            )?;
            required(conn, id)
        })
    }

    /// Human approval of the frozen task plan only. Actor must be set by authenticated runtime.
    pub fn task_approve(&self, id: &str, actor: &str, note: Option<&str>) -> Result<TaskDetails> {
        self.task_write(|conn| {
            let task = required(conn, id)?;
            state(&task, &["awaiting_approval"], "approve")?;
            text(task.plan.as_deref().unwrap_or(""), "plan", 1_048_576)?;
            conn.execute("UPDATE task_details SET approved=1 WHERE task_id=?1", [id])?;
            record(conn, &task, "approved", "ready", actor, note, None, None)?;
            required(conn, id)
        })
    }

    /// Human rejection is durable and cannot be bypassed by calling start again.
    pub fn task_reject(&self, id: &str, actor: &str, reason: &str) -> Result<TaskDetails> {
        text(reason, "reason", 1_048_576)?;
        self.task_decision(
            id,
            &["awaiting_approval"],
            "rejected",
            "rejected",
            actor,
            Some(reason),
        )
    }

    fn task_decision(
        &self,
        id: &str,
        allowed: &[&str],
        action: &'static str,
        target: &str,
        actor: &str,
        note: Option<&str>,
    ) -> Result<TaskDetails> {
        self.task_write(|conn| {
            let task = required(conn, id)?;
            state(&task, allowed, action)?;
            conn.execute(
                "UPDATE task_details SET approved=0,current_run_id=NULL WHERE task_id=?1",
                [id],
            )?;
            record(
                conn,
                &task,
                action,
                target,
                actor,
                note,
                task.current_run_id.as_deref(),
                task.conversation_id.as_deref(),
            )?;
            required(conn, id)
        })
    }

    /// Read-only preview of the judgement `task_start` applies. It creates no
    /// run, no event and no write of any kind; the claim re-decides inside its
    /// own immediate transaction, so a preview can never authorize a start.
    pub fn task_explain(&self, id: &str) -> Result<TaskStartExplanation> {
        let tx = self.conn.unchecked_transaction()?;
        let task = required(&tx, id)?;
        let check = start_check(&tx, &task)?;
        tx.commit()?;
        Ok(TaskStartExplanation {
            task_id: task.task.id.clone(),
            status: task.task.status.clone(),
            store_startable: check.store_startable,
            reason: check.reason,
            blocked_dependencies: check.blocked_dependencies,
            missing_project_id: check.missing_project_id,
        })
    }

    /// Atomically claim exactly one run after approval and after every dependency is accepted.
    pub fn task_start(&self, id: &str) -> Result<TaskRun> {
        self.task_write(|conn| {
            let task = required(conn, id)?;
            // A preview may be stale by now: this immediate transaction re-decides everything.
            let check = start_check(conn, &task)?;
            if let Some(refusal) = check.refusal(&task.status) {
                return Err(refusal);
            }
            let run_id = uuid::Uuid::new_v4().to_string();
            conn.execute(
                "UPDATE task_details SET current_run_id=?1 WHERE task_id=?2",
                params![run_id, id],
            )?;
            record(
                conn,
                &task,
                "started",
                "running",
                "runtime",
                None,
                Some(&run_id),
                None,
            )?;
            Ok(TaskRun {
                task: required(conn, id)?,
                run_id,
            })
        })
    }

    /// Bind a running attempt to its execution conversation before launching the CLI.
    pub fn task_attach_conversation(
        &self,
        id: &str,
        run_id: &str,
        conversation_id: &str,
    ) -> Result<TaskDetails> {
        self.task_write(|conn| {
            let task = required(conn,id)?;
            check_run(&task,run_id)?;
            reference(conn,"conversations","conversation",conversation_id)?;
            let existing: Option<String> = conn.query_row("SELECT conversation_id FROM task_events WHERE task_id=?1 AND run_id=?2 AND kind='conversation_attached' LIMIT 1",params![id,run_id],|r|r.get(0)).optional()?;
            if let Some(existing) = existing {
                if existing == conversation_id { return Ok(task); }
                return Err(TaskWorkflowError::InvalidInput("attempt already bound to another conversation".into()));
            }
            if !crate::task_conversations::execution_binding_available(conn, id, conversation_id)? {
                return Err(TaskWorkflowError::InvalidInput("conversation is already owned by another task, a discussion, or collaboration history".into()));
            }
            conn.execute("UPDATE task_details SET conversation_id=?1 WHERE task_id=?2",params![conversation_id,id])?;
            record(conn,&task,"conversation_attached","running","runtime",None,Some(run_id),Some(conversation_id))?;
            required(conn,id)
        })
    }

    /// A successful CLI exit submits evidence for human review; it is not acceptance.
    pub fn task_submit_review(&self, id: &str, run_id: &str, summary: &str) -> Result<TaskDetails> {
        text(summary, "review summary", 1_048_576)?;
        self.task_finish_run(id, run_id, "review_submitted", "review", "runtime", summary)
    }

    /// Record a failed attempt. Rework and fresh human approval are needed before retry.
    pub fn task_fail(&self, id: &str, run_id: &str, error: &str) -> Result<TaskDetails> {
        text(error, "error", 1_048_576)?;
        self.task_finish_run(id, run_id, "failed", "failed", "runtime", error)
    }

    fn task_finish_run(
        &self,
        id: &str,
        run_id: &str,
        action: &str,
        target: &str,
        actor: &str,
        note: &str,
    ) -> Result<TaskDetails> {
        self.task_write(|conn| {
            let task = required(conn, id)?;
            check_run(&task, run_id)?;
            conn.execute(
                "UPDATE task_details SET current_run_id=NULL,approved=0 WHERE task_id=?1",
                [id],
            )?;
            record(
                conn,
                &task,
                action,
                target,
                actor,
                Some(note),
                Some(run_id),
                task.conversation_id.as_deref(),
            )?;
            required(conn, id)
        })
    }

    /// Startup-only reconciliation, after the gateway has claimed its exclusive home lock.
    /// A CLI cannot be reattached after a gateway restart. Fail every orphaned task
    /// attempt, including launch gaps without a chat and chat/task finalization gaps.
    /// Never infer successful review from a chat that happened to commit first.
    pub fn task_recover_interrupted(&self) -> Result<usize> {
        self.task_write(|conn| {
            let ids = conn.prepare("SELECT id FROM tasks WHERE status='running' ORDER BY id")?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for id in &ids {
                let task = required(conn, id)?;
                // conversation_id retains the LAST attempt across rework. Only an
                // attachment event for this exact run is evidence for this attempt.
                let conversation: Option<String> = match task.current_run_id.as_deref() {
                    Some(run_id) => conn.query_row(
                        "SELECT conversation_id FROM task_events WHERE task_id=?1 AND run_id=?2 AND kind='conversation_attached' ORDER BY id DESC LIMIT 1",
                        params![id, run_id], |row| row.get(0),
                    ).optional()?,
                    None => None,
                };
                conn.execute(
                    "UPDATE task_details SET current_run_id=NULL,approved=0 WHERE task_id=?1",
                    [id],
                )?;
                record(conn, &task, "interrupted", "failed", "runtime",
                    Some("gateway restarted; task attempt interrupted (process recovery is not supported); rework and fresh approval required"),
                    task.current_run_id.as_deref(), conversation.as_deref())?;
            }
            Ok(ids.len())
        })
    }

    /// Human acceptance is the only route from review to done.
    pub fn task_accept(&self, id: &str, actor: &str, note: Option<&str>) -> Result<TaskDetails> {
        self.task_decision(id, &["review"], "accepted", "done", actor, note)
    }

    /// Reopen review/failed/rejected work as a draft and invalidate the previous plan.
    pub fn task_rework(&self, id: &str, actor: &str, reason: &str) -> Result<TaskDetails> {
        text(reason, "reason", 1_048_576)?;
        self.task_write(|conn| {
            let task = required(conn, id)?;
            state(&task, &["review", "failed", "rejected"], "rework")?;
            conn.execute(
                "UPDATE task_details SET plan=NULL,approved=0,current_run_id=NULL WHERE task_id=?1",
                [id],
            )?;
            record(
                conn,
                &task,
                "rework",
                "pending",
                actor,
                Some(reason),
                None,
                task.conversation_id.as_deref(),
            )?;
            required(conn, id)
        })
    }

    /// Cancel non-running work. Running cancellation must stop its process first.
    pub fn task_cancel(&self, id: &str, actor: &str, reason: &str) -> Result<TaskDetails> {
        text(reason, "reason", 1_048_576)?;
        self.task_decision(
            id,
            &[
                "pending",
                "awaiting_approval",
                "ready",
                "review",
                "failed",
                "rejected",
            ],
            "cancelled",
            "cancelled",
            actor,
            Some(reason),
        )
    }

    /// Runtime-only finalization AFTER the attempt's CLI process has been stopped/reaped.
    /// This store method cannot stop a process and must never imply that it did.
    pub fn task_cancel_run(
        &self,
        id: &str,
        run_id: &str,
        actor: &str,
        reason: &str,
    ) -> Result<TaskDetails> {
        text(reason, "reason", 1_048_576)?;
        self.task_finish_run(id, run_id, "cancelled", "cancelled", actor, reason)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn edit(title: &str) -> TaskEdit {
        TaskEdit {
            title: title.into(),
            description: "details".into(),
            agent: Some("claude".into()),
            project_id: None,
        }
    }
    fn approve(store: &Store, id: &str) {
        store.task_submit_plan(id, "approved scope").unwrap();
        store.task_approve(id, "test-user", None).unwrap();
    }

    #[test]
    fn start_requires_approved_plan_and_only_claims_once() {
        let store = Store::open_memory().unwrap();
        let task = store.create_task_detailed(&edit("one"), None, &[]).unwrap();
        assert!(store.task_start(&task.id).is_err());
        approve(&store, &task.id);
        assert_eq!(store.task_start(&task.id).unwrap().task.status, "running");
        assert!(store.task_start(&task.id).is_err());
    }

    #[test]
    fn dependencies_must_exist_be_acyclic_and_done_before_start() {
        let store = Store::open_memory().unwrap();
        let first = store
            .create_task_detailed(&edit("first"), None, &[])
            .unwrap();
        let deps = vec![first.id.clone()];
        let second = store
            .create_task_detailed(&edit("second"), None, &deps)
            .unwrap();
        assert!(
            store
                .set_task_dependencies(&first.id, std::slice::from_ref(&second.id))
                .is_err()
        );
        approve(&store, &second.id);
        assert!(matches!(
            store.task_start(&second.id),
            Err(TaskWorkflowError::DependenciesNotDone(_))
        ));
        approve(&store, &first.id);
        let attempt = store.task_start(&first.id).unwrap();
        store
            .task_submit_review(&first.id, &attempt.run_id, "done for review")
            .unwrap();
        store.task_accept(&first.id, "test-user", None).unwrap();
        assert_eq!(store.task_start(&second.id).unwrap().task.status, "running");
    }

    #[test]
    fn illegal_transition_leaves_task_unchanged() {
        let store = Store::open_memory().unwrap();
        let task = store.create_task_detailed(&edit("one"), None, &[]).unwrap();
        let error = store.task_accept(&task.id, "test-user", None).unwrap_err();
        assert!(matches!(error, TaskWorkflowError::InvalidTransition { .. }));
        assert_eq!(
            store.task_details(&task.id).unwrap().unwrap().status,
            "pending"
        );
    }

    #[test]
    fn missing_dependency_and_update_cycle_rollback_snapshot_atomically() {
        let store = Store::open_memory().unwrap();
        let a = store.create_task_detailed(&edit("a"), None, &[]).unwrap();
        let b = store.create_task_detailed(&edit("b"), None, &[]).unwrap();
        store
            .set_task_dependencies(&a.id, std::slice::from_ref(&b.id))
            .unwrap();
        let result = store.update_task_with_dependencies(
            &a.id,
            &edit("renamed"),
            Some(std::slice::from_ref(&a.id)),
        );
        assert!(matches!(result, Err(TaskWorkflowError::DependencyCycle)));
        let unchanged = store.task_details(&a.id).unwrap().unwrap();
        assert_eq!(unchanged.title, "a");
        assert_eq!(unchanged.dependencies, vec![b.id.clone()]);
        assert!(matches!(
            store.set_task_dependencies(&a.id, &["missing".into()]),
            Err(TaskWorkflowError::MissingReference { .. })
        ));
    }

    #[test]
    fn review_requires_human_acceptance_and_old_run_cannot_complete_rework() {
        let store = Store::open_memory().unwrap();
        let task = store
            .create_task_detailed(&edit("review"), None, &[])
            .unwrap();
        approve(&store, &task.id);
        let run = store.task_start(&task.id).unwrap();
        store
            .task_submit_review(&task.id, &run.run_id, "result")
            .unwrap();
        assert_eq!(
            store.task_details(&task.id).unwrap().unwrap().status,
            "review"
        );
        assert!(store.task_accept(&task.id, "", None).is_err());
        store.task_rework(&task.id, "test-user", "revise").unwrap();
        assert!(matches!(
            store.task_submit_review(&task.id, &run.run_id, "stale"),
            Err(TaskWorkflowError::StaleRun)
        ));
        assert!(store.task_start(&task.id).is_err());
    }

    #[test]
    fn rejection_and_failure_require_rework_and_fresh_approval() {
        let store = Store::open_memory().unwrap();
        let task = store.create_task("reject me", None).unwrap();
        store.task_submit_plan(&task.id, "plan").unwrap();
        store.task_reject(&task.id, "human", "wrong scope").unwrap();
        assert!(store.task_start(&task.id).is_err());
        assert!(store.task_approve(&task.id, "human", None).is_err());
        store
            .task_rework(&task.id, "human", "revise scope")
            .unwrap();
        assert!(
            store
                .task_details(&task.id)
                .unwrap()
                .unwrap()
                .plan
                .is_none()
        );
        approve(&store, &task.id);
        let run = store.task_start(&task.id).unwrap();
        store
            .task_fail(&task.id, &run.run_id, "fixture failure")
            .unwrap();
        assert!(store.task_start(&task.id).is_err());
        store.task_rework(&task.id, "human", "retry").unwrap();
        approve(&store, &task.id);
        let next = store.task_start(&task.id).unwrap();
        assert_ne!(next.run_id, run.run_id);
        assert!(matches!(
            store.task_fail(&task.id, &run.run_id, "stale failure"),
            Err(TaskWorkflowError::StaleRun)
        ));
        assert_eq!(
            store
                .task_details(&task.id)
                .unwrap()
                .unwrap()
                .current_run_id
                .as_deref(),
            Some(next.run_id.as_str())
        );
    }

    #[test]
    fn references_and_draft_edits_are_validated_without_partial_writes() {
        let store = Store::open_memory().unwrap();
        assert!(
            store
                .create_task_with_parent("child", None, Some("missing"))
                .is_err()
        );
        assert!(
            store
                .create_task_detailed(&edit("bad dependency"), None, &["missing".into()])
                .is_err()
        );
        assert!(store.list_tasks().unwrap().is_empty());
        let task = store.create_task("one", None).unwrap();
        let mut invalid = edit("changed");
        invalid.project_id = Some("missing".into());
        assert!(store.update_task(&task.id, &invalid).is_err());
        approve(&store, &task.id);
        assert!(store.update_task(&task.id, &edit("changed")).is_err());
        assert!(store.set_task_dependencies(&task.id, &[]).is_err());
        assert_eq!(store.get_task(&task.id).unwrap().unwrap().title, "one");
        assert!(matches!(
            store.task_start("missing"),
            Err(TaskWorkflowError::NotFound(_))
        ));
    }

    #[test]
    fn run_conversation_is_bound_once_and_last_binding_survives_rework() {
        let store = Store::open_memory().unwrap();
        let task = store.create_task("one", None).unwrap();
        let conversation = store.create_conversation("run", None).unwrap();
        let other = store.create_conversation("other", None).unwrap();
        approve(&store, &task.id);
        let run = store.task_start(&task.id).unwrap();
        assert!(
            store
                .task_attach_conversation(&task.id, &run.run_id, "missing")
                .is_err()
        );
        store
            .task_attach_conversation(&task.id, &run.run_id, &conversation.id)
            .unwrap();
        store
            .task_attach_conversation(&task.id, &run.run_id, &conversation.id)
            .unwrap();
        assert!(
            store
                .task_attach_conversation(&task.id, &run.run_id, &other.id)
                .is_err()
        );
        store
            .task_submit_review(&task.id, &run.run_id, "output")
            .unwrap();
        let details = store.task_rework(&task.id, "human", "more work").unwrap();
        assert_eq!(
            details.conversation_id.as_deref(),
            Some(conversation.id.as_str())
        );
        assert_eq!(
            details
                .events
                .iter()
                .filter(|e| e.kind == "conversation_attached")
                .count(),
            1
        );
    }

    #[test]
    fn running_cannot_be_cancelled_by_a_plain_human_state_change() {
        let store = Store::open_memory().unwrap();
        let task = store.create_task("one", None).unwrap();
        approve(&store, &task.id);
        let run = store.task_start(&task.id).unwrap();
        assert!(store.task_cancel(&task.id, "human", "cancel").is_err());
        assert!(
            store
                .task_cancel_run(&task.id, "stale", "runtime", "reaped")
                .is_err()
        );
        let cancelled = store
            .task_cancel_run(&task.id, &run.run_id, "runtime", "fixture already reaped")
            .unwrap();
        assert_eq!(cancelled.status, "cancelled");
        assert!(store.task_start(&task.id).is_err());
    }

    #[test]
    fn startup_recovery_covers_all_launch_and_finalization_gaps_idempotently() {
        let store = Store::open_memory().unwrap();
        let untouched = store.create_task("pending", None).unwrap();
        let mut attempts = Vec::new();
        for phase in [
            "claimed",
            "attached",
            "chat_running",
            "chat_completed",
            "chat_failed",
        ] {
            let task = store.create_task(phase, None).unwrap();
            approve(&store, &task.id);
            let attempt = store.task_start(&task.id).unwrap();
            let mut cid = None;
            if phase != "claimed" {
                let chat = store.create_conversation("execution", None).unwrap();
                store
                    .task_attach_conversation(&task.id, &attempt.run_id, &chat.id)
                    .unwrap();
                if phase != "attached" {
                    let run = store.chat_begin(&chat.id, "fixture", None, phase).unwrap();
                    if phase == "chat_completed" {
                        store
                            .chat_finish(&run.run.id, "fixture result", None, 0, 0)
                            .unwrap();
                    } else if phase == "chat_failed" {
                        store
                            .chat_finish(&run.run.id, "", Some("fixture error"), 1, 0)
                            .unwrap();
                    }
                }
                cid = Some(chat.id);
            }
            attempts.push((task.id, attempt.run_id, cid));
        }
        assert_eq!(store.chat_recover_interrupted().unwrap(), 1);
        assert_eq!(store.task_recover_interrupted().unwrap(), attempts.len());
        for (id, run_id, cid) in &attempts {
            let failed = store.task_details(id).unwrap().unwrap();
            assert_eq!(failed.status, "failed");
            assert!(failed.current_run_id.is_none());
            assert_eq!(&failed.conversation_id, cid);
            let event = failed.events.last().unwrap();
            assert_eq!(event.kind, "interrupted");
            assert_eq!(event.run_id.as_deref(), Some(run_id.as_str()));
            assert_eq!(&event.conversation_id, cid);
            assert!(store.task_start(id).is_err());
            assert!(
                store
                    .task_submit_review(id, run_id, "stale callback")
                    .is_err()
            );
        }
        let before = store
            .task_details(&attempts[0].0)
            .unwrap()
            .unwrap()
            .events
            .len();
        assert_eq!(store.task_recover_interrupted().unwrap(), 0);
        assert_eq!(
            store
                .task_details(&attempts[0].0)
                .unwrap()
                .unwrap()
                .events
                .len(),
            before
        );
        assert_eq!(
            store.get_task(&untouched.id).unwrap().unwrap().status,
            "pending"
        );
        let id = &attempts[0].0;
        store.task_rework(id, "human", "retry").unwrap();
        assert!(store.task_start(id).is_err());
        approve(&store, id);
        assert!(store.task_start(id).is_ok());
    }

    #[test]
    fn recovery_does_not_attribute_last_attempt_conversation_to_unlaunched_retry() {
        let store = Store::open_memory().unwrap();
        let task = store.create_task("retry", None).unwrap();
        approve(&store, &task.id);
        let old = store.task_start(&task.id).unwrap();
        let chat = store.create_conversation("old execution", None).unwrap();
        store
            .task_attach_conversation(&task.id, &old.run_id, &chat.id)
            .unwrap();
        store
            .task_fail(&task.id, &old.run_id, "old failure")
            .unwrap();
        store.task_rework(&task.id, "human", "retry").unwrap();
        approve(&store, &task.id);
        let retry = store.task_start(&task.id).unwrap();
        store.task_recover_interrupted().unwrap();
        let failed = store.task_details(&task.id).unwrap().unwrap();
        assert_eq!(failed.conversation_id.as_deref(), Some(chat.id.as_str()));
        assert_eq!(
            failed.events.last().unwrap().run_id.as_deref(),
            Some(retry.run_id.as_str())
        );
        assert!(failed.events.last().unwrap().conversation_id.is_none());
    }

    #[test]
    fn migration_preserves_original_schema_tasks_without_inventing_approval() {
        let path = std::env::temp_dir().join(format!("agker-legacy-{}.db", uuid::Uuid::new_v4()));
        let db = path.to_string_lossy().into_owned();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,status TEXT NOT NULL,agent TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL); INSERT INTO tasks VALUES('legacy','Original','ready','claude',10,20); INSERT INTO tasks VALUES('legacy-done','Old done','done',NULL,11,21);").unwrap();
        }
        for _ in 0..2 {
            let store = Store::open(&db).unwrap();
            let old = store.task_details("legacy").unwrap().unwrap();
            assert_eq!(old.title, "Original");
            assert_eq!(old.status, "ready");
            assert_eq!(old.created_at, 10);
            assert_eq!(old.updated_at, 20);
            assert_eq!(old.events.len(), 1);
            assert_eq!(old.events[0].kind, "legacy_import");
            assert!(
                store.task_start("legacy").is_err(),
                "migration must not infer approval from legacy status"
            );
            assert_eq!(
                store.get_task("legacy-done").unwrap().unwrap().status,
                "done"
            );
            assert_eq!(store.list_tasks().unwrap().len(), 2);
        }
        let _ = fs::remove_file(path);
    }

    #[test]
    fn concurrent_connections_claim_exactly_one_attempt() {
        let path = std::env::temp_dir().join(format!("agker-claim-{}.db", uuid::Uuid::new_v4()));
        let db = path.to_string_lossy().into_owned();
        let task_id = {
            let store = Store::open(&db).unwrap();
            let task = store.create_task("once", None).unwrap();
            approve(&store, &task.id);
            task.id
        };
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let (db, id, barrier) = (db.clone(), task_id.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let store = Store::open(&db).unwrap();
                    store
                        .conn
                        .busy_timeout(std::time::Duration::from_secs(5))
                        .unwrap();
                    barrier.wait();
                    store.task_start(&id).is_ok()
                })
            })
            .collect();
        let winners = handles
            .into_iter()
            .map(|h| usize::from(h.join().unwrap()))
            .sum::<usize>();
        assert_eq!(winners, 1);
        let store = Store::open(&db).unwrap();
        assert_eq!(
            store
                .task_details(&task_id)
                .unwrap()
                .unwrap()
                .events
                .iter()
                .filter(|e| e.kind == "started")
                .count(),
            1
        );
        drop(store);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn details_dependencies_project_parent_and_last_conversation_survive_reopen() {
        let path =
            std::env::temp_dir().join(format!("agker-relations-{}.db", uuid::Uuid::new_v4()));
        let db = path.to_string_lossy().into_owned();
        let (id, parent_id, dependency_id, project_id, conversation_id) = {
            let store = Store::open(&db).unwrap();
            let parent = store.create_task("parent", None).unwrap();
            let dependency = store.create_task("dependency", None).unwrap();
            approve(&store, &dependency.id);
            let dependency_run = store.task_start(&dependency.id).unwrap();
            store
                .task_submit_review(&dependency.id, &dependency_run.run_id, "fixture evidence")
                .unwrap();
            store.task_accept(&dependency.id, "human", None).unwrap();
            let project = store.save_project("fixture", "/test/task-project").unwrap();
            let mut draft = edit("all fields");
            draft.project_id = Some(project.id.clone());
            let task = store
                .create_task_detailed(
                    &draft,
                    Some(&parent.id),
                    std::slice::from_ref(&dependency.id),
                )
                .unwrap();
            approve(&store, &task.id);
            let run = store.task_start(&task.id).unwrap();
            let conversation = store
                .create_conversation("attempt", Some("claude"))
                .unwrap();
            store
                .task_attach_conversation(&task.id, &run.run_id, &conversation.id)
                .unwrap();
            store
                .task_submit_review(&task.id, &run.run_id, "fixture output")
                .unwrap();
            (
                task.id.clone(),
                parent.id,
                dependency.id,
                project.id,
                conversation.id,
            )
        };
        let store = Store::open(&db).unwrap();
        let task = store.task_details(&id).unwrap().unwrap();
        assert_eq!(task.status, "review");
        assert_eq!(task.description, "details");
        assert_eq!(task.agent.as_deref(), Some("claude"));
        assert_eq!(task.parent_id.as_deref(), Some(parent_id.as_str()));
        assert_eq!(task.project_id.as_deref(), Some(project_id.as_str()));
        assert_eq!(
            task.conversation_id.as_deref(),
            Some(conversation_id.as_str())
        );
        assert_eq!(task.dependencies, vec![dependency_id]);
        assert_eq!(
            task.events.last().unwrap().note.as_deref(),
            Some("fixture output")
        );
        assert!(task.current_run_id.is_none());
        drop(store);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn legacy_tasks_and_workflow_history_survive_sqlite_reopen() {
        let path = std::env::temp_dir().join(format!(
            "agker-task-{}-{}.db",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path_string = path.to_string_lossy().into_owned();
        {
            let store = Store::open(&path_string).unwrap();
            let legacy = store.create_task("legacy task", Some("claude")).unwrap();
            let task = store
                .create_task_detailed(&edit("persistent"), None, &[])
                .unwrap();
            approve(&store, &task.id);
            let run = store.task_start(&task.id).unwrap();
            store
                .task_submit_review(&task.id, &run.run_id, "proof")
                .unwrap();
            store
                .task_accept(&task.id, "human", Some("accepted"))
                .unwrap();
            assert_eq!(
                store.get_task(&legacy.id).unwrap().unwrap().title,
                "legacy task"
            );
        }
        {
            let store = Store::open(&path_string).unwrap();
            let tasks = store.list_tasks().unwrap();
            assert!(
                tasks
                    .iter()
                    .any(|t| t.title == "legacy task" && t.status == "pending")
            );
            let persistent = store
                .list_tasks()
                .unwrap()
                .into_iter()
                .find(|t| t.title == "persistent")
                .unwrap();
            assert_eq!(persistent.status, "done");
            let details = store.task_details(&persistent.id).unwrap().unwrap();
            assert_eq!(details.plan.as_deref(), Some("approved scope"));
            assert_eq!(
                details
                    .events
                    .iter()
                    .map(|e| e.kind.as_str())
                    .collect::<Vec<_>>(),
                vec![
                    "created",
                    "plan_submitted",
                    "approved",
                    "started",
                    "review_submitted",
                    "accepted"
                ]
            );
            assert_eq!(
                store.task_start(&persistent.id).unwrap_err().to_string(),
                "cannot start task in state done"
            );
        }
        let _ = fs::remove_file(path);
    }

    /// Everything a preview could have disturbed: details, dependencies, audit history.
    fn explain_snapshot(store: &Store, id: &str) -> String {
        format!("{:?}", store.task_details(id).unwrap())
    }

    #[test]
    fn explain_reports_stable_reason_codes_and_writes_nothing() {
        let store = Store::open_memory().unwrap();
        let task = store
            .create_task_detailed(&edit("explain"), None, &[])
            .unwrap();

        let before = explain_snapshot(&store, &task.id);
        let pending = store.task_explain(&task.id).unwrap();
        assert_eq!(pending.task_id, task.task.id);
        assert_eq!(pending.status, "pending");
        assert!(!pending.store_startable);
        assert_eq!(pending.reason, Some(REASON_STATUS_NOT_READY));
        assert!(pending.blocked_dependencies.is_empty());
        assert_eq!(explain_snapshot(&store, &task.id), before);

        store.task_submit_plan(&task.id, "approved scope").unwrap();
        let awaiting = store.task_explain(&task.id).unwrap();
        assert_eq!(awaiting.status, "awaiting_approval");
        assert_eq!(awaiting.reason, Some(REASON_STATUS_NOT_READY));

        store.task_approve(&task.id, "test-user", None).unwrap();
        let before = explain_snapshot(&store, &task.id);
        let ready = store.task_explain(&task.id).unwrap();
        assert!(ready.store_startable);
        assert_eq!(ready.reason, None);
        assert!(ready.blocked_dependencies.is_empty());
        assert!(ready.missing_project_id.is_none());
        // A preview claims no run, records no event and moves no task.
        assert_eq!(explain_snapshot(&store, &task.id), before);
        let details = store.task_details(&task.id).unwrap().unwrap();
        assert_eq!(details.status, "ready");
        assert!(details.current_run_id.is_none());
        assert!(details.events.iter().all(|event| event.kind != "started"));
        // Only task_start may claim the attempt.
        let run = store.task_start(&task.id).unwrap();
        assert_eq!(run.task.status, "running");
    }

    #[test]
    fn explain_matches_the_start_refusal_when_approval_is_missing() {
        let store = Store::open_memory().unwrap();
        let task = store
            .create_task_detailed(&edit("no approval"), None, &[])
            .unwrap();
        approve(&store, &task.id);

        // An approval that is no longer on record (revoked, imported, hand-edited).
        store
            .conn
            .execute(
                "UPDATE task_details SET approved=0 WHERE task_id=?1",
                [&task.id],
            )
            .unwrap();
        let revoked = store.task_explain(&task.id).unwrap();
        assert_eq!(revoked.status, "ready");
        assert!(!revoked.store_startable);
        assert_eq!(revoked.reason, Some(REASON_NO_APPROVED_PLAN));
        assert!(matches!(
            store.task_start(&task.id),
            Err(TaskWorkflowError::InvalidInput(_))
        ));

        // An approved flag over a blank plan is still not an approved plan.
        store
            .conn
            .execute(
                "UPDATE task_details SET approved=1, plan='   ' WHERE task_id=?1",
                [&task.id],
            )
            .unwrap();
        let blank = store.task_explain(&task.id).unwrap();
        assert_eq!(blank.reason, Some(REASON_NO_APPROVED_PLAN));
        assert!(store.task_start(&task.id).is_err());
    }

    #[test]
    fn explain_reports_blocked_dependencies_and_clears_when_they_are_accepted() {
        let store = Store::open_memory().unwrap();
        let first = store
            .create_task_detailed(&edit("first"), None, &[])
            .unwrap();
        let deps = vec![first.id.clone()];
        let second = store
            .create_task_detailed(&edit("second"), None, &deps)
            .unwrap();
        approve(&store, &second.id);

        let before = explain_snapshot(&store, &second.id);
        let blocked = store.task_explain(&second.id).unwrap();
        assert!(!blocked.store_startable);
        assert_eq!(blocked.reason, Some(REASON_DEPENDENCIES_NOT_DONE));
        assert_eq!(blocked.blocked_dependencies, deps);
        assert_eq!(explain_snapshot(&store, &second.id), before);
        assert!(matches!(
            store.task_start(&second.id),
            Err(TaskWorkflowError::DependenciesNotDone(ref ids)) if *ids == deps
        ));

        approve(&store, &first.id);
        let attempt = store.task_start(&first.id).unwrap();
        store
            .task_submit_review(&first.id, &attempt.run_id, "done for review")
            .unwrap();
        // Review is not acceptance: the dependency still blocks.
        assert_eq!(
            store.task_explain(&second.id).unwrap().reason,
            Some(REASON_DEPENDENCIES_NOT_DONE)
        );
        store.task_accept(&first.id, "test-user", None).unwrap();

        let released = store.task_explain(&second.id).unwrap();
        assert!(released.store_startable);
        assert_eq!(released.reason, None);
        assert!(released.blocked_dependencies.is_empty());
        // Releasing the explanation still claims nothing by itself.
        assert!(
            store
                .task_details(&second.id)
                .unwrap()
                .unwrap()
                .current_run_id
                .is_none()
        );
        assert_eq!(store.task_start(&second.id).unwrap().task.status, "running");
    }

    #[test]
    fn explain_reports_a_missing_project_reference() {
        let store = Store::open_memory().unwrap();
        let project = store
            .save_project("fixture", "/test/explain-project")
            .unwrap();
        let mut draft = edit("with project");
        draft.project_id = Some(project.id.clone());
        let task = store.create_task_detailed(&draft, None, &[]).unwrap();
        approve(&store, &task.id);
        assert!(store.task_explain(&task.id).unwrap().store_startable);

        // A database whose referenced project row is gone (import, restore, manual edit).
        store
            .conn
            .pragma_update(None, "foreign_keys", "OFF")
            .unwrap();
        store
            .conn
            .execute("DELETE FROM projects WHERE id=?1", [&project.id])
            .unwrap();
        store
            .conn
            .pragma_update(None, "foreign_keys", "ON")
            .unwrap();

        let explained = store.task_explain(&task.id).unwrap();
        assert!(!explained.store_startable);
        assert_eq!(explained.reason, Some(REASON_PROJECT_REFERENCE_MISSING));
        assert_eq!(
            explained.missing_project_id.as_deref(),
            Some(project.id.as_str())
        );
        assert!(matches!(
            store.task_start(&task.id),
            Err(TaskWorkflowError::MissingReference {
                kind: "project",
                ..
            })
        ));
    }

    #[test]
    fn explain_never_weakens_a_human_decision_or_a_terminal_state() {
        let store = Store::open_memory().unwrap();

        let rejected = store
            .create_task_detailed(&edit("rejected"), None, &[])
            .unwrap();
        store.task_submit_plan(&rejected.id, "plan").unwrap();
        store
            .task_reject(&rejected.id, "human", "wrong scope")
            .unwrap();
        let explained = store.task_explain(&rejected.id).unwrap();
        assert_eq!(explained.status, "rejected");
        assert!(!explained.store_startable);
        assert_eq!(explained.reason, Some(REASON_STATUS_NOT_READY));
        assert!(store.task_start(&rejected.id).is_err());
        assert!(store.task_approve(&rejected.id, "human", None).is_err());

        let cancelled = store
            .create_task_detailed(&edit("cancelled"), None, &[])
            .unwrap();
        approve(&store, &cancelled.id);
        assert!(store.task_explain(&cancelled.id).unwrap().store_startable);
        store.task_cancel(&cancelled.id, "human", "stop").unwrap();
        assert_eq!(
            store.task_explain(&cancelled.id).unwrap().reason,
            Some(REASON_STATUS_NOT_READY)
        );
        assert!(store.task_start(&cancelled.id).is_err());

        let done = store
            .create_task_detailed(&edit("done"), None, &[])
            .unwrap();
        approve(&store, &done.id);
        let run = store.task_start(&done.id).unwrap();
        store
            .task_submit_review(&done.id, &run.run_id, "evidence")
            .unwrap();
        store.task_accept(&done.id, "human", None).unwrap();
        let explained = store.task_explain(&done.id).unwrap();
        assert_eq!(explained.status, "done");
        assert_eq!(explained.reason, Some(REASON_STATUS_NOT_READY));
        assert!(store.task_start(&done.id).is_err());

        // Rework reopens the draft but never carries the old approval forward.
        store.task_rework(&rejected.id, "human", "revise").unwrap();
        let reopened = store.task_explain(&rejected.id).unwrap();
        assert_eq!(reopened.status, "pending");
        assert!(!reopened.store_startable);
        assert!(store.task_start(&rejected.id).is_err());
    }

    #[test]
    fn a_startable_preview_never_authorizes_a_later_start() {
        let path = std::env::temp_dir().join(format!("agker-explain-{}.db", uuid::Uuid::new_v4()));
        let db = path.to_string_lossy().into_owned();
        let task_id = {
            let store = Store::open(&db).unwrap();
            let task = store
                .create_task_detailed(&edit("race"), None, &[])
                .unwrap();
            approve(&store, &task.id);
            task.task.id
        };
        let store = Store::open(&db).unwrap();
        let other = Store::open(&db).unwrap();
        other
            .conn
            .busy_timeout(std::time::Duration::from_secs(5))
            .unwrap();

        assert!(store.task_explain(&task_id).unwrap().store_startable);
        // Another connection claims the only attempt after the preview was taken.
        other.task_start(&task_id).unwrap();
        assert!(matches!(
            store.task_start(&task_id),
            Err(TaskWorkflowError::InvalidTransition { .. })
        ));
        assert_eq!(
            store.task_explain(&task_id).unwrap().reason,
            Some(REASON_STATUS_NOT_READY)
        );

        // Same for a human decision taken after the preview.
        let cancelled = store
            .create_task_detailed(&edit("cancel after preview"), None, &[])
            .unwrap();
        approve(&store, &cancelled.id);
        assert!(store.task_explain(&cancelled.id).unwrap().store_startable);
        other
            .task_cancel(&cancelled.id, "human", "changed my mind")
            .unwrap();
        assert!(store.task_start(&cancelled.id).is_err());

        drop(store);
        drop(other);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn explain_rejects_an_unknown_task_instead_of_inventing_one() {
        let store = Store::open_memory().unwrap();
        assert!(matches!(
            store.task_explain("missing"),
            Err(TaskWorkflowError::NotFound(_))
        ));
        assert!(store.list_tasks().unwrap().is_empty());
    }
}
