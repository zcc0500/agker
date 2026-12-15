use super::*;
use rusqlite::params;

fn db_path(name: &str) -> String {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir()
        .join(format!(
            "agker-backend-{name}-{}-{stamp}.db",
            std::process::id()
        ))
        .to_string_lossy()
        .to_string()
}

fn update(store: &Store, patch: serde_json::Value) -> AppearanceSettings {
    store
        .update_appearance_settings(&patch)
        .expect("update settings")
}

#[test]
fn settings_default_to_terracotta_system_comfortable_and_scale_one() {
    let store = Store::open_memory().unwrap();
    assert_eq!(
        store.appearance_settings().unwrap(),
        AppearanceSettings::default()
    );
    assert_eq!(store.appearance_settings().unwrap().font_scale, 1.0);
}

#[test]
fn partial_settings_updates_leave_other_keys_untouched() {
    let store = Store::open_memory().unwrap();
    update(&store, serde_json::json!({"palette":"nord"}));
    let settings = update(&store, serde_json::json!({"mode":"dark","fontScale":1.2}));
    assert_eq!(settings.palette, "nord");
    assert_eq!(settings.mode, "dark");
    assert_eq!(settings.density, "comfortable");
    assert_eq!(settings.font_scale, 1.2);
}

#[test]
fn invalid_settings_values_and_unknown_keys_are_rejected_without_writes() {
    let store = Store::open_memory().unwrap();
    for patch in [
        serde_json::json!({"palette":"neon"}),
        serde_json::json!({"mode":"dim"}),
        serde_json::json!({"density":"airy"}),
        serde_json::json!({"fontScale":0.84}),
        serde_json::json!({"fontScale":1.31}),
        serde_json::json!({"fontScale":"large"}),
        serde_json::json!({"fontScale":null}),
        serde_json::json!({"unknown":true}),
        serde_json::json!({"palette":"nord","unknown":true}),
    ] {
        let error = store.update_appearance_settings(&patch).unwrap_err();
        assert!(
            matches!(error, BackendError::InvalidInput(_)),
            "{patch}: {error}"
        );
    }
    assert_eq!(
        store.appearance_settings().unwrap(),
        AppearanceSettings::default()
    );
}

#[test]
fn legacy_appearance_json_defaults_missing_fields_in_serde_and_store() {
    let store = Store::open_memory().unwrap();
    let old =
        serde_json::json!({"palette":"indigo","mode":"dark","density":"compact","fontScale":1.1});
    let expected = AppearanceSettings {
        palette: "indigo".into(),
        mode: "dark".into(),
        density: "compact".into(),
        font_scale: 1.1,
        contrast: "standard".into(),
        motion: "system".into(),
        message_width: "comfortable".into(),
        rounding: "subtle".into(),
    };
    assert_eq!(
        serde_json::from_value::<AppearanceSettings>(old.clone()).unwrap(),
        expected
    );
    let raw = old.to_string();
    store.set_setting("ui.appearance", &raw).unwrap();
    assert_eq!(store.appearance_settings().unwrap(), expected);
    assert_eq!(
        store.get_setting("ui.appearance").unwrap().as_deref(),
        Some(raw.as_str())
    );
}

#[test]
fn new_appearance_fields_validate_atomically_against_existing_settings() {
    let store = Store::open_memory().unwrap();
    let high = serde_json::json!({"contrast":"high","motion":"reduced","messageWidth":"wide","rounding":"rounded"});
    let expected = update(&store, high.clone());
    let serialized = serde_json::to_value(&expected).unwrap();
    for (key, value) in high.as_object().unwrap() {
        assert_eq!(&serialized[key], value);
    }
    assert_eq!(store.appearance_settings().unwrap(), expected);
    let before = store.get_setting("ui.appearance").unwrap();
    for (key, value) in [
        ("contrast", serde_json::json!("var(--contrast)")),
        ("motion", serde_json::json!(false)),
        ("messageWidth", serde_json::json!("120vw")),
        ("rounding", serde_json::json!(null)),
        ("message_width", serde_json::json!("wide")),
    ] {
        let mut patch = serde_json::json!({"density":"compact","fontScale":1.2});
        patch[key] = value;
        assert!(
            matches!(
                store.update_appearance_settings(&patch),
                Err(BackendError::InvalidInput(_))
            ),
            "{patch}"
        );
        assert_eq!(store.get_setting("ui.appearance").unwrap(), before);
        assert_eq!(store.appearance_settings().unwrap(), expected);
    }
    let standard = update(
        &store,
        serde_json::json!({"contrast":"standard","motion":"system","messageWidth":"comfortable","rounding":"subtle"}),
    );
    assert_eq!(standard, AppearanceSettings::default());
}

#[test]
fn font_scale_accepts_the_inclusive_bounds() {
    let store = Store::open_memory().unwrap();
    assert_eq!(
        update(&store, serde_json::json!({"fontScale":0.85})).font_scale,
        0.85
    );
    assert_eq!(
        update(&store, serde_json::json!({"fontScale":1.3})).font_scale,
        1.3
    );
}

#[test]
fn non_object_settings_payload_is_rejected() {
    let store = Store::open_memory().unwrap();
    for patch in [
        serde_json::json!([]),
        serde_json::json!("nord"),
        serde_json::json!(null),
    ] {
        assert!(matches!(
            store.update_appearance_settings(&patch),
            Err(BackendError::InvalidInput(_))
        ));
    }
}

#[test]
fn settings_survive_reopening_the_database() {
    let path = db_path("settings-restart");
    {
        let store = Store::open(&path).unwrap();
        update(
            &store,
            serde_json::json!({"palette":"paper","density":"compact","fontScale":0.9}),
        );
    }
    let store = Store::open(&path).unwrap();
    let settings = store.appearance_settings().unwrap();
    assert_eq!(settings.palette, "paper");
    assert_eq!(settings.density, "compact");
    assert_eq!(settings.font_scale, 0.9);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn corrupt_stored_settings_refuse_to_load_instead_of_silently_defaulting() {
    let store = Store::open_memory().unwrap();
    store.set_setting("ui.appearance", "{not json").unwrap();
    assert!(matches!(
        store.appearance_settings(),
        Err(BackendError::Database(_))
    ));
}

#[test]
fn rename_trims_and_returns_the_updated_conversation() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("old", Some("claude")).unwrap();
    let renamed = store
        .rename_conversation(&conversation.id, "  New title  ")
        .unwrap();
    assert_eq!(renamed.title, "New title");
    assert_eq!(
        store
            .get_conversation(&conversation.id)
            .unwrap()
            .unwrap()
            .title,
        "New title"
    );
}

#[test]
fn rename_rejects_blank_control_and_overlong_titles() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("keep", None).unwrap();
    for title in ["", "   ", "bad\u{0}title", "bad\ntitle", &"x".repeat(201)] {
        let error = store
            .rename_conversation(&conversation.id, title)
            .unwrap_err();
        assert!(
            matches!(error, BackendError::InvalidInput(_)),
            "{title:?} was accepted"
        );
    }
    assert_eq!(
        store
            .get_conversation(&conversation.id)
            .unwrap()
            .unwrap()
            .title,
        "keep"
    );
}

#[test]
fn rename_of_a_missing_conversation_reports_not_found() {
    let store = Store::open_memory().unwrap();
    assert!(matches!(
        store.rename_conversation("missing", "title"),
        Err(BackendError::NotFound)
    ));
}

#[test]
fn rename_is_idempotent_and_does_not_bump_updated_at() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("same", None).unwrap();
    let first = store.rename_conversation(&conversation.id, "same").unwrap();
    let second = store.rename_conversation(&conversation.id, "same").unwrap();
    assert_eq!(first.updated_at, conversation.updated_at);
    assert_eq!(second, first);
}

#[test]
fn concurrent_renames_on_a_file_database_serialize_without_loss() {
    let path = db_path("rename-race");
    let id = {
        let store = Store::open(&path).unwrap();
        store.create_conversation("start", None).unwrap().id
    };
    let handles: Vec<_> = (0..8)
        .map(|index| {
            let path = path.clone();
            let id = id.clone();
            std::thread::spawn(move || {
                let store = Store::open(&path).unwrap();
                store
                    .rename_conversation(&id, &format!("title-{index}"))
                    .unwrap();
            })
        })
        .collect();
    for handle in handles {
        handle.join().expect("rename thread");
    }
    let store = Store::open(&path).unwrap();
    let title = store.get_conversation(&id).unwrap().unwrap().title;
    assert!(title.starts_with("title-"), "unexpected title {title}");
    let _ = std::fs::remove_file(&path);
}

#[test]
fn archive_toggles_list_visibility_field_and_preserves_legacy_entries() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("archive me", None).unwrap();
    assert!(!store.list_conversations().unwrap()[0].archived);
    let archived = store.archive_conversation(&conversation.id, true).unwrap();
    assert!(archived.archived);
    assert!(
        store.list_conversations().unwrap()[0].archived,
        "list keeps returning archived rows"
    );
    let again = store.archive_conversation(&conversation.id, true).unwrap();
    assert_eq!(
        again.updated_at, archived.updated_at,
        "repeating the same value is a no-op"
    );
    assert!(
        !store
            .archive_conversation(&conversation.id, false)
            .unwrap()
            .archived
    );
}

#[test]
fn archive_of_a_missing_conversation_reports_not_found() {
    let store = Store::open_memory().unwrap();
    assert!(matches!(
        store.archive_conversation("missing", true),
        Err(BackendError::NotFound)
    ));
}

#[test]
fn delete_requires_confirmation_and_is_a_noop_when_already_gone() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("delete me", None).unwrap();
    assert!(matches!(
        store.delete_conversation(&conversation.id, false),
        Err(BackendError::InvalidInput(_))
    ));
    assert!(store.get_conversation(&conversation.id).unwrap().is_some());
    store.delete_conversation(&conversation.id, true).unwrap();
    store.delete_conversation(&conversation.id, true).unwrap();
    assert!(store.get_conversation(&conversation.id).unwrap().is_none());
}

#[test]
fn delete_cascades_messages_runs_events_and_search_rows() {
    let store = Store::open_memory().unwrap();
    let conversation = store
        .create_conversation("searchable keyword", None)
        .unwrap();
    let run = store
        .chat_begin(&conversation.id, "body keyword", None, "hash")
        .unwrap();
    store
        .chat_append(&run.run.id, serde_json::json!({"type":"text","delta":"x"}))
        .unwrap();
    store.chat_finish(&run.run.id, "done", None, 0, 0).unwrap();
    assert_eq!(store.search_conversations("keyword", 20).unwrap().len(), 1);

    store.delete_conversation(&conversation.id, true).unwrap();
    assert!(store.list_messages(&conversation.id).unwrap().is_empty());
    assert!(store.chat_history(&conversation.id, 0, 100).is_err());
    assert!(
        store
            .search_conversations("keyword", 20)
            .unwrap()
            .is_empty()
    );
    assert!(
        !store
            .list_conversations()
            .unwrap()
            .iter()
            .any(|c| c.id == conversation.id)
    );
}

#[test]
fn delete_is_blocked_while_a_chat_is_running() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("busy", None).unwrap();
    let run = store
        .chat_begin(&conversation.id, "hi", None, "hash")
        .unwrap();
    assert!(matches!(
        store.delete_conversation(&conversation.id, true),
        Err(BackendError::Busy)
    ));
    assert!(store.get_conversation(&conversation.id).unwrap().is_some());
    store.chat_finish(&run.run.id, "done", None, 0, 0).unwrap();
    store.delete_conversation(&conversation.id, true).unwrap();
}

#[test]
fn delete_preserves_collaboration_conversations_before_chat_start_and_after_completion() {
    let store = Store::open_memory().unwrap();
    let squad = store.create_squad("team", &["claude"]).unwrap();
    let project = store.save_project("fixture", "/fixture/backend").unwrap();
    store
        .set_squad_project(&squad.id, &project.id, "/fixture/backend")
        .unwrap();
    let run = store
        .collaboration_start(
            &squad.id,
            "goal",
            "retain",
            &[crate::CollaborationStepInput {
                agent: "claude".into(),
                role: "worker".into(),
                instruction: String::new(),
                skill_refs: Vec::new(),
            }],
        )
        .unwrap()
        .run;
    let conversation = store
        .create_conversation("retained", Some("claude"))
        .unwrap();
    store
        .collaboration_step_start(&run.id, &run.steps[0].id, &conversation.id)
        .unwrap();
    // No chat_run exists yet: binding alone must protect this conversation.
    for completed in [false, true] {
        if completed {
            store
                .collaboration_step_finish(&run.id, &run.steps[0].id, "result", None)
                .unwrap();
            store.collaboration_review(&run.id, true, None).unwrap();
        }
        let before = store.collaboration_get(&run.id).unwrap().unwrap();
        let error = store
            .delete_conversation(&conversation.id, true)
            .unwrap_err();
        assert!(matches!(error, BackendError::InvalidInput(_)));
        assert_eq!(
            error.to_string(),
            "conversation is retained by collaboration history and cannot be deleted"
        );
        assert_eq!(
            store.get_conversation(&conversation.id).unwrap().unwrap(),
            conversation
        );
        assert_eq!(store.collaboration_get(&run.id).unwrap().unwrap(), before);
    }
}

#[test]
fn delete_is_blocked_while_an_attached_task_is_running() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("task target", None).unwrap();
    let task = store.create_task("work", Some("claude")).unwrap();
    store
        .conn
        .execute(
            "UPDATE task_details SET conversation_id=?1 WHERE task_id=?2",
            params![&conversation.id, task.id],
        )
        .unwrap();
    store
        .conn
        .execute("UPDATE tasks SET status='running' WHERE id=?1", [&task.id])
        .unwrap();
    assert!(matches!(
        store.delete_conversation(&conversation.id, true),
        Err(BackendError::Busy)
    ));
    // A finished task no longer blocks deletion but keeps its audit trail.
    store
        .conn
        .execute("UPDATE tasks SET status='done' WHERE id=?1", [&task.id])
        .unwrap();
    store.delete_conversation(&conversation.id, true).unwrap();
    assert_eq!(store.get_task(&task.id).unwrap().unwrap().status, "done");
    let details = store.task_details(&task.id).unwrap().unwrap();
    assert!(details.conversation_id.is_none());
}

#[test]
fn concurrent_partial_settings_updates_do_not_lose_each_others_keys() {
    let path = db_path("settings-race");
    Store::open(&path).unwrap();
    let keys = [
        serde_json::json!({"palette":"paper"}),
        serde_json::json!({"mode":"light"}),
    ];
    let handles: Vec<_> = keys
        .into_iter()
        .map(|patch| {
            let path = path.clone();
            std::thread::spawn(move || {
                let store = Store::open(&path).unwrap();
                for _ in 0..10 {
                    store.update_appearance_settings(&patch).unwrap();
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().expect("settings thread");
    }
    let settings = Store::open(&path).unwrap().appearance_settings().unwrap();
    assert_eq!(settings.palette, "paper");
    assert_eq!(settings.mode, "light");
    let _ = std::fs::remove_file(&path);
}

#[test]
fn legacy_database_upgrade_preserves_rows_and_is_idempotent() {
    let path = db_path("legacy");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, agent TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role TEXT NOT NULL, text TEXT NOT NULL, agent TEXT, created_at INTEGER NOT NULL);
            CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, agent TEXT, parent_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            INSERT INTO conversations VALUES ('c1','Legacy chat','claude',10,10);
            INSERT INTO messages VALUES ('m1','c1','user','Old message body',NULL,11);
            INSERT INTO tasks VALUES ('t1','Legacy task','pending','claude',NULL,12,12);
            "#,
        )
        .unwrap();
    }
    for (round, _) in (0..2).enumerate() {
        let store = Store::open(&path).unwrap();
        let conversation = store.get_conversation("c1").unwrap().unwrap();
        assert_eq!(
            conversation.title,
            if round == 0 {
                "Legacy chat"
            } else {
                "Renamed legacy"
            }
        );
        assert_eq!(conversation.archived, round != 0);
        assert_eq!(store.list_messages("c1").unwrap().len(), 1);
        assert_eq!(store.search_conversations("legacy", 20).unwrap().len(), 1);
        assert_eq!(store.search_conversations("body", 20).unwrap().len(), 1);
        store.rename_conversation("c1", "Renamed legacy").unwrap();
        store.archive_conversation("c1", true).unwrap();
        assert_eq!(store.get_task("t1").unwrap().unwrap().title, "Legacy task");
    }
    let store = Store::open(&path).unwrap();
    assert_eq!(
        store.get_conversation("c1").unwrap().unwrap().title,
        "Renamed legacy"
    );
    assert!(store.get_conversation("c1").unwrap().unwrap().archived);
    assert_eq!(store.search_conversations("renamed", 20).unwrap().len(), 1);
    let _ = std::fs::remove_file(&path);
}
