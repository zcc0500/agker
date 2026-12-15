//! SQLite persistence. One connection per process; short synchronous calls, nothing heavy here.
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;

pub mod backend;
pub mod collaboration;
pub mod conversation;
mod conversation_config;
pub mod model_routing;
mod projects;
pub mod search;
pub mod skill_config;
pub mod task_conversations;
pub mod task_workflow;
pub use collaboration::{
    CollaborationError, CollaborationEvent, CollaborationRun, CollaborationStart,
    CollaborationStep, CollaborationStepInput,
};
pub use conversation_config::ProjectReferenceError;
pub use skill_config::{SkillConfig, SkillError};
pub use task_conversations::TaskConversationLink;
pub use task_workflow::{TaskDetails, TaskEdit, TaskEvent, TaskRun, TaskWorkflowError};

pub const MIGRATIONS: &str = r#"
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  agent TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  agent TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  agent TEXT,
  parent_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS squads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS squad_members (
  squad_id TEXT NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (squad_id, agent)
);
CREATE INDEX IF NOT EXISTS squad_members_by_squad ON squad_members(squad_id, position);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_configuration (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id)
);
CREATE INDEX IF NOT EXISTS conversation_configuration_by_project ON conversation_configuration(project_id);
"#;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub agent: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Task {
    pub id: String,
    pub title: String,
    pub status: String,
    pub agent: Option<String>,
    pub parent_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Message {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub text: String,
    pub agent: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Squad {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub members: Vec<String>,
    pub project_id: Option<String>,
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Adds a column when an older database predates it. Every startup replays the schema, so this
/// must be a no-op on the second run.
fn ensure_column(conn: &Connection, table: &str, column: &str, decl: &str) -> rusqlite::Result<()> {
    let present = {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let mut rows = stmt.query([])?;
        let mut present = false;
        while let Some(row) = rows.next()? {
            let name: String = row.get(1)?;
            if name == column {
                present = true;
                break;
            }
        }
        present
    };
    if !present {
        conn.execute(
            &format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"),
            [],
        )?;
    }
    Ok(())
}

pub struct Store {
    conn: Connection,
}

impl Store {
    pub fn open(path: &str) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(MIGRATIONS)?;
        ensure_column(&conn, "messages", "agent", "TEXT")?;
        ensure_column(&conn, "tasks", "parent_id", "TEXT")?;
        ensure_column(
            &conn,
            "squads",
            "project_id",
            "TEXT REFERENCES projects(id)",
        )?;
        // The index lives outside MIGRATIONS because an old tasks table has no parent_id column
        // until ensure_column runs.
        conn.execute_batch("CREATE INDEX IF NOT EXISTS tasks_by_parent ON tasks(parent_id);")?;
        task_workflow::migrate(&conn)?;
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
        collaboration::migrate(&tx)?;
        conversation::migrate(&tx)?;
        task_conversations::migrate(&tx)?;
        ensure_column(
            &tx,
            "conversations",
            "archived",
            "INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))",
        )?;
        search::migrate(&tx)?;
        tx.commit()?;
        model_routing::model_routing_init(&conn)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS chat_context_epochs (
            conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
            logical_scope TEXT NOT NULL, context_scope TEXT NOT NULL
        );",
        )?;
        Ok(Self { conn })
    }

    pub fn open_memory() -> rusqlite::Result<Self> {
        Self::open(":memory:")
    }

    pub fn create_conversation(
        &self,
        title: &str,
        agent: Option<&str>,
    ) -> rusqlite::Result<Conversation> {
        let id = uuid::Uuid::new_v4().to_string();
        let t = now();
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("INSERT INTO conversations (id,title,agent,created_at,updated_at) VALUES (?1,?2,?3,?4,?4)", params![id, title, agent, t])?;
        search::index_document(&tx, &id, &format!("title:{id}"), title)?;
        tx.commit()?;
        Ok(Conversation {
            id,
            title: title.to_string(),
            agent: agent.map(str::to_string),
            created_at: t,
            updated_at: t,
            archived: false,
        })
    }

    pub fn get_conversation(&self, id: &str) -> rusqlite::Result<Option<Conversation>> {
        self.conn.query_row("SELECT id,title,agent,created_at,updated_at,archived FROM conversations WHERE id=?1", [id], backend::conversation_from).optional()
    }

    pub fn list_conversations(&self) -> rusqlite::Result<Vec<Conversation>> {
        let mut stmt = self.conn.prepare("SELECT id,title,agent,created_at,updated_at,archived FROM conversations ORDER BY updated_at DESC,id")?;
        let rows = stmt.query_map([], backend::conversation_from)?;
        rows.collect()
    }

    pub fn create_task(&self, title: &str, agent: Option<&str>) -> rusqlite::Result<Task> {
        self.create_task_with_parent(title, agent, None)
    }

    pub fn create_task_with_parent(
        &self,
        title: &str,
        agent: Option<&str>,
        parent_id: Option<&str>,
    ) -> rusqlite::Result<Task> {
        self.create_task_detailed(
            &TaskEdit {
                title: title.to_string(),
                description: String::new(),
                agent: agent.map(str::to_string),
                project_id: None,
            },
            parent_id,
            &[],
        )
        .map(|details| details.task)
        .map_err(task_workflow::legacy_error)
    }

    pub fn get_task(&self, id: &str) -> rusqlite::Result<Option<Task>> {
        let mut stmt = self.conn.prepare(
            "SELECT id,title,status,agent,parent_id,created_at,updated_at FROM tasks WHERE id=?1",
        )?;
        let mut rows = stmt.query_map([id], |r| {
            Ok(Task {
                id: r.get(0)?,
                title: r.get(1)?,
                status: r.get(2)?,
                agent: r.get(3)?,
                parent_id: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })?;
        rows.next().transpose()
    }

    pub fn list_tasks(&self) -> rusqlite::Result<Vec<Task>> {
        let mut stmt = self.conn.prepare("SELECT id,title,status,agent,parent_id,created_at,updated_at FROM tasks ORDER BY updated_at DESC")?;
        let rows = stmt.query_map([], |r| {
            Ok(Task {
                id: r.get(0)?,
                title: r.get(1)?,
                status: r.get(2)?,
                agent: r.get(3)?,
                parent_id: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })?;
        rows.collect()
    }

    pub fn children_of(&self, parent_id: &str) -> rusqlite::Result<Vec<Task>> {
        let mut stmt = self.conn.prepare("SELECT id,title,status,agent,parent_id,created_at,updated_at FROM tasks WHERE parent_id=?1 ORDER BY created_at")?;
        let rows = stmt.query_map([parent_id], |r| {
            Ok(Task {
                id: r.get(0)?,
                title: r.get(1)?,
                status: r.get(2)?,
                agent: r.get(3)?,
                parent_id: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })?;
        rows.collect()
    }

    /// Compatibility shim only. Status changes must use the audited task workflow methods.
    /// Returns false for a missing task and an error for any existing task, even a no-op write.
    pub fn set_task_status(&self, id: &str, _status: &str) -> rusqlite::Result<bool> {
        if self.get_task(id)?.is_none() {
            return Ok(false);
        }
        Err(task_workflow::legacy_error(
            TaskWorkflowError::InvalidInput(
                "tasks.setStatus is disabled; use plan/approval/run/review actions".into(),
            ),
        ))
    }

    pub fn append_message(
        &self,
        conversation_id: &str,
        role: &str,
        text: &str,
    ) -> rusqlite::Result<Message> {
        self.append_message_with_agent(conversation_id, role, text, None)
    }

    pub fn append_message_with_agent(
        &self,
        conversation_id: &str,
        role: &str,
        text: &str,
        agent: Option<&str>,
    ) -> rusqlite::Result<Message> {
        let tx = self.conn.unchecked_transaction()?;
        let message = insert_message(&tx, conversation_id, role, text, agent)?;
        tx.commit()?;
        Ok(message)
    }

    pub fn list_messages(&self, conversation_id: &str) -> rusqlite::Result<Vec<Message>> {
        let mut stmt = self.conn.prepare("SELECT id,conversation_id,role,text,agent,created_at FROM messages WHERE conversation_id=?1 ORDER BY created_at")?;
        let rows = stmt.query_map([conversation_id], |r| {
            Ok(Message {
                id: r.get(0)?,
                conversation_id: r.get(1)?,
                role: r.get(2)?,
                text: r.get(3)?,
                agent: r.get(4)?,
                created_at: r.get(5)?,
            })
        })?;
        rows.collect()
    }

    pub fn create_squad(&self, name: &str, agents: &[&str]) -> rusqlite::Result<Squad> {
        self.create_squad_for_project(name, agents, None)
    }

    pub fn create_squad_for_project(
        &self,
        name: &str,
        agents: &[&str],
        project_id: Option<&str>,
    ) -> rusqlite::Result<Squad> {
        let id = uuid::Uuid::new_v4().to_string();
        let t = now();
        let tx = self.conn.unchecked_transaction()?;
        if let Some(project_id) = project_id
            && self.get_project(project_id)?.is_none()
        {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        tx.execute(
            "INSERT INTO squads (id,name,created_at,project_id) VALUES (?1,?2,?3,?4)",
            params![id, name, t, project_id],
        )?;
        let mut members: Vec<String> = Vec::new();
        for agent in agents {
            let agent = agent.to_string();
            if members.contains(&agent) {
                continue;
            }
            tx.execute(
                "INSERT INTO squad_members (squad_id,agent,position) VALUES (?1,?2,?3)",
                params![id, agent, members.len() as i64],
            )?;
            members.push(agent);
        }
        tx.commit()?;
        Ok(Squad {
            id,
            name: name.to_string(),
            created_at: t,
            members,
            project_id: project_id.map(str::to_string),
        })
    }

    fn squad_members_from(&self, squad_id: &str) -> rusqlite::Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT agent FROM squad_members WHERE squad_id=?1 ORDER BY position")?;
        let rows = stmt.query_map([squad_id], |r| r.get::<_, String>(0))?;
        rows.collect()
    }

    pub fn squad_members(&self, squad_id: &str) -> rusqlite::Result<Vec<String>> {
        self.squad_members_from(squad_id)
    }

    pub fn set_squad_project(
        &self,
        squad_id: &str,
        project_id: &str,
        canonical_path: &str,
    ) -> Result<(), crate::CollaborationError> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1 AND path=?2)",
            params![project_id, canonical_path],
            |r| r.get(0),
        )?;
        if !exists {
            return Err(crate::CollaborationError::InvalidInput(
                "project must be registered at its canonical path".into(),
            ));
        }
        let changed = tx.execute(
            "UPDATE squads SET project_id=?2 WHERE id=?1",
            params![squad_id, project_id],
        )?;
        if changed == 0 {
            return Err(crate::CollaborationError::NotFound);
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_squad(&self, id: &str) -> rusqlite::Result<Option<Squad>> {
        let found = {
            let mut stmt = self
                .conn
                .prepare("SELECT id,name,created_at,project_id FROM squads WHERE id=?1")?;
            let mut rows = stmt.query_map([id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })?;
            rows.next().transpose()?
        };
        match found {
            Some((id, name, created_at, project_id)) => Ok(Some(Squad {
                members: self.squad_members_from(&id)?,
                id,
                name,
                created_at,
                project_id,
            })),
            None => Ok(None),
        }
    }

    /// Reads one settings value, if it was ever written.
    pub fn get_setting(&self, key: &str) -> rusqlite::Result<Option<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT value FROM settings WHERE key = ?1")?;
        let mut rows = stmt.query([key])?;
        match rows.next()? {
            Some(row) => Ok(Some(row.get(0)?)),
            None => Ok(None),
        }
    }

    /// Upsert so a partially configured provider can be corrected in place.
    pub fn set_setting(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        self.conn.execute(
            "INSERT INTO settings(key, value) VALUES(?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Save related settings atomically so a failure cannot leave a mixed provider.
    pub fn set_settings(&self, settings: &[(&str, &str)]) -> rusqlite::Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        for (key, value) in settings {
            tx.execute(
                "INSERT INTO settings(key, value) VALUES(?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )?;
        }
        tx.commit()
    }

    /// All provider keys, used at startup to decide whether the proxy can run.
    pub fn provider_settings(&self) -> rusqlite::Result<std::collections::HashMap<String, String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT key, value FROM settings WHERE key LIKE 'provider.%'")?;
        let mut rows = stmt.query([])?;
        let mut out = std::collections::HashMap::new();
        while let Some(row) = rows.next()? {
            out.insert(row.get(0)?, row.get(1)?);
        }
        Ok(out)
    }

    pub fn list_squads(&self) -> rusqlite::Result<Vec<Squad>> {
        let raw = {
            let mut stmt = self.conn.prepare(
                "SELECT id,name,created_at,project_id FROM squads ORDER BY created_at DESC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut squads = Vec::with_capacity(raw.len());
        for (id, name, created_at, project_id) in raw {
            squads.push(Squad {
                members: self.squad_members_from(&id)?,
                id,
                name,
                created_at,
                project_id,
            });
        }
        Ok(squads)
    }
}

// A single write path so index updates participate in both standalone appends and chat turns.
fn insert_message(
    tx: &Transaction<'_>,
    conversation_id: &str,
    role: &str,
    text: &str,
    agent: Option<&str>,
) -> rusqlite::Result<Message> {
    let id = uuid::Uuid::new_v4().to_string();
    let t = now();
    tx.execute("INSERT INTO messages (id,conversation_id,role,text,agent,created_at) VALUES (?1,?2,?3,?4,?5,?6)", params![id, conversation_id, role, text, agent, t])?;
    tx.execute(
        "UPDATE conversations SET updated_at=MAX(updated_at,?1) WHERE id=?2",
        params![t, conversation_id],
    )?;
    search::index_document(tx, conversation_id, &format!("message:{id}"), text)?;
    Ok(Message {
        id,
        conversation_id: conversation_id.to_string(),
        role: role.to_string(),
        text: text.to_string(),
        agent: agent.map(str::to_string),
        created_at: t,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_roundtrip() {
        let s = Store::open_memory().unwrap();
        let c = s.create_conversation("hello", Some("claude")).unwrap();
        let m = s.append_message(&c.id, "user", "hi").unwrap();
        assert_eq!(s.list_conversations().unwrap().len(), 1);
        let msgs = s.list_messages(&c.id).unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].text, "hi");
        assert_eq!(m.conversation_id, c.id);

        let t = s.create_task("do it", Some("claude")).unwrap();
        assert_eq!(s.list_tasks().unwrap().len(), 1);
        assert!(
            !s.set_task_status(&t.id, "running")
                .unwrap_err()
                .to_string()
                .is_empty()
        );
        assert_eq!(s.list_tasks().unwrap()[0].status, "pending");
    }

    #[test]
    fn squad_roundtrip() {
        let s = Store::open_memory().unwrap();
        let squad = s
            .create_squad("小队", &["claude", "codex", "claude"])
            .unwrap();
        assert_eq!(
            squad.members,
            vec!["claude", "codex"],
            "duplicates are dropped"
        );

        let listed = s.list_squads().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "小队");
        assert_eq!(listed[0].members, vec!["claude", "codex"]);

        let fetched = s.get_squad(&squad.id).unwrap().expect("squad exists");
        assert_eq!(fetched.members, vec!["claude", "codex"]);
        assert_eq!(s.squad_members(&squad.id).unwrap(), vec!["claude", "codex"]);
        assert!(s.get_squad("missing").unwrap().is_none());
    }

    #[test]
    fn task_parent_relation() {
        let s = Store::open_memory().unwrap();
        let parent = s.create_task("父任务", Some("claude")).unwrap();
        let child = s
            .create_task_with_parent("子任务", None, Some(&parent.id))
            .unwrap();
        assert_eq!(child.parent_id.as_deref(), Some(parent.id.as_str()));
        assert!(parent.parent_id.is_none());

        let children = s.children_of(&parent.id).unwrap();
        assert_eq!(children.len(), 1);
        assert_eq!(children[0].id, child.id);
        assert!(s.children_of(&child.id).unwrap().is_empty());
    }

    #[test]
    fn message_agent_is_persisted() {
        let s = Store::open_memory().unwrap();
        let c = s.create_conversation("团队会话", Some("claude")).unwrap();
        let m = s
            .append_message_with_agent(&c.id, "assistant", "收到", Some("claude"))
            .unwrap();
        assert_eq!(m.agent.as_deref(), Some("claude"));

        let stored = s.list_messages(&c.id).unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].agent.as_deref(), Some("claude"));
        assert_eq!(stored[0].role, "assistant");
    }

    #[test]
    fn settings_round_trip_and_upsert() {
        let s = Store::open_memory().unwrap();
        assert_eq!(s.get_setting("provider.base_url").unwrap(), None);
        s.set_setting("provider.base_url", "https://a.example/v1")
            .unwrap();
        assert_eq!(
            s.get_setting("provider.base_url").unwrap().as_deref(),
            Some("https://a.example/v1")
        );
        s.set_setting("provider.base_url", "https://b.example/v1")
            .unwrap();
        assert_eq!(
            s.get_setting("provider.base_url").unwrap().as_deref(),
            Some("https://b.example/v1")
        );
        s.set_setting("provider.api_key", "sk-test").unwrap();
        let provider = s.provider_settings().unwrap();
        assert_eq!(
            provider.get("provider.base_url").map(String::as_str),
            Some("https://b.example/v1")
        );
        assert_eq!(
            provider.get("provider.api_key").map(String::as_str),
            Some("sk-test")
        );
        assert!(!provider.contains_key("unrelated"));
        s.set_setting("unrelated", "x").unwrap();
        assert!(!s.provider_settings().unwrap().contains_key("unrelated"));
    }

    #[test]
    fn reopening_an_old_file_is_idempotent() {
        let path =
            std::env::temp_dir().join(format!("agker-store-{}-{}.db", std::process::id(), now()));
        let path_str = path.to_string_lossy().to_string();
        {
            let s = Store::open(&path_str).unwrap();
            s.create_squad("持久化小队", &["claude"]).unwrap();
        }
        {
            // Second open replays MIGRATIONS and both ensure_column probes.
            let s = Store::open(&path_str).unwrap();
            assert_eq!(s.list_squads().unwrap().len(), 1);
        }
        let _ = std::fs::remove_file(&path);
    }
}
