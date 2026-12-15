//! Durable conversation turns and append-only replay. Socket lifetime is not run lifetime.
use crate::{Message, Store, insert_message, now};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};

pub(crate) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(r#"
CREATE TABLE IF NOT EXISTS chat_runs (
 id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 agent TEXT NOT NULL, status TEXT NOT NULL, error TEXT, request_id TEXT, fingerprint TEXT NOT NULL,
 user_message_id TEXT NOT NULL, assistant_message_id TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_one_active ON chat_runs(conversation_id) WHERE status='running';
CREATE UNIQUE INDEX IF NOT EXISTS chat_request ON chat_runs(conversation_id,request_id) WHERE request_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS chat_events (
 conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 seq INTEGER NOT NULL, run_id TEXT NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
 agent TEXT NOT NULL, event_json TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(conversation_id,seq)
);
CREATE TABLE IF NOT EXISTS chat_sessions (
 conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 scope TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY(conversation_id,scope)
);
CREATE TABLE IF NOT EXISTS chat_run_scopes (
 run_id TEXT PRIMARY KEY REFERENCES chat_runs(id) ON DELETE CASCADE, scope TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_runs_by_scope ON chat_run_scopes(scope);
"#)
}

#[derive(Debug)]
pub enum ChatError {
    Database(rusqlite::Error),
    NotFound,
    Busy(String),
    RequestConflict,
    NotRunning,
    NotCurrent,
    AlreadyTerminal(String),
    MissingSession,
    InvalidCursor,
}
impl From<rusqlite::Error> for ChatError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Database(e)
    }
}
impl std::fmt::Display for ChatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(e) => write!(f, "chat persistence: {e}"),
            Self::NotFound => write!(f, "conversation not found"),
            Self::Busy(id) => write!(f, "conversation already running: {id}"),
            Self::RequestConflict => write!(f, "requestId already used with different input"),
            Self::NotRunning => write!(f, "turn is no longer running"),
            Self::NotCurrent => write!(f, "cancel target does not match the current run"),
            Self::AlreadyTerminal(status) => write!(f, "turn is already terminal: {status}"),
            Self::MissingSession => write!(
                f,
                "cannot continue: the previous turn returned no resumable native session ID; start a new conversation"
            ),
            Self::InvalidCursor => write!(f, "afterSeq exceeds the conversation event sequence"),
        }
    }
}
impl std::error::Error for ChatError {}

#[derive(Debug, Clone, Serialize)]
pub struct ChatRun {
    pub id: String,
    pub conversation_id: String,
    pub agent: String,
    pub status: String,
    pub error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatEvent {
    pub conversation_id: String,
    pub run_id: String,
    pub seq: i64,
    pub agent: String,
    pub event: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub squad_id: Option<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatPage {
    pub events: Vec<ChatEvent>,
    pub next_seq: i64,
    pub has_more: bool,
    pub run: Option<ChatRun>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_messages: Option<Vec<Message>>,
}
pub struct ChatClaim {
    pub run: ChatRun,
    pub duplicate: bool,
    pub first_seq: i64,
}

fn run_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatRun> {
    Ok(ChatRun {
        id: row.get(0)?,
        conversation_id: row.get(1)?,
        agent: row.get(2)?,
        status: row.get(3)?,
        error: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}
const RUN_SELECT: &str =
    "SELECT id,conversation_id,agent,status,error,created_at,updated_at FROM chat_runs";
fn append(conn: &Connection, run: &ChatRun, event: Value) -> rusqlite::Result<ChatEvent> {
    let seq: i64 = conn.query_row(
        "SELECT COALESCE(MAX(seq),0)+1 FROM chat_events WHERE conversation_id=?1",
        [&run.conversation_id],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO chat_events VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            run.conversation_id,
            seq,
            run.id,
            run.agent,
            event.to_string(),
            now()
        ],
    )?;
    let task_id = event
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let squad_id = event
        .get("squadId")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(ChatEvent {
        conversation_id: run.conversation_id.clone(),
        run_id: run.id.clone(),
        seq,
        agent: run.agent.clone(),
        event,
        task_id,
        squad_id,
    })
}

impl Store {
    /// Atomic acceptance: retry lookup precedes the busy check; no duplicate user messages.
    pub fn chat_begin(
        &self,
        cid: &str,
        prompt: &str,
        request_id: Option<&str>,
        fingerprint: &str,
    ) -> Result<ChatClaim, ChatError> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let conversation = self.get_conversation(cid)?.ok_or(ChatError::NotFound)?;
        if let Some(key) = request_id {
            let existing = tx
                .query_row(
                    &format!("{RUN_SELECT} WHERE conversation_id=?1 AND request_id=?2"),
                    params![cid, key],
                    run_from,
                )
                .optional()?;
            if let Some(run) = existing {
                let old: String = tx.query_row(
                    "SELECT fingerprint FROM chat_runs WHERE id=?1",
                    [&run.id],
                    |r| r.get(0),
                )?;
                if old != fingerprint {
                    return Err(ChatError::RequestConflict);
                }
                let first_seq = tx.query_row(
                    "SELECT MIN(seq) FROM chat_events WHERE run_id=?1",
                    [&run.id],
                    |r| r.get(0),
                )?;
                return Ok(ChatClaim {
                    run,
                    duplicate: true,
                    first_seq,
                });
            }
        }
        let busy: Option<String> = tx
            .query_row(
                "SELECT id FROM chat_runs WHERE conversation_id=?1 AND status='running'",
                [cid],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = busy {
            return Err(ChatError::Busy(id));
        }
        let t = now();
        let run = ChatRun {
            id: uuid::Uuid::new_v4().to_string(),
            conversation_id: cid.into(),
            agent: conversation.agent.unwrap_or_else(|| "claude".into()),
            status: "running".into(),
            error: None,
            created_at: t,
            updated_at: t,
        };
        let message = insert_message(&tx, cid, "user", prompt, None)?;
        tx.execute("INSERT INTO chat_runs (id,conversation_id,agent,status,request_id,fingerprint,user_message_id,created_at,updated_at) VALUES (?1,?2,?3,'running',?4,?5,?6,?7,?7)", params![run.id,cid,run.agent,request_id,fingerprint,message.id,t])?;
        let event = append(
            &tx,
            &run,
            json!({"type":"user","text":prompt,"message":message}),
        )?;
        tx.commit()?;
        Ok(ChatClaim {
            run,
            duplicate: false,
            first_seq: event.seq,
        })
    }

    /// Read a run's persisted state without changing it.
    pub fn chat_run(&self, run_id: &str) -> Result<Option<ChatRun>, ChatError> {
        Ok(self
            .conn
            .query_row(&format!("{RUN_SELECT} WHERE id=?1"), [run_id], run_from)
            .optional()?)
    }

    /// Atomically cancel a running run. Optional identifiers fence stale UI requests.
    /// Repeating cancellation of the same cancelled run is idempotent.
    pub fn chat_cancel(
        &self,
        run_id: &str,
        request_id: Option<&str>,
        conversation_id: Option<&str>,
    ) -> Result<ChatRun, ChatError> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let run = tx
            .query_row(&format!("{RUN_SELECT} WHERE id=?1"), [run_id], run_from)
            .optional()?
            .ok_or(ChatError::NotFound)?;
        let stored_request: Option<String> = tx.query_row(
            "SELECT request_id FROM chat_runs WHERE id=?1",
            [run_id],
            |row| row.get(0),
        )?;
        if request_id.is_some_and(|id| stored_request.as_deref() != Some(id))
            || conversation_id.is_some_and(|id| run.conversation_id != id)
        {
            return Err(ChatError::NotCurrent);
        }
        if run.status == "cancelled" {
            tx.commit()?;
            return Ok(run);
        }
        if run.status != "running" {
            return Err(ChatError::AlreadyTerminal(run.status));
        }
        let changed = tx.execute(
            "UPDATE chat_runs SET status='cancelled',error='cancelled by user',updated_at=?1 WHERE id=?2 AND status='running'",
            params![now(), run_id],
        )?;
        if changed != 1 {
            return Err(ChatError::AlreadyTerminal(run.status));
        }
        append(
            &tx,
            &run,
            json!({
                "type": "cancelled",
                "status": "cancelled",
                "text": "cancelled by user",
                "error": "cancelled by user",
                "code": -1,
                "parseErrors": 0
            }),
        )?;
        let cancelled = tx.query_row(&format!("{RUN_SELECT} WHERE id=?1"), [run_id], run_from)?;
        tx.commit()?;
        Ok(cancelled)
    }

    pub fn chat_append(&self, run_id: &str, event: Value) -> Result<ChatEvent, ChatError> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let run = tx
            .query_row(&format!("{RUN_SELECT} WHERE id=?1"), [run_id], run_from)
            .optional()?
            .ok_or(ChatError::NotFound)?;
        if run.status != "running" {
            return Err(ChatError::NotRunning);
        }
        let event = append(&tx, &run, event)?;
        tx.commit()?;
        Ok(event)
    }

    /// The assistant message, terminal event and terminal run state commit together.
    pub fn chat_finish(
        &self,
        run_id: &str,
        text: &str,
        error: Option<&str>,
        code: i32,
        parse_errors: usize,
    ) -> Result<ChatEvent, ChatError> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let run = tx
            .query_row(&format!("{RUN_SELECT} WHERE id=?1"), [run_id], run_from)
            .optional()?
            .ok_or(ChatError::NotFound)?;
        if run.status != "running" {
            return Err(ChatError::NotRunning);
        }
        let message = if text.is_empty() {
            None
        } else {
            Some(insert_message(
                &tx,
                &run.conversation_id,
                "assistant",
                text,
                Some(&run.agent),
            )?)
        };
        let status = if error.is_some() {
            "failed"
        } else {
            "completed"
        };
        tx.execute("UPDATE chat_runs SET status=?1,error=?2,assistant_message_id=?3,updated_at=?4 WHERE id=?5", params![status,error,message.as_ref().map(|m| &m.id),now(),run_id])?;
        let event = append(
            &tx,
            &run,
            json!({"type":if error.is_some(){"error"}else{"completed"},"status":status,"text":text,"message":message,"error":error,"code":code,"parseErrors":parse_errors}),
        )?;
        tx.commit()?;
        Ok(event)
    }

    pub fn chat_history(&self, cid: &str, after: i64, limit: usize) -> Result<ChatPage, ChatError> {
        self.chat_read(cid, after, limit, true)
    }

    /// Watch delivery does not re-read legacy messages on idle conversations.
    pub fn chat_poll(&self, cid: &str, after: i64, limit: usize) -> Result<ChatPage, ChatError> {
        self.chat_read(cid, after, limit, false)
    }

    fn chat_read(
        &self,
        cid: &str,
        after: i64,
        limit: usize,
        include_legacy: bool,
    ) -> Result<ChatPage, ChatError> {
        if self.get_conversation(cid)?.is_none() {
            return Err(ChatError::NotFound);
        }
        let latest: i64 = self.conn.query_row(
            "SELECT COALESCE(MAX(seq),0) FROM chat_events WHERE conversation_id=?1",
            [cid],
            |r| r.get(0),
        )?;
        if after > latest {
            return Err(ChatError::InvalidCursor);
        }
        let limit = limit.clamp(1, 500);
        let mut stmt = self.conn.prepare("SELECT seq,run_id,agent,event_json FROM chat_events WHERE conversation_id=?1 AND seq>?2 ORDER BY seq LIMIT ?3")?;
        let rows = stmt.query_map(params![cid, after.max(0), (limit + 1) as i64], |r| {
            let raw: String = r.get(3)?;
            let event: Value = serde_json::from_str(&raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    3,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
            let task_id = event
                .get("taskId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let squad_id = event
                .get("squadId")
                .and_then(Value::as_str)
                .map(str::to_string);
            Ok(ChatEvent {
                conversation_id: cid.into(),
                seq: r.get(0)?,
                run_id: r.get(1)?,
                agent: r.get(2)?,
                event,
                task_id,
                squad_id,
            })
        })?;
        let mut events = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        let has_more = events.len() > limit;
        events.truncate(limit);
        let next_seq = events.last().map(|e| e.seq).unwrap_or(after.max(0));
        let run = self
            .conn
            .query_row(
                &format!("{RUN_SELECT} WHERE conversation_id=?1 ORDER BY rowid DESC LIMIT 1"),
                [cid],
                run_from,
            )
            .optional()?;
        let legacy_messages = if after == 0 && include_legacy {
            let mut stmt = self.conn.prepare("SELECT id,conversation_id,role,text,agent,created_at FROM messages WHERE conversation_id=?1 AND id NOT IN (SELECT user_message_id FROM chat_runs WHERE conversation_id=?1 UNION SELECT assistant_message_id FROM chat_runs WHERE conversation_id=?1 AND assistant_message_id IS NOT NULL) ORDER BY rowid")?;
            Some(
                stmt.query_map([cid], |r| {
                    Ok(Message {
                        id: r.get(0)?,
                        conversation_id: r.get(1)?,
                        role: r.get(2)?,
                        text: r.get(3)?,
                        agent: r.get(4)?,
                        created_at: r.get(5)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?,
            )
        } else {
            None
        };
        Ok(ChatPage {
            events,
            next_seq,
            has_more,
            run,
            legacy_messages,
        })
    }

    /// Mark the exact launch scope and reject an implicit fresh context after a
    /// successful prior run whose adapter never provided a native session ID.
    pub fn chat_prepare_scope(
        &self,
        cid: &str,
        run_id: &str,
        scope: &str,
    ) -> Result<Option<String>, ChatError> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let session = self.chat_session(cid, scope)?;
        let prior: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM chat_runs r JOIN chat_run_scopes s ON r.id=s.run_id WHERE r.conversation_id=?1 AND s.scope=?2 AND r.id<>?3 AND r.status='completed')",params![cid,scope,run_id],|r|r.get(0))?;
        if prior && session.is_none() {
            return Err(ChatError::MissingSession);
        }
        tx.execute(
            "INSERT INTO chat_run_scopes VALUES (?1,?2)",
            params![run_id, scope],
        )?;
        tx.commit()?;
        Ok(session)
    }

    /// Selects a conversation's active native-context generation. Returning to
    /// an older provider after another binding creates a fresh generation rather
    /// than resuming stale context that skipped intervening transcript turns.
    pub fn chat_prepare_context_scope(
        &self,
        cid: &str,
        run_id: &str,
        logical_scope: &str,
    ) -> Result<(Option<String>, String), ChatError> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let existing: Option<(String, String)> = tx.query_row(
            "SELECT logical_scope,context_scope FROM chat_context_epochs WHERE conversation_id=?1",
            [cid],
            |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional()?;
        let context_scope = match existing {
            Some((current, context)) if current == logical_scope => context,
            _ => {
                let context = format!("{logical_scope}:{}", uuid::Uuid::new_v4());
                tx.execute(
                    "INSERT INTO chat_context_epochs(conversation_id,logical_scope,context_scope)
                    VALUES(?1,?2,?3) ON CONFLICT(conversation_id) DO UPDATE SET
                    logical_scope=excluded.logical_scope,context_scope=excluded.context_scope",
                    params![cid, logical_scope, context],
                )?;
                context
            }
        };
        tx.commit()?;
        let session = self.chat_prepare_scope(cid, run_id, &context_scope)?;
        Ok((session, context_scope))
    }

    pub fn chat_session(&self, cid: &str, scope: &str) -> rusqlite::Result<Option<String>> {
        self.conn
            .query_row(
                "SELECT session_id FROM chat_sessions WHERE conversation_id=?1 AND scope=?2",
                params![cid, scope],
                |r| r.get(0),
            )
            .optional()
    }
    pub fn chat_save_session(&self, cid: &str, scope: &str, session: &str) -> rusqlite::Result<()> {
        self.conn.execute("INSERT INTO chat_sessions VALUES (?1,?2,?3) ON CONFLICT(conversation_id,scope) DO UPDATE SET session_id=excluded.session_id",params![cid,scope,session])?;
        Ok(())
    }
    /// Called once by the gateway owner on startup, NOT by every Store::open.
    /// We cannot recover a CLI process across core restart yet; never pretend it completed.
    pub fn chat_recover_interrupted(&self) -> Result<usize, ChatError> {
        let mut stmt = self
            .conn
            .prepare("SELECT id FROM chat_runs WHERE status='running'")?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in &ids {
            self.chat_finish(
                id,
                "",
                Some("gateway restarted; turn interrupted (process recovery is not supported)"),
                -1,
                0,
            )?;
        }
        Ok(ids.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn acceptance_is_atomic_busy_and_retry_safe() {
        let s = Store::open_memory().unwrap();
        let c = s.create_conversation("t", None).unwrap();
        let a = s.chat_begin(&c.id, "hi", Some("key"), "hash").unwrap();
        assert!(!a.duplicate);
        assert!(
            s.chat_begin(&c.id, "hi", Some("key"), "hash")
                .unwrap()
                .duplicate
        );
        assert!(matches!(
            s.chat_begin(&c.id, "changed", Some("key"), "new"),
            Err(ChatError::RequestConflict)
        ));
        assert!(matches!(
            s.chat_begin(&c.id, "other", None, "x"),
            Err(ChatError::Busy(_))
        ));
        assert_eq!(s.list_messages(&c.id).unwrap().len(), 1);
        s.chat_finish(&a.run.id, "answer", None, 0, 0).unwrap();
        assert!(
            s.chat_begin(&c.id, "hi", Some("key"), "hash")
                .unwrap()
                .duplicate
        );
        assert!(s.chat_begin(&c.id, "next", None, "next").is_ok());
    }
    #[test]
    fn bounded_replay_terminal_errors_and_legacy_no_duplicates() {
        let s = Store::open_memory().unwrap();
        let c = s.create_conversation("t", None).unwrap();
        s.append_message(&c.id, "assistant", "old").unwrap();
        let a = s.chat_begin(&c.id, "hi", None, "hash").unwrap();
        s.chat_append(&a.run.id, json!({"type":"text","delta":"part"}))
            .unwrap();
        s.chat_finish(&a.run.id, "part", Some("fixture failure"), 1, 2)
            .unwrap();
        let p = s.chat_history(&c.id, 0, 2).unwrap();
        assert!(p.has_more);
        assert_eq!(p.next_seq, 2);
        assert_eq!(p.legacy_messages.unwrap().len(), 1);
        let end = s.chat_history(&c.id, p.next_seq, 2).unwrap();
        assert!(!end.has_more);
        assert_eq!(end.events[0].seq, 3);
        assert_eq!(end.events[0].event["type"], "error");
        assert_eq!(end.run.unwrap().status, "failed");
        assert!(matches!(
            s.chat_append(&a.run.id, json!({})),
            Err(ChatError::NotRunning)
        ));
    }
    #[test]
    fn cancel_is_atomic_fenced_idempotent_and_rejects_late_writes() {
        let store = Store::open_memory().unwrap();
        let conversation = store.create_conversation("plain chat", None).unwrap();
        let claim = store
            .chat_begin(&conversation.id, "hello", Some("request-1"), "fp")
            .unwrap();
        assert!(matches!(
            store.chat_cancel(&claim.run.id, Some("wrong"), None),
            Err(ChatError::NotCurrent)
        ));
        assert!(matches!(
            store.chat_cancel(&claim.run.id, None, Some("wrong")),
            Err(ChatError::NotCurrent)
        ));
        assert_eq!(
            store
                .chat_history(&conversation.id, 0, 20)
                .unwrap()
                .run
                .unwrap()
                .status,
            "running"
        );
        let cancelled = store
            .chat_cancel(&claim.run.id, Some("request-1"), Some(&conversation.id))
            .unwrap();
        assert_eq!(cancelled.status, "cancelled");
        let history = store.chat_history(&conversation.id, 0, 20).unwrap();
        assert_eq!(history.run.as_ref().unwrap().status, "cancelled");
        assert_eq!(
            history.events.last().unwrap().event,
            json!({
                "type": "cancelled",
                "status": "cancelled",
                "text": "cancelled by user",
                "error": "cancelled by user",
                "code": -1,
                "parseErrors": 0
            })
        );
        let event_count = history.events.len();
        assert_eq!(
            store
                .chat_cancel(&claim.run.id, Some("request-1"), Some(&conversation.id))
                .unwrap()
                .status,
            "cancelled"
        );
        assert_eq!(
            store
                .chat_history(&conversation.id, 0, 20)
                .unwrap()
                .events
                .len(),
            event_count
        );
        assert!(matches!(
            store.chat_append(&claim.run.id, json!({"type":"late"})),
            Err(ChatError::NotRunning)
        ));
        assert!(matches!(
            store.chat_finish(&claim.run.id, "late", None, 0, 0),
            Err(ChatError::NotRunning)
        ));
        assert_eq!(store.list_messages(&conversation.id).unwrap().len(), 1);
        assert_eq!(
            store
                .chat_history(&conversation.id, 0, 20)
                .unwrap()
                .run
                .unwrap()
                .status,
            "cancelled"
        );
    }

    #[test]
    fn cancel_does_not_rewrite_completed_or_failed_runs() {
        let store = Store::open_memory().unwrap();
        let conversation = store.create_conversation("terminal", None).unwrap();
        let success = store.chat_begin(&conversation.id, "ok", None, "1").unwrap();
        store
            .chat_finish(&success.run.id, "done", None, 0, 0)
            .unwrap();
        assert!(matches!(
            store.chat_cancel(&success.run.id, None, None),
            Err(ChatError::AlreadyTerminal(status)) if status == "completed"
        ));
        let failure = store
            .chat_begin(&conversation.id, "fail", None, "2")
            .unwrap();
        store
            .chat_finish(&failure.run.id, "", Some("failure"), 1, 0)
            .unwrap();
        assert!(matches!(
            store.chat_cancel(&failure.run.id, None, None),
            Err(ChatError::AlreadyTerminal(status)) if status == "failed"
        ));
    }

    #[test]
    fn context_scope_resumes_same_binding_but_a_b_a_starts_fresh_contexts() {
        let store = Store::open_memory().unwrap();
        let conversation = store
            .create_conversation("route switch", Some("claude"))
            .unwrap();
        let first = store
            .chat_begin(&conversation.id, "turn A1", None, "a1")
            .unwrap();
        let (session, scope_a1) = store
            .chat_prepare_context_scope(&conversation.id, &first.run.id, "route-A")
            .unwrap();
        assert!(session.is_none());
        store
            .chat_save_session(&conversation.id, &scope_a1, "native-A1")
            .unwrap();
        store.chat_finish(&first.run.id, "A1", None, 0, 0).unwrap();

        let second = store
            .chat_begin(&conversation.id, "turn B", None, "b")
            .unwrap();
        let (session, scope_b) = store
            .chat_prepare_context_scope(&conversation.id, &second.run.id, "route-B")
            .unwrap();
        assert!(session.is_none());
        store
            .chat_save_session(&conversation.id, &scope_b, "native-B")
            .unwrap();
        store.chat_finish(&second.run.id, "B", None, 0, 0).unwrap();

        let third = store
            .chat_begin(&conversation.id, "turn A2", None, "a2")
            .unwrap();
        let (session, scope_a2) = store
            .chat_prepare_context_scope(&conversation.id, &third.run.id, "route-A")
            .unwrap();
        assert!(session.is_none());
        assert_ne!(scope_a1, scope_a2);
        store
            .chat_save_session(&conversation.id, &scope_a2, "native-A2")
            .unwrap();
        store.chat_finish(&third.run.id, "A2", None, 0, 0).unwrap();

        let fourth = store
            .chat_begin(&conversation.id, "turn A3", None, "a3")
            .unwrap();
        let (session, scope_a3) = store
            .chat_prepare_context_scope(&conversation.id, &fourth.run.id, "route-A")
            .unwrap();
        assert_eq!(session.as_deref(), Some("native-A2"));
        assert_eq!(scope_a2, scope_a3);
    }

    #[test]
    fn missing_native_session_never_silently_restarts_context() {
        let s = Store::open_memory().unwrap();
        let c = s.create_conversation("t", Some("gemini")).unwrap();
        let first = s.chat_begin(&c.id, "hi", None, "a").unwrap();
        assert_eq!(
            s.chat_prepare_scope(&c.id, &first.run.id, "one-shot")
                .unwrap(),
            None
        );
        s.chat_finish(&first.run.id, "answer", None, 0, 0).unwrap();
        let second = s.chat_begin(&c.id, "remember", None, "b").unwrap();
        assert!(matches!(
            s.chat_prepare_scope(&c.id, &second.run.id, "one-shot"),
            Err(ChatError::MissingSession)
        ));
        assert!(matches!(
            s.chat_history(&c.id, 999, 100),
            Err(ChatError::InvalidCursor)
        ));
        assert!(
            s.chat_poll(&c.id, 0, 100)
                .unwrap()
                .legacy_messages
                .is_none()
        );
    }

    #[test]
    fn scoped_sessions_and_restart_recovery() {
        let s = Store::open_memory().unwrap();
        let c = s.create_conversation("t", None).unwrap();
        s.chat_save_session(&c.id, "scope1", "session1").unwrap();
        assert_eq!(
            s.chat_session(&c.id, "scope1").unwrap().as_deref(),
            Some("session1")
        );
        assert_eq!(s.chat_session(&c.id, "scope2").unwrap(), None);
        s.chat_begin(&c.id, "hi", None, "h").unwrap();
        assert_eq!(s.chat_recover_interrupted().unwrap(), 1);
        assert_eq!(s.chat_recover_interrupted().unwrap(), 0);
        assert_eq!(
            s.chat_history(&c.id, 0, 100).unwrap().events[1].event["type"],
            "error"
        );
    }
}
