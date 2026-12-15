use super::Store;
use agker_protocol::workspace::ConversationConfiguration;
use rusqlite::{OptionalExtension, params};

impl Store {
    /// Persist the project selection for a conversation without conflating it with CLI resume state.
    pub fn get_conversation_configuration(
        &self,
        conversation_id: &str,
    ) -> rusqlite::Result<Option<ConversationConfiguration>> {
        let conversation_exists: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
            [conversation_id],
            |row| row.get(0),
        )?;
        if !conversation_exists {
            return Ok(None);
        }
        let project_id = self
            .conn
            .query_row(
                "SELECT project_id FROM conversation_configuration WHERE conversation_id=?1",
                [conversation_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        Ok(Some(ConversationConfiguration {
            conversation_id: conversation_id.to_owned(),
            project_id,
        }))
    }

    /// A missing project and a missing conversation are rejected before changing the selection.
    /// Passing `None` deliberately clears the selection.
    pub fn set_conversation_project(
        &self,
        conversation_id: &str,
        project_id: Option<&str>,
    ) -> Result<ConversationConfiguration, ProjectReferenceError> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(ProjectReferenceError::Database)?;
        let conversation_exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
                [conversation_id],
                |row| row.get(0),
            )
            .map_err(ProjectReferenceError::Database)?;
        if !conversation_exists {
            return Err(ProjectReferenceError::ConversationNotFound);
        }
        if let Some(project_id) = project_id {
            let project_exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
                    [project_id],
                    |row| row.get(0),
                )
                .map_err(ProjectReferenceError::Database)?;
            if !project_exists {
                return Err(ProjectReferenceError::ProjectNotFound);
            }
        }
        tx.execute(
            "INSERT INTO conversation_configuration(conversation_id,project_id) VALUES(?1,?2) ON CONFLICT(conversation_id) DO UPDATE SET project_id=excluded.project_id",
            params![conversation_id, project_id],
        ).map_err(ProjectReferenceError::Database)?;
        tx.commit().map_err(ProjectReferenceError::Database)?;
        Ok(ConversationConfiguration {
            conversation_id: conversation_id.to_owned(),
            project_id: project_id.map(str::to_owned),
        })
    }
}

#[derive(Debug)]
pub enum ProjectReferenceError {
    ConversationNotFound,
    ProjectNotFound,
    ProjectInUse,
    Database(rusqlite::Error),
}
impl std::fmt::Display for ProjectReferenceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ConversationNotFound => f.write_str("conversation not found"),
            Self::ProjectNotFound => f.write_str("project not found"),
            Self::ProjectInUse => f.write_str("project is referenced by one or more conversations or squads; clear those project selections first"),
            Self::Database(error) => write!(f, "{error}"),
        }
    }
}
impl std::error::Error for ProjectReferenceError {}

impl Store {
    pub fn forget_unreferenced_project(&self, id: &str) -> Result<bool, ProjectReferenceError> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(ProjectReferenceError::Database)?;
        let project_exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
                [id],
                |row| row.get(0),
            )
            .map_err(ProjectReferenceError::Database)?;
        if !project_exists {
            return Ok(false);
        }
        let referenced: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM conversation_configuration WHERE project_id=?1)",
                [id],
                |row| row.get(0),
            )
            .map_err(ProjectReferenceError::Database)?;
        let referenced_by_squad: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM squads WHERE project_id=?1)",
                [id],
                |row| row.get(0),
            )
            .map_err(ProjectReferenceError::Database)?;
        if referenced || referenced_by_squad {
            return Err(ProjectReferenceError::ProjectInUse);
        }
        let changed = tx
            .execute("DELETE FROM projects WHERE id=?1", [id])
            .map_err(ProjectReferenceError::Database)?
            > 0;
        tx.commit().map_err(ProjectReferenceError::Database)?;
        Ok(changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_db() -> String {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("agker-config-{}-{stamp}.db", std::process::id()))
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn squad_project_reference_prevents_forget_with_readable_error() {
        let store = Store::open_memory().unwrap();
        let project = store
            .save_project("workspace", "/authorized/workspace")
            .unwrap();
        let squad = store.create_squad("team", &["claude"]).unwrap();
        store
            .set_squad_project(&squad.id, &project.id, "/authorized/workspace")
            .unwrap();
        let error = store.forget_unreferenced_project(&project.id).unwrap_err();
        assert!(matches!(error, ProjectReferenceError::ProjectInUse));
        assert!(error.to_string().contains("squads"));
        assert!(store.get_project(&project.id).unwrap().is_some());
    }

    #[test]
    fn selection_survives_reopen_and_unbinds_explicitly() {
        let db = scratch_db();
        let (conversation_id, project_id) = {
            let store = Store::open(&db).unwrap();
            let conversation = store.create_conversation("one", Some("claude")).unwrap();
            let project = store
                .save_project("workspace", "/authorized/workspace")
                .unwrap();
            let config = store
                .set_conversation_project(&conversation.id, Some(&project.id))
                .unwrap();
            assert_eq!(config.project_id.as_deref(), Some(project.id.as_str()));
            assert!(matches!(
                store.forget_unreferenced_project(&project.id),
                Err(ProjectReferenceError::ProjectInUse)
            ));
            (conversation.id, project.id)
        };
        {
            let store = Store::open(&db).unwrap();
            let config = store
                .get_conversation_configuration(&conversation_id)
                .unwrap()
                .unwrap();
            assert_eq!(config.project_id.as_deref(), Some(project_id.as_str()));
            assert_eq!(
                store
                    .set_conversation_project(&conversation_id, None)
                    .unwrap()
                    .project_id,
                None
            );
            assert_eq!(
                store
                    .get_conversation_configuration(&conversation_id)
                    .unwrap()
                    .unwrap()
                    .project_id,
                None
            );
            assert!(store.forget_unreferenced_project(&project_id).unwrap());
            assert!(
                store
                    .get_conversation_configuration("missing")
                    .unwrap()
                    .is_none()
            );
        }
        let _ = std::fs::remove_file(db);
    }

    #[test]
    fn old_database_gains_binding_table_without_losing_data() {
        let db = scratch_db();
        let conversation_id;
        {
            // Mimic a pre-binding database: only the original conversation schema.
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute_batch("CREATE TABLE conversations (id TEXT PRIMARY KEY,title TEXT NOT NULL,agent TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL); INSERT INTO conversations VALUES('legacy','old',NULL,1,1);").unwrap();
            conversation_id = "legacy";
        }
        {
            let store = Store::open(&db).unwrap();
            assert_eq!(
                store
                    .get_conversation_configuration(conversation_id)
                    .unwrap()
                    .unwrap()
                    .project_id,
                None
            );
            let project = store
                .save_project("old workspace", "/authorized/old")
                .unwrap();
            assert_eq!(
                store
                    .set_conversation_project(conversation_id, Some(&project.id))
                    .unwrap()
                    .project_id
                    .as_deref(),
                Some(project.id.as_str())
            );
        }
        {
            let store = Store::open(&db).unwrap();
            assert_eq!(
                store.list_conversations().unwrap().len(),
                1,
                "legacy rows survive migration"
            );
            assert!(
                store
                    .get_conversation_configuration(conversation_id)
                    .unwrap()
                    .unwrap()
                    .project_id
                    .is_some()
            );
        }
        let _ = std::fs::remove_file(db);
    }

    #[test]
    fn bad_conversation_and_project_references_do_not_mutate_data() {
        let store = Store::open_memory().unwrap();
        assert!(matches!(
            store.set_conversation_project("bad", None),
            Err(ProjectReferenceError::ConversationNotFound)
        ));
        let conversation = store.create_conversation("one", None).unwrap();
        assert!(matches!(
            store.set_conversation_project(&conversation.id, Some("missing")),
            Err(ProjectReferenceError::ProjectNotFound)
        ));
        assert_eq!(
            store
                .get_conversation_configuration(&conversation.id)
                .unwrap()
                .unwrap()
                .project_id,
            None
        );
    }
}
