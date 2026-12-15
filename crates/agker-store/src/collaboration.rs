//! Persistent sequential squad runs. Every state transition and audit event commits together.

use std::fmt;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::{Store, now};

const MAX_STEPS: usize = 10;
const MAX_ID_BYTES: usize = 256;
const MAX_REQUEST_ID_BYTES: usize = 128;
const MAX_PROMPT_BYTES: usize = 32_768;
const MAX_ROLE_BYTES: usize = 128;
const MAX_INSTRUCTION_BYTES: usize = 8_192;
const MAX_NOTE_BYTES: usize = 4_096;
const MAX_OUTPUT_BYTES: usize = 16_384;
const MAX_RUNS: usize = 50;
const INTERRUPTED_PAUSED: &str = "The gateway restarted with no executor attached. The run is paused; resume continues from the persisted snapshot.";
const UNKNOWN_DELIVERY: &str = "This step was in flight when the gateway restarted. Its result is unknown, so it is never re-run automatically.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollaborationStepInput {
    pub agent: String,
    pub role: String,
    pub instruction: String,
    #[serde(default)]
    pub skill_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollaborationRun {
    pub id: String,
    pub squad_id: String,
    pub project_id: Option<String>,
    pub project_path: Option<String>,
    pub prompt: String,
    pub request_id: String,
    pub status: String,
    pub cancel_requested: bool,
    pub cancel_reason: String,
    pub branch: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub steps: Vec<CollaborationStep>,
    pub events: Vec<CollaborationEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollaborationStep {
    pub id: String,
    pub position: usize,
    pub agent: String,
    pub role: String,
    pub instruction: String,
    pub skill_refs: Vec<String>,
    pub status: String,
    pub conversation_id: Option<String>,
    pub output: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollaborationEvent {
    pub id: i64,
    pub kind: String,
    pub note: String,
    pub created_at: i64,
    pub step_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollaborationStart {
    pub run: CollaborationRun,
    pub duplicate: bool,
}

#[derive(Debug)]
pub enum CollaborationError {
    Database(rusqlite::Error),
    NotFound,
    Busy,
    InvalidInput(String),
    RequestConflict,
    InvalidTransition,
    StaleStep,
}

impl fmt::Display for CollaborationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(_) => f.write_str("could not persist or read collaboration data"),
            Self::NotFound => f.write_str("collaboration run or squad not found"),
            Self::Busy => f.write_str("this squad already has a running collaboration"),
            Self::InvalidInput(message) => f.write_str(message),
            Self::RequestConflict => f.write_str("requestId was already used with different input"),
            Self::InvalidTransition => {
                f.write_str("action is unavailable in the current collaboration state")
            }
            Self::StaleStep => {
                f.write_str("this step does not own the current collaboration execution")
            }
        }
    }
}

impl std::error::Error for CollaborationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Database(error) => Some(error),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for CollaborationError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

type Result<T> = std::result::Result<T, CollaborationError>;

pub(crate) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS collaboration_runs (
            id TEXT PRIMARY KEY,
            squad_id TEXT NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
            project_id TEXT,
            project_path TEXT,
            prompt TEXT NOT NULL,
            request_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('running','review','done','rejected','failed','cancelled')),
            cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
            cancel_reason TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(squad_id,request_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS collaboration_one_active_run
            ON collaboration_runs(squad_id) WHERE status='running';
        CREATE INDEX IF NOT EXISTS collaboration_runs_by_squad ON collaboration_runs(squad_id,created_at DESC);
        CREATE TABLE IF NOT EXISTS collaboration_steps (
            run_id TEXT NOT NULL REFERENCES collaboration_runs(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 9),
            agent TEXT NOT NULL,
            role TEXT NOT NULL,
            instruction TEXT NOT NULL,
            skill_refs TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed','skipped')),
            conversation_id TEXT UNIQUE,
            output TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '',
            PRIMARY KEY(run_id,id),
            UNIQUE(run_id,position)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS collaboration_one_active_step
            ON collaboration_steps(run_id) WHERE status='running';
        CREATE TABLE IF NOT EXISTS collaboration_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES collaboration_runs(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            note TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            step_id TEXT,
            FOREIGN KEY(run_id,step_id) REFERENCES collaboration_steps(run_id,id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS collaboration_events_by_run ON collaboration_events(run_id,id);",
    )?;
    ensure_column(conn, "project_id", "TEXT")?;
    ensure_column(conn, "project_path", "TEXT")?;
    ensure_column(conn, "cancel_reason", "TEXT NOT NULL DEFAULT ''")?;
    ensure_step_column(conn, "skill_refs", "TEXT NOT NULL DEFAULT '[]'")?;
    ensure_column(conn, "branch", "TEXT")?;
    // paused / needs_attention are kept out of the historical status CHECK so an existing
    // database never needs a destructive table rebuild. The stored status stays 'running'
    // (which keeps the single-active-run guarantee) and run_flag carries the visible state.
    ensure_column(conn, "run_flag", "TEXT NOT NULL DEFAULT ''")
}

fn ensure_step_column(conn: &Connection, column: &str, decl: &str) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(collaboration_steps)")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(1)? == column {
            return Ok(());
        }
    }
    conn.execute(
        &format!("ALTER TABLE collaboration_steps ADD COLUMN {column} {decl}"),
        [],
    )?;
    Ok(())
}

fn ensure_column(conn: &Connection, column: &str, decl: &str) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(collaboration_runs)")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(1)? == column {
            return Ok(());
        }
    }
    conn.execute(
        &format!("ALTER TABLE collaboration_runs ADD COLUMN {column} {decl}"),
        [],
    )?;
    Ok(())
}

fn bounded_text(value: &str, field: &str, max_bytes: usize, required: bool) -> Result<()> {
    if value.len() > max_bytes || value.contains('\0') || (required && value.trim().is_empty()) {
        let minimum = if required { "nonempty and " } else { "" };
        return Err(CollaborationError::InvalidInput(format!(
            "{field} must be {minimum}at most {max_bytes} bytes and contain no NUL"
        )));
    }
    Ok(())
}

fn read_run(conn: &Connection, run_id: &str) -> Result<Option<CollaborationRun>> {
    let run = conn
        .query_row(
            "SELECT id,squad_id,project_id,project_path,prompt,request_id,status,cancel_requested,cancel_reason,created_at,updated_at,branch,run_flag
         FROM collaboration_runs WHERE id=?1",
            [run_id],
            |row| {
                Ok(CollaborationRun {
                    id: row.get(0)?,
                    squad_id: row.get(1)?,
                    project_id: row.get(2)?,
                    project_path: row.get(3)?,
                    prompt: row.get(4)?,
                    request_id: row.get(5)?,
                    status: match row.get::<_, Option<String>>(12)?.as_deref() {
                        Some("paused") => "paused".to_string(),
                        Some("needs_attention") => "needs_attention".to_string(),
                        _ => row.get(6)?,
                    },
                    cancel_requested: row.get(7)?,
                    cancel_reason: row.get::<_, Option<String>>(8)?.unwrap_or_default(),
                    branch: row.get(11)?,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                    steps: Vec::new(),
                    events: Vec::new(),
                })
            },
        )
        .optional()?;
    let Some(mut run) = run else { return Ok(None) };
    run.steps = conn
        .prepare(
            "SELECT id,position,agent,role,instruction,skill_refs,status,conversation_id,output,error
         FROM collaboration_steps WHERE run_id=?1 ORDER BY position",
        )?
        .query_map([run_id], |row| {
            Ok(CollaborationStep {
                id: row.get(0)?,
                position: row.get(1)?,
                agent: row.get(2)?,
                role: row.get(3)?,
                instruction: row.get(4)?,
                skill_refs: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                status: row.get(6)?,
                conversation_id: row.get(7)?,
                output: row.get(8)?,
                error: row.get(9)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    run.events = conn.prepare(
        "SELECT id,kind,note,created_at,step_id FROM collaboration_events WHERE run_id=?1 ORDER BY id",
    )?.query_map([run_id], |row| Ok(CollaborationEvent {
        id: row.get(0)?, kind: row.get(1)?, note: row.get(2)?,
        created_at: row.get(3)?, step_id: row.get(4)?,
    }))?.collect::<rusqlite::Result<_>>()?;
    Ok(Some(run))
}

/// Visible run state. The stored status keeps the historical vocabulary; run_flag carries
/// paused / needs_attention so existing databases never need a table rebuild.
fn run_state(conn: &Connection, run_id: &str) -> Result<(String, bool)> {
    conn.query_row(
        "SELECT status,cancel_requested,run_flag FROM collaboration_runs WHERE id=?1",
        [run_id],
        |row| {
            let stored: String = row.get(0)?;
            let flag: Option<String> = row.get(2)?;
            let status = match flag.as_deref() {
                Some("paused") => "paused".to_string(),
                Some("needs_attention") => "needs_attention".to_string(),
                _ => stored,
            };
            Ok((status, row.get(1)?))
        },
    )
    .optional()?
    .ok_or(CollaborationError::NotFound)
}

fn set_flag(tx: &Transaction<'_>, run_id: &str, flag: &str) -> Result<()> {
    tx.execute(
        "UPDATE collaboration_runs SET run_flag=?2,updated_at=MAX(updated_at+1,?3) WHERE id=?1",
        params![run_id, flag, now()],
    )?;
    Ok(())
}

// The first unfinished step is the only step allowed to bind a conversation or finish.
fn current_step(conn: &Connection, run_id: &str) -> Result<Option<(String, String, String)>> {
    Ok(conn
        .query_row(
            "SELECT id,status,agent FROM collaboration_steps
         WHERE run_id=?1 AND status IN ('pending','running') ORDER BY position LIMIT 1",
            [run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?)
}

fn record_event(
    tx: &Transaction<'_>,
    run_id: &str,
    kind: &str,
    note: &str,
    step_id: Option<&str>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO collaboration_events(run_id,kind,note,created_at,step_id)
         SELECT id,?2,?3,updated_at,?4 FROM collaboration_runs WHERE id=?1",
        params![run_id, kind, note, step_id],
    )?;
    Ok(())
}

fn set_state(
    tx: &Transaction<'_>,
    run_id: &str,
    status: &str,
    cancel_requested: bool,
) -> Result<()> {
    tx.execute(
        "UPDATE collaboration_runs SET status=?2,cancel_requested=?3,updated_at=MAX(updated_at+1,?4)
         WHERE id=?1",
        params![run_id, status, cancel_requested, now()],
    )?;
    Ok(())
}

fn set_cancel_reason(tx: &Transaction<'_>, run_id: &str, reason: &str) -> Result<()> {
    tx.execute(
        "UPDATE collaboration_runs SET cancel_reason=?2 WHERE id=?1",
        params![run_id, reason],
    )?;
    Ok(())
}

// Best-effort read of the frozen project branch. A missing git binary or a non-repo path
// yields None instead of failing the run, so the snapshot stays honest rather than guessed.
fn current_branch(path: &str) -> Option<String> {
    use std::process::{Command, Stdio};
    let output = Command::new("git")
        .arg("-C")
        .arg(path)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8(output.stdout).ok()?;
    let branch = branch.trim();
    if branch.is_empty() || branch.len() > 256 || branch.contains('\0') {
        return None;
    }
    Some(branch.to_string())
}

fn skip_pending(tx: &Transaction<'_>, run_id: &str, reason: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO collaboration_events(run_id,kind,note,created_at,step_id)
         SELECT s.run_id,'step_skipped',?2,r.updated_at,s.id
         FROM collaboration_steps s JOIN collaboration_runs r ON r.id=s.run_id
         WHERE s.run_id=?1 AND s.status='pending' ORDER BY s.position",
        params![run_id, reason],
    )?;
    tx.execute(
        "UPDATE collaboration_steps SET status='skipped' WHERE run_id=?1 AND status='pending'",
        [run_id],
    )?;
    Ok(())
}

fn commit_run(tx: Transaction<'_>, run_id: &str) -> Result<CollaborationRun> {
    let run = read_run(&tx, run_id)?.ok_or(CollaborationError::NotFound)?;
    tx.commit()?;
    Ok(run)
}

impl Store {
    pub fn collaboration_start(
        &self,
        squad_id: &str,
        prompt: &str,
        request_id: &str,
        steps: &[CollaborationStepInput],
    ) -> Result<CollaborationStart> {
        let project_id: Option<String> = self
            .conn
            .query_row(
                "SELECT project_id FROM squads WHERE id=?1",
                [squad_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(CollaborationError::NotFound)?;
        let project_path: Option<String> = match project_id.as_deref() {
            Some(id) => {
                let path = self
                    .conn
                    .query_row("SELECT path FROM projects WHERE id=?1", [id], |row| {
                        row.get::<_, String>(0)
                    })
                    .optional()?
                    .ok_or_else(|| {
                        CollaborationError::InvalidInput("绑定的项目已删除，请重新选择项目".into())
                    })?;
                Some(path)
            }
            None => {
                return Err(CollaborationError::InvalidInput(
                    "旧团队或未绑定团队没有登记项目；请选择项目后再启动".into(),
                ));
            }
        };
        bounded_text(squad_id, "squadId", MAX_ID_BYTES, true)?;
        bounded_text(request_id, "requestId", MAX_REQUEST_ID_BYTES, true)?;
        bounded_text(prompt, "prompt", MAX_PROMPT_BYTES, true)?;
        if !(1..=MAX_STEPS).contains(&steps.len()) {
            return Err(CollaborationError::InvalidInput(
                "steps must contain 1..10 entries".into(),
            ));
        }
        for step in steps {
            bounded_text(&step.agent, "agent", MAX_ID_BYTES, true)?;
            bounded_text(&step.role, "role", MAX_ROLE_BYTES, true)?;
            bounded_text(
                &step.instruction,
                "instruction",
                MAX_INSTRUCTION_BYTES,
                false,
            )?;
            if step.skill_refs.len() > 20 {
                return Err(CollaborationError::InvalidInput(
                    "at most 20 skill references per step".into(),
                ));
            }
            let mut unique_refs = std::collections::HashSet::new();
            for id in &step.skill_refs {
                bounded_text(id, "skill reference", MAX_ID_BYTES, true)?;
                if !unique_refs.insert(id) {
                    return Err(CollaborationError::InvalidInput(
                        "duplicate skill reference".into(),
                    ));
                }
            }
        }

        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let previous: Option<String> = tx
            .query_row(
                "SELECT id FROM collaboration_runs WHERE squad_id=?1 AND request_id=?2",
                params![squad_id, request_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(id) = previous {
            let run = read_run(&tx, &id)?.ok_or(CollaborationError::NotFound)?;
            // The frozen ordered inputs form an exact, collision-free request fingerprint.
            if run.project_id != project_id
                || run.project_path != project_path
                || run.prompt != prompt
                || run.steps.len() != steps.len()
                || !run.steps.iter().zip(steps).all(|(stored, input)| {
                    stored.agent == input.agent
                        && stored.role == input.role
                        && stored.instruction == input.instruction
                        && stored.skill_refs == input.skill_refs
                })
            {
                return Err(CollaborationError::RequestConflict);
            }
            tx.commit()?;
            return Ok(CollaborationStart {
                run,
                duplicate: true,
            });
        }
        let squad_exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM squads WHERE id=?1)",
            [squad_id],
            |row| row.get(0),
        )?;
        if !squad_exists {
            return Err(CollaborationError::NotFound);
        }
        let busy: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM collaboration_runs WHERE squad_id=?1 AND status='running')",
            [squad_id], |row| row.get(0),
        )?;
        if busy {
            return Err(CollaborationError::Busy);
        }
        let mut membership = tx
            .prepare("SELECT EXISTS(SELECT 1 FROM squad_members WHERE squad_id=?1 AND agent=?2)")?;
        for step in steps {
            // Same one-shot adapter set as agker-agents::capabilities. The store has no launcher dependency.
            if !matches!(step.agent.as_str(), "claude" | "codex" | "gemini") {
                return Err(CollaborationError::InvalidInput(
                    "step agent must support conversations".into(),
                ));
            }
            let member: bool =
                membership.query_row(params![squad_id, step.agent], |row| row.get(0))?;
            if !member {
                return Err(CollaborationError::InvalidInput(
                    "step agent must belong to this squad".into(),
                ));
            }
        }
        drop(membership);
        for step in steps {
            self.validate_skill_refs(&step.agent, &step.skill_refs)
                .map_err(|error| CollaborationError::InvalidInput(error.to_string()))?;
        }

        let run_id = uuid::Uuid::new_v4().to_string();
        let branch = project_path.as_deref().and_then(current_branch);
        tx.execute(
            "INSERT INTO collaboration_runs(id,squad_id,project_id,project_path,branch,prompt,request_id,status,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,'running',?8,?8)",
            params![run_id, squad_id, project_id, project_path, branch, prompt, request_id, now()],
        )?;
        {
            let mut insert = tx.prepare(
                "INSERT INTO collaboration_steps(run_id,id,position,agent,role,instruction,skill_refs,status)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,'pending')",
            )?;
            for (position, step) in steps.iter().enumerate() {
                let step_id = uuid::Uuid::new_v4().to_string();
                insert.execute(params![
                    run_id,
                    step_id,
                    position,
                    step.agent,
                    step.role,
                    step.instruction,
                    serde_json::to_string(&step.skill_refs).unwrap_or_else(|_| "[]".into())
                ])?;
            }
        }
        record_event(&tx, &run_id, "run_started", "Collaboration started.", None)?;
        let run = commit_run(tx, &run_id)?;
        Ok(CollaborationStart {
            run,
            duplicate: false,
        })
    }

    pub fn collaboration_get(&self, run_id: &str) -> Result<Option<CollaborationRun>> {
        bounded_text(run_id, "runId", MAX_ID_BYTES, true)?;
        let tx = self.conn.unchecked_transaction()?;
        let run = read_run(&tx, run_id)?;
        tx.commit()?;
        Ok(run)
    }

    pub fn collaboration_list(
        &self,
        squad_id: &str,
        limit: usize,
    ) -> Result<Vec<CollaborationRun>> {
        bounded_text(squad_id, "squadId", MAX_ID_BYTES, true)?;
        let tx = self.conn.unchecked_transaction()?;
        let ids: Vec<String> = tx.prepare(
            "SELECT id FROM collaboration_runs WHERE squad_id=?1 ORDER BY created_at DESC,rowid DESC LIMIT ?2",
        )?.query_map(params![squad_id, limit.clamp(1, MAX_RUNS)], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let runs = ids
            .iter()
            .map(|id| read_run(&tx, id)?.ok_or(CollaborationError::NotFound))
            .collect::<Result<_>>()?;
        tx.commit()?;
        Ok(runs)
    }

    pub fn collaboration_step_start(
        &self,
        run_id: &str,
        step_id: &str,
        conversation_id: &str,
    ) -> Result<CollaborationRun> {
        bounded_text(run_id, "runId", MAX_ID_BYTES, true)?;
        bounded_text(step_id, "stepId", MAX_ID_BYTES, true)?;
        bounded_text(conversation_id, "conversationId", MAX_ID_BYTES, true)?;
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let (status, cancel_requested) = run_state(&tx, run_id)?;
        let Some((current_id, step_status, agent)) = current_step(&tx, run_id)? else {
            return Err(CollaborationError::StaleStep);
        };
        if status != "running"
            || cancel_requested
            || current_id != step_id
            || step_status != "pending"
        {
            return Err(CollaborationError::StaleStep);
        }
        let bindable: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1 AND agent=?2 AND archived=0)
             AND NOT EXISTS(SELECT 1 FROM collaboration_steps WHERE conversation_id=?1)
             AND NOT EXISTS(SELECT 1 FROM task_discussion_conversations WHERE conversation_id=?1)
             AND NOT EXISTS(SELECT 1 FROM task_events WHERE conversation_id=?1 AND kind='conversation_attached')",
            params![conversation_id, agent],
            |row| row.get(0),
        )?;
        if !bindable {
            return Err(CollaborationError::InvalidInput(
                "step requires an available conversation for its agent".into(),
            ));
        }
        tx.execute(
            "UPDATE collaboration_steps SET status='running',conversation_id=?3 WHERE run_id=?1 AND id=?2",
            params![run_id, step_id, conversation_id],
        )?;
        set_state(&tx, run_id, "running", false)?;
        record_event(&tx, run_id, "step_started", "Step started.", Some(step_id))?;
        commit_run(tx, run_id)
    }

    /// Error details may contain provider responses. Only their presence is recorded.
    /// A pending step can report a setup failure before its conversation is bound.
    pub fn collaboration_step_finish(
        &self,
        run_id: &str,
        step_id: &str,
        output: &str,
        error: Option<&str>,
    ) -> Result<CollaborationRun> {
        bounded_text(run_id, "runId", MAX_ID_BYTES, true)?;
        bounded_text(step_id, "stepId", MAX_ID_BYTES, true)?;
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let (status, cancel_requested) = run_state(&tx, run_id)?;
        let Some((current_id, step_status, _)) = current_step(&tx, run_id)? else {
            return Err(CollaborationError::StaleStep);
        };
        // A paused run may still have one step in flight; its callback must be recorded.
        if !matches!(status.as_str(), "running" | "paused")
            || current_id != step_id
            || (step_status != "running" && error.is_none())
        {
            return Err(CollaborationError::StaleStep);
        }

        let failed = error.is_some();
        let step_error = match (failed, step_status.as_str()) {
            (true, "pending") => "The collaboration step could not be started.",
            (true, _) => "The collaboration step failed.",
            _ => "",
        };
        // Preserve any assistant output produced before a failed step. Provider error
        // details are deliberately discarded; only separately supplied output is stored.
        // Bound the input before allocating, then account for expansion from NUL replacement.
        let prefix = &output[..output.floor_char_boundary(MAX_OUTPUT_BYTES)];
        let mut bounded_output = prefix.replace('\0', "�");
        let output_truncated =
            prefix.len() < output.len() || bounded_output.len() > MAX_OUTPUT_BYTES;
        bounded_output.truncate(bounded_output.floor_char_boundary(MAX_OUTPUT_BYTES));
        tx.execute(
            "UPDATE collaboration_steps SET status=?3,output=?4,error=?5 WHERE run_id=?1 AND id=?2",
            params![
                run_id,
                step_id,
                if failed { "failed" } else { "done" },
                bounded_output,
                step_error
            ],
        )?;
        let next = if failed {
            "failed"
        } else if cancel_requested {
            "cancelled"
        } else if current_step(&tx, run_id)?.is_none() {
            "review"
        } else if status == "paused" {
            // Pausing must never dispatch another step; the finished result is still kept.
            "paused"
        } else {
            "running"
        };
        // A paused run keeps its raw 'running' status plus the paused flag, so the single
        // active-run guarantee and older databases stay valid.
        let stored_next = if next == "paused" { "running" } else { next };
        set_state(&tx, run_id, stored_next, cancel_requested)?;
        if next != "paused" {
            set_flag(&tx, run_id, "")?;
        }
        if failed {
            let note = if output_truncated {
                "Step failed. Stored partial output was truncated."
            } else {
                step_error
            };
            record_event(&tx, run_id, "step_failed", note, Some(step_id))?;
        } else {
            let note = if output_truncated {
                "Step finished. Stored output was truncated."
            } else {
                "Step finished."
            };
            record_event(&tx, run_id, "step_finished", note, Some(step_id))?;
        }
        match next {
            "cancelled" => {
                skip_pending(&tx, run_id, "Skipped after cancellation was requested.")?;
                record_event(
                    &tx,
                    run_id,
                    "cancelled",
                    "Collaboration stopped after the current step returned.",
                    None,
                )?;
            }
            "failed" => {
                skip_pending(&tx, run_id, "Skipped after a previous step failed.")?;
                record_event(
                    &tx,
                    run_id,
                    "failed",
                    "Collaboration stopped after a step failed.",
                    None,
                )?;
            }
            "paused" => record_event(
                &tx,
                run_id,
                "paused",
                "Step finished while paused; the next step waits for an explicit resume.",
                None,
            )?,
            "review" => record_event(
                &tx,
                run_id,
                "review",
                "All steps finished. Awaiting human review.",
                None,
            )?,
            _ => {}
        }
        commit_run(tx, run_id)
    }

    pub fn collaboration_cancel(&self, run_id: &str) -> Result<CollaborationRun> {
        self.collaboration_cancel_with_reason(run_id, None)
    }

    /// Cancellation is terminal: a cancelled run is never resumable. The reason is persisted
    /// so the team panel can explain why the run stopped.
    pub fn collaboration_cancel_with_reason(
        &self,
        run_id: &str,
        reason: Option<&str>,
    ) -> Result<CollaborationRun> {
        bounded_text(run_id, "runId", MAX_ID_BYTES, true)?;
        let reason = reason.unwrap_or_default();
        bounded_text(reason, "cancel reason", MAX_NOTE_BYTES, false)?;
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let (status, cancel_requested) = run_state(&tx, run_id)?;
        if status == "cancelled"
            || (cancel_requested && matches!(status.as_str(), "running" | "paused"))
        {
            return commit_run(tx, run_id);
        }
        if !matches!(status.as_str(), "running" | "paused" | "needs_attention") {
            return Err(CollaborationError::InvalidTransition);
        }
        let note = if reason.trim().is_empty() {
            "Cancellation requested by the operator."
        } else {
            reason
        };
        let step_running =
            current_step(&tx, run_id)?.is_some_and(|(_, status, _)| status == "running");
        if step_running {
            // The external step process cannot be killed safely; keep the state visible and
            // let the callback decide, while no further step is dispatched.
            let kept = if status == "paused" { "paused" } else { "" };
            set_state(&tx, run_id, "running", true)?;
            set_flag(&tx, run_id, kept)?;
            set_cancel_reason(&tx, run_id, note)?;
            record_event(
                &tx,
                run_id,
                "cancel_requested",
                "The current step may continue. Later steps will be skipped.",
                None,
            )?;
        } else {
            set_state(&tx, run_id, "cancelled", true)?;
            set_flag(&tx, run_id, "")?;
            set_cancel_reason(&tx, run_id, note)?;
            record_event(&tx, run_id, "cancel_requested", note, None)?;
            skip_pending(&tx, run_id, "Skipped after cancellation was requested.")?;
            record_event(
                &tx,
                run_id,
                "cancelled",
                "Collaboration stopped before starting another step.",
                None,
            )?;
        }
        commit_run(tx, run_id)
    }

    /// Stops dispatching new steps after the current one. Completed outputs are kept as-is.
    pub fn collaboration_pause(
        &self,
        run_id: &str,
        reason: Option<&str>,
    ) -> Result<CollaborationRun> {
        bounded_text(run_id, "runId", MAX_ID_BYTES, true)?;
        let reason = reason.unwrap_or_default();
        bounded_text(reason, "pause reason", MAX_NOTE_BYTES, false)?;
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let (status, cancel_requested) = run_state(&tx, run_id)?;
        if status == "paused" {
            return commit_run(tx, run_id);
        }
        if status != "running" || cancel_requested {
            return Err(CollaborationError::InvalidTransition);
        }
        set_flag(&tx, run_id, "paused")?;
        let note = if reason.trim().is_empty() {
            "Paused by the operator; no further step is dispatched until resumed."
        } else {
            reason
        };
        record_event(&tx, run_id, "paused", note, None)?;
        commit_run(tx, run_id)
    }

    /// Continues from the persisted snapshot. Completed steps and their outputs are never reset.
    /// A step that is still in flight blocks resuming instead of being re-dispatched.
    pub fn collaboration_resume(&self, run_id: &str) -> Result<CollaborationRun> {
        bounded_text(run_id, "runId", MAX_ID_BYTES, true)?;
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let (status, cancel_requested) = run_state(&tx, run_id)?;
        if status == "running" && !cancel_requested {
            return commit_run(tx, run_id);
        }
        if status != "paused" || cancel_requested {
            return Err(CollaborationError::InvalidTransition);
        }
        if current_step(&tx, run_id)?.is_some_and(|(_, step, _)| step == "running") {
            return Err(CollaborationError::Busy);
        }
        set_flag(&tx, run_id, "")?;
        record_event(
            &tx,
            run_id,
            "resumed",
            "Resumed from the persisted snapshot; completed steps stay frozen.",
            None,
        )?;
        commit_run(tx, run_id)
    }

    pub fn collaboration_review(
        &self,
        run_id: &str,
        accept: bool,
        note: Option<&str>,
    ) -> Result<CollaborationRun> {
        bounded_text(run_id, "runId", MAX_ID_BYTES, true)?;
        let note = note.unwrap_or_default();
        bounded_text(note, "review note", MAX_NOTE_BYTES, !accept)?;
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let (status, cancel_requested) = run_state(&tx, run_id)?;
        if status != "review" {
            return Err(CollaborationError::InvalidTransition);
        }
        let next = if accept { "done" } else { "rejected" };
        let note = if note.trim().is_empty() {
            "Collaboration accepted."
        } else {
            note
        };
        set_state(&tx, run_id, next, cancel_requested)?;
        record_event(&tx, run_id, next, note, None)?;
        commit_run(tx, run_id)
    }

    /// Call once at gateway startup, after acquiring the exclusive home lock.
    ///
    /// A run that survived a restart never reports success on its own. With no executor
    /// attached it becomes visibly paused (resumable, completed outputs kept). When a step was
    /// in flight the delivery outcome is unknown, so that step is parked as failed and the run
    /// becomes needs_attention instead of being re-executed.
    pub fn collaboration_recover_interrupted(&self) -> Result<usize> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let ids: Vec<String> = tx
            .prepare(
                "SELECT id FROM collaboration_runs WHERE status IN ('running','paused') ORDER BY rowid",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut changed = 0usize;
        for id in &ids {
            let (status, cancel_requested) = run_state(&tx, id)?;
            let running_step = current_step(&tx, id)?.filter(|(_, step, _)| step == "running");
            if let Some((step_id, _, _)) = &running_step {
                tx.execute(
                    "UPDATE collaboration_steps SET status='failed',error=?3 WHERE run_id=?1 AND id=?2",
                    params![id, step_id, UNKNOWN_DELIVERY],
                )?;
                set_flag(&tx, id, "needs_attention")?;
                record_event(
                    &tx,
                    id,
                    "needs_attention",
                    UNKNOWN_DELIVERY,
                    Some(step_id.as_str()),
                )?;
                changed += 1;
                continue;
            }
            if cancel_requested {
                set_state(&tx, id, "cancelled", true)?;
                set_flag(&tx, id, "")?;
                skip_pending(&tx, id, "Skipped after cancellation was requested.")?;
                record_event(
                    &tx,
                    id,
                    "cancelled",
                    "Collaboration stopped before restarting another step.",
                    None,
                )?;
                changed += 1;
                continue;
            }
            if status == "running" {
                set_flag(&tx, id, "paused")?;
                record_event(&tx, id, "paused", INTERRUPTED_PAUSED, None)?;
                changed += 1;
            }
        }
        tx.commit()?;
        Ok(changed)
    }
}

#[cfg(test)]
#[path = "collaboration_tests.rs"]
mod tests;
