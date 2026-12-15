use super::*;
use crate::{CollaborationStepInput, TaskEdit, backend::BackendError};

fn approved_run(store: &Store, task_id: &str) -> String {
    store.task_submit_plan(task_id, "approved scope").unwrap();
    store.task_approve(task_id, "human", None).unwrap();
    store.task_start(task_id).unwrap().run_id
}
fn snapshot(store: &Store, id: &str) -> serde_json::Value {
    serde_json::to_value(store.task_details(id).unwrap().unwrap()).unwrap()
}

#[test]
fn all_attempts_remain_distinct_and_query_never_changes_workflow() {
    let store = Store::open_memory().unwrap();
    let task = store.create_task("same title", Some("claude")).unwrap();
    let conversation = store
        .create_conversation("same title", Some("claude"))
        .unwrap();
    let unlinked = store
        .create_conversation("same title", Some("claude"))
        .unwrap();
    let first = approved_run(&store, &task.id);
    store
        .task_attach_conversation(&task.id, &first, &conversation.id)
        .unwrap();
    // Idempotent retry must not duplicate the edge.
    store
        .task_attach_conversation(&task.id, &first, &conversation.id)
        .unwrap();
    store.task_fail(&task.id, &first, "needs redo").unwrap();
    store.task_rework(&task.id, "human", "redo").unwrap();
    let second = approved_run(&store, &task.id);
    let before = snapshot(&store, &task.id);
    let links = store.task_conversation_links(Some(&task.id)).unwrap();
    assert_eq!(
        links.len(),
        1,
        "last conversation pointer is not evidence for new run"
    );
    assert_eq!(snapshot(&store, &task.id), before);
    store
        .task_attach_conversation(&task.id, &second, &conversation.id)
        .unwrap();
    let before = snapshot(&store, &task.id);
    let links = store.task_conversation_links(None).unwrap();
    assert_eq!(links.len(), 2);
    assert!(
        links
            .iter()
            .all(|link| link.conversation_id == conversation.id && link.conversation_exists)
    );
    assert!(
        links
            .iter()
            .any(|link| link.run_id.as_deref() == Some(&first))
    );
    assert!(
        links
            .iter()
            .any(|link| link.run_id.as_deref() == Some(&second))
    );
    assert!(!links.iter().any(|link| link.conversation_id == unlinked.id));
    assert_eq!(snapshot(&store, &task.id), before);
    let json = serde_json::to_value(&links[0]).unwrap();
    assert_eq!(json["taskId"], task.id);
    assert_eq!(json["kind"], "execution");
    assert_eq!(json["source"], "task_audit");
    assert!(json["createdAt"].as_i64().unwrap() > 1_000_000_000_000);
}

#[test]
fn execution_deletion_preserves_missing_history_and_archive_preserves_link() {
    let store = Store::open_memory().unwrap();
    let task = store.create_task("task", None).unwrap();
    let first_conversation = store.create_conversation("first", None).unwrap();
    let first = approved_run(&store, &task.id);
    store
        .task_attach_conversation(&task.id, &first, &first_conversation.id)
        .unwrap();
    assert!(matches!(
        store.delete_conversation(&first_conversation.id, true),
        Err(BackendError::Busy)
    ));
    store.task_fail(&task.id, &first, "failed").unwrap();
    store.task_rework(&task.id, "human", "new attempt").unwrap();
    let second_conversation = store.create_conversation("second", None).unwrap();
    let second = approved_run(&store, &task.id);
    store
        .task_attach_conversation(&task.id, &second, &second_conversation.id)
        .unwrap();
    // An older attempt is deletable even while another attempt runs in a DIFFERENT conversation.
    store
        .delete_conversation(&first_conversation.id, true)
        .unwrap();
    store
        .archive_conversation(&second_conversation.id, true)
        .unwrap();
    let links = store.task_conversation_links(Some(&task.id)).unwrap();
    assert_eq!(links.len(), 2);
    assert!(
        !links
            .iter()
            .find(|link| link.run_id.as_deref() == Some(&first))
            .unwrap()
            .conversation_exists
    );
    assert!(
        links
            .iter()
            .find(|link| link.run_id.as_deref() == Some(&second))
            .unwrap()
            .conversation_exists
    );
    assert!(
        store
            .conn
            .execute("DELETE FROM tasks WHERE id=?1", [&task.id])
            .is_err()
    );
}

#[test]
fn explicit_discussion_is_atomic_and_does_not_require_or_grant_approval() {
    let store = Store::open_memory().unwrap();
    let task = store.create_task("draft", None).unwrap();
    let before = snapshot(&store, &task.id);
    let conversation = store
        .create_task_conversation(&task.id, "discussion", Some("codex"))
        .unwrap();
    assert_eq!(snapshot(&store, &task.id), before);
    assert!(store.task_start(&task.id).is_err());
    let links = store.task_conversation_links(Some(&task.id)).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].kind, "discussion");
    assert_eq!(links[0].source, "explicit");
    assert_eq!(links[0].run_id, None);
    assert_eq!(links[0].created_at, conversation.created_at);
    assert_eq!(links[0].conversation_id, conversation.id);
    store.archive_conversation(&conversation.id, true).unwrap();
    assert_eq!(store.task_conversation_links(None).unwrap(), links);
    assert!(matches!(
        store.delete_conversation(&conversation.id, true),
        Err(BackendError::InvalidInput(_))
    ));
    assert!(
        store
            .conn
            .execute("DELETE FROM conversations WHERE id=?1", [&conversation.id])
            .is_err()
    );
    assert!(
        store
            .conn
            .execute("DELETE FROM tasks WHERE id=?1", [&task.id])
            .is_err()
    );
    let count = store.list_conversations().unwrap().len();
    assert!(matches!(
        store.create_task_conversation("missing", "orphan", None),
        Err(TaskWorkflowError::NotFound(_))
    ));
    assert_eq!(store.list_conversations().unwrap().len(), count);
    assert!(matches!(
        store.task_conversation_links(Some("missing")),
        Err(TaskWorkflowError::NotFound(_))
    ));
    // Ordinary chats remain legal and are absent from task navigation.
    let ordinary = store.create_conversation("unrelated", None).unwrap();
    assert!(
        !store
            .task_conversation_links(None)
            .unwrap()
            .iter()
            .any(|link| link.conversation_id == ordinary.id)
    );
}

#[test]
fn invalid_creation_rolls_back_search_and_relation_writes() {
    let store = Store::open_memory().unwrap();
    let task = store.create_task("draft", None).unwrap();
    for title in ["", "   ", "bad\0title"] {
        assert!(
            store
                .create_task_conversation(&task.id, title, None)
                .is_err()
        );
    }
    store.conn.execute_batch("CREATE TRIGGER fail_task_discussion BEFORE INSERT ON task_discussion_conversations BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
    assert!(
        store
            .create_task_conversation(&task.id, "atomic", None)
            .is_err()
    );
    assert!(store.list_conversations().unwrap().is_empty());
    assert!(store.task_conversation_links(None).unwrap().is_empty());
    let indexed: i64 = store
        .conn
        .query_row("SELECT COUNT(*) FROM search_documents", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(indexed, 0);
}

#[test]
fn cross_task_discussion_and_collaboration_binding_is_rejected() {
    let store = Store::open_memory().unwrap();
    let task = store.create_task("first", Some("claude")).unwrap();
    let other = store.create_task("other", Some("claude")).unwrap();
    let conversation = store
        .create_conversation("execution", Some("claude"))
        .unwrap();
    let discussion = store
        .create_task_conversation(&task.id, "discussion", Some("claude"))
        .unwrap();
    let first = approved_run(&store, &task.id);
    let second = approved_run(&store, &other.id);
    store
        .task_attach_conversation(&task.id, &first, &conversation.id)
        .unwrap();
    assert!(
        store
            .task_attach_conversation(&other.id, &second, &conversation.id)
            .is_err()
    );
    assert!(
        store
            .task_attach_conversation(&other.id, &second, &discussion.id)
            .is_err()
    );
    let squad = store.create_squad("team", &["claude"]).unwrap();
    let project = store.save_project("fixture", "/fixture/task").unwrap();
    store
        .set_squad_project(&squad.id, &project.id, "/fixture/task")
        .unwrap();
    let collaboration = store
        .collaboration_start(
            &squad.id,
            "prompt",
            "request",
            &[CollaborationStepInput {
                agent: "claude".into(),
                role: "one".into(),
                instruction: "inspect".into(),
                skill_refs: Vec::new(),
            }],
        )
        .unwrap();
    let step = &collaboration.run.steps[0].id;
    assert!(
        store
            .collaboration_step_start(&collaboration.run.id, step, &conversation.id)
            .is_err()
    );
    assert!(
        store
            .collaboration_step_start(&collaboration.run.id, step, &discussion.id)
            .is_err()
    );
    let standalone = store.create_conversation("collab", Some("claude")).unwrap();
    store
        .collaboration_step_start(&collaboration.run.id, step, &standalone.id)
        .unwrap();
    assert!(
        store
            .task_attach_conversation(&other.id, &second, &standalone.id)
            .is_err()
    );
    assert_eq!(
        store
            .task_conversation_links(Some(&other.id))
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn legacy_migration_and_repeated_restart_preserve_audit_and_status() {
    let db = std::env::temp_dir().join(format!("agker-task-nav-{}.db", uuid::Uuid::new_v4()));
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(crate::MIGRATIONS).unwrap();
        conn.execute_batch(
            "INSERT INTO tasks VALUES('old','legacy','ready',NULL,NULL,1,2);
            INSERT INTO conversations(id,title,created_at,updated_at) VALUES('last','legacy',1,2);",
        )
        .unwrap();
        crate::task_workflow::migrate(&conn).unwrap();
        conn.execute_batch("UPDATE task_details SET conversation_id='last',plan='approved scope',approved=1 WHERE task_id='old';
            INSERT INTO task_events(task_id,kind,to_status,actor,run_id,conversation_id,created_at) VALUES
              ('old','conversation_attached','running','runtime','run-1','deleted',10),
              ('old','conversation_attached','running','runtime','run-2','last',20),
              ('old','conversation_attached','running','runtime','run-2','last',21),
              ('old','rework','pending','human',NULL,'last',22),
              ('old','started','running','runtime','run-3',NULL,23);").unwrap();
    }
    let mut saved = None;
    let mut discussion_id = None;
    for restart in 0..3 {
        let store = Store::open(db.to_str().unwrap()).unwrap();
        let snapshot = snapshot(&store, "old");
        let links = store.task_conversation_links(Some("old")).unwrap();
        if restart == 0 {
            assert_eq!(links.len(), 2);
            assert_eq!(links[0].conversation_id, "deleted");
            assert!(!links[0].conversation_exists);
            assert_eq!(links[1].run_id.as_deref(), Some("run-2"));
            discussion_id = Some(
                store
                    .create_task_conversation("old", "persistent discussion", None)
                    .unwrap()
                    .id,
            );
            saved = Some(snapshot.clone());
        } else {
            assert_eq!(links.len(), 3);
            assert!(
                links
                    .iter()
                    .any(|link| Some(&link.conversation_id) == discussion_id.as_ref())
            );
            assert_eq!(Some(&snapshot), saved.as_ref());
        }
        assert_eq!(snapshot["status"], "ready");
        let approved: bool = store
            .conn
            .query_row(
                "SELECT approved FROM task_details WHERE task_id='old'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(approved);
    }
    let _ = std::fs::remove_file(db);
}

#[test]
fn multiple_tasks_filter_without_cross_contamination() {
    let store = Store::open_memory().unwrap();
    let one = store
        .create_task_detailed(
            &TaskEdit {
                title: "one".into(),
                description: String::new(),
                agent: None,
                project_id: None,
            },
            None,
            &[],
        )
        .unwrap();
    let two = store.create_task("two", None).unwrap();
    let one_conversation = store
        .create_task_conversation(&one.id, "one discussion", None)
        .unwrap();
    let two_conversation = store
        .create_task_conversation(&two.id, "two discussion", None)
        .unwrap();
    let links = store.task_conversation_links(Some(&one.id)).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].conversation_id, one_conversation.id);
    assert!(
        !links
            .iter()
            .any(|link| link.conversation_id == two_conversation.id)
    );
    assert_eq!(store.task_conversation_links(None).unwrap().len(), 2);
}
