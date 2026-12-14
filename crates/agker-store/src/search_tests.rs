use super::*;
use rusqlite::params;

fn seed(store: &Store) -> (crate::Conversation, crate::Conversation) {
    let first = store
        .create_conversation("Deploy checklist", Some("claude"))
        .unwrap();
    store
        .append_message(
            &first.id,
            "user",
            "How do we roll out the TERRACOTTA release?",
        )
        .unwrap();
    let second = store.create_conversation("Unrelated notes", None).unwrap();
    store
        .append_message(&second.id, "assistant", "Nothing to see here")
        .unwrap();
    (first, second)
}

#[test]
fn search_matches_titles_case_insensitively() {
    let store = Store::open_memory().unwrap();
    let (first, _) = seed(&store);
    let hits = store.search_conversations("deploy CHECK", 20).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, first.id);
    assert_eq!(hits[0].agent.as_deref(), Some("claude"));
}

#[test]
fn search_matches_message_bodies_case_insensitively() {
    let store = Store::open_memory().unwrap();
    let (first, _) = seed(&store);
    let hits = store.search_conversations("terracotta", 20).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, first.id);
    assert!(hits[0].snippet.contains("TERRACOTTA"));
}

#[test]
fn search_deduplicates_a_conversation_matching_title_and_messages() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("release", None).unwrap();
    store
        .append_message(&conversation.id, "user", "release notes")
        .unwrap();
    store
        .append_message(&conversation.id, "assistant", "more release talk")
        .unwrap();
    assert_eq!(store.search_conversations("release", 20).unwrap().len(), 1);
}

#[test]
fn search_trims_and_returns_empty_for_a_blank_query() {
    let store = Store::open_memory().unwrap();
    seed(&store);
    assert!(store.search_conversations("   ", 20).unwrap().is_empty());
    assert!(store.search_conversations("", 20).unwrap().is_empty());
}

#[test]
fn search_snippet_is_bounded_and_starts_near_the_hit() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("long", None).unwrap();
    let body = format!("{} needle {}", "prefix ".repeat(200), "suffix ".repeat(200));
    store
        .append_message(&conversation.id, "user", &body)
        .unwrap();
    let hit = &store.search_conversations("needle", 20).unwrap()[0];
    assert!(
        hit.snippet.chars().count() <= 160,
        "{} chars",
        hit.snippet.chars().count()
    );
    assert!(hit.snippet.contains("needle"));
}

#[test]
fn search_handles_single_character_and_cjk_queries() {
    let store = Store::open_memory().unwrap();
    let conversation = store
        .create_conversation("季度复盘", Some("claude"))
        .unwrap();
    store
        .append_message(&conversation.id, "user", "部署计划需要复核")
        .unwrap();
    assert_eq!(store.search_conversations("部", 20).unwrap().len(), 1);
    assert_eq!(store.search_conversations("复盘", 20).unwrap().len(), 1);
    assert!(store.search_conversations("不存在", 20).unwrap().is_empty());
}

#[test]
fn search_treats_fts_metacharacters_as_literal_text() {
    let store = Store::open_memory().unwrap();
    let conversation = store.create_conversation("quotes", None).unwrap();
    store
        .append_message(&conversation.id, "user", "price is 100% \"final\" *ok*")
        .unwrap();
    assert_eq!(
        store.search_conversations("\"final\"", 20).unwrap().len(),
        1
    );
    assert_eq!(store.search_conversations("100%", 20).unwrap().len(), 1);
    assert_eq!(store.search_conversations("(", 20).unwrap().len(), 0);
}

#[test]
fn search_orders_by_updated_at_descending_and_respects_the_limit() {
    let store = Store::open_memory().unwrap();
    let mut ids = Vec::new();
    for index in 0..5 {
        let conversation = store
            .create_conversation(&format!("topic {index}"), None)
            .unwrap();
        store
            .append_message(&conversation.id, "user", "shared keyword")
            .unwrap();
        ids.push(conversation.id);
    }
    // Pin explicit updated_at values: the production ORDER BY is updated_at DESC with an id
    // tie-break, so neither a wall-clock read (all five rows can share one millisecond) nor a
    // random conversation id may decide the asserted order. The offsets are a fixed
    // permutation of the insertion order, so neither "newest row first" nor "oldest row first"
    // reproduces the expected sequence: only real updated_at sorting can pass.
    const UPDATED_AT_OFFSETS_MS: [i64; 5] = [2_000, 0, 4_000, 1_000, 3_000];
    let base = 1_700_000_000_000i64;
    let mut by_updated_at: Vec<(i64, String)> = Vec::new();
    for (index, id) in ids.iter().enumerate() {
        let updated_at = base + UPDATED_AT_OFFSETS_MS[index];
        store
            .conn
            .execute(
                "UPDATE conversations SET updated_at=?1 WHERE id=?2",
                params![updated_at, id],
            )
            .unwrap();
        by_updated_at.push((updated_at, id.clone()));
    }
    // The expected sequence comes from the ordering contract itself (newest updated_at first),
    // not from the insertion loop.
    by_updated_at.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    let expected_ids: Vec<&str> = by_updated_at.iter().map(|(_, id)| id.as_str()).collect();
    let expected_updated_at: Vec<i64> = by_updated_at.iter().map(|(stamp, _)| *stamp).collect();

    let insertion_order: Vec<&str> = ids.iter().map(|id| id.as_str()).collect();
    let mut reverse_insertion_order = insertion_order.clone();
    reverse_insertion_order.reverse();
    assert_ne!(
        expected_ids, insertion_order,
        "fixture must not make insertion order look like updated_at DESC"
    );
    assert_ne!(
        expected_ids, reverse_insertion_order,
        "fixture must not make reverse insertion order look like updated_at DESC"
    );

    let all = store.search_conversations("keyword", 100).unwrap();
    assert_eq!(all.len(), 5);
    let ordered_ids: Vec<&str> = all.iter().map(|hit| hit.id.as_str()).collect();
    assert_eq!(
        ordered_ids, expected_ids,
        "hits must follow updated_at DESC"
    );
    let ordered_updated_at: Vec<i64> = all.iter().map(|hit| hit.updated_at).collect();
    assert_eq!(ordered_updated_at, expected_updated_at);
    assert!(
        ordered_updated_at.windows(2).all(|pair| pair[0] > pair[1]),
        "updated_at must be strictly descending, got {ordered_updated_at:?}"
    );

    let hits = store.search_conversations("keyword", 2).unwrap();
    assert_eq!(hits.len(), 2);
    let limited_ids: Vec<&str> = hits.iter().map(|hit| hit.id.as_str()).collect();
    assert_eq!(
        limited_ids,
        expected_ids[..2].to_vec(),
        "the limit must keep the two newest updated_at"
    );
}

#[test]
fn search_breaks_updated_at_ties_by_conversation_id_ascending() {
    let store = Store::open_memory().unwrap();
    let mut ids = Vec::new();
    for index in 0..4 {
        let conversation = store
            .create_conversation(&format!("tied {index}"), None)
            .unwrap();
        store
            .append_message(&conversation.id, "user", "shared keyword")
            .unwrap();
        ids.push(conversation.id);
    }
    // One shared updated_at leaves only the documented id tie-break to order the hits.
    let tied = 1_700_000_000_000i64;
    for id in &ids {
        store
            .conn
            .execute(
                "UPDATE conversations SET updated_at=?1 WHERE id=?2",
                params![tied, id],
            )
            .unwrap();
    }
    let mut expected = ids.clone();
    expected.sort();
    let hits = store.search_conversations("keyword", 10).unwrap();
    assert_eq!(hits.len(), 4);
    assert!(hits.iter().all(|hit| hit.updated_at == tied));
    let ordered: Vec<String> = hits.iter().map(|hit| hit.id.clone()).collect();
    assert_eq!(ordered, expected, "id ascending within one updated_at");
    // The limit must cut that same deterministic order instead of an arbitrary pair.
    let limited = store.search_conversations("keyword", 2).unwrap();
    let limited_ids: Vec<String> = limited.iter().map(|hit| hit.id.clone()).collect();
    assert_eq!(limited_ids, expected[..2].to_vec());
}

#[test]
fn search_rejects_zero_limits_and_overlong_queries() {
    let store = Store::open_memory().unwrap();
    assert!(matches!(
        store.search_conversations("x", 0),
        Err(BackendError::InvalidInput(_))
    ));
    let long = "x".repeat(201);
    assert!(matches!(
        store.search_conversations(&long, 20),
        Err(BackendError::InvalidInput(_))
    ));
    assert!(matches!(
        store.search_conversations("bad\nquery", 20),
        Err(BackendError::InvalidInput(_))
    ));
}

#[test]
fn the_search_query_plan_uses_the_fts_index_not_a_full_scan() {
    let store = Store::open_memory().unwrap();
    let mut stmt = store
        .conn
        .prepare(&format!("EXPLAIN QUERY PLAN {SEARCH_SQL}"))
        .unwrap();
    let plan: Vec<String> = stmt
        .query_map(params!["g61 AND g62", "ab", 20], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert!(
        plan.iter().any(|line| line.contains("conversation_search")),
        "expected an FTS index step, got {plan:?}"
    );
    assert!(
        !plan
            .iter()
            .any(|line| line.contains("SCAN search_documents") && !line.contains("USING")),
        "search_documents must not be scanned wholesale: {plan:?}"
    );
}

#[test]
fn deletion_removes_documents_and_triggers_keep_the_index_consistent() {
    let store = Store::open_memory().unwrap();
    let (first, second) = seed(&store);
    store
        .append_message(&first.id, "user", "second needle message")
        .unwrap();
    assert_eq!(store.search_conversations("needle", 20).unwrap().len(), 1);
    store.delete_conversation(&first.id, true).unwrap();
    assert!(store.search_conversations("needle", 20).unwrap().is_empty());
    assert_eq!(
        store.search_conversations("unrelated", 20).unwrap()[0].id,
        second.id
    );

    // A message deleted directly (e.g. by a future retention job) must leave no
    // stale document that could still surface in search.
    let conversation = store.create_conversation("temp", None).unwrap();
    let message = store
        .append_message(&conversation.id, "user", "ephemeral")
        .unwrap();
    store
        .conn
        .execute("DELETE FROM messages WHERE id=?1", [&message.id])
        .unwrap();
    assert!(
        store
            .search_conversations("ephemeral", 20)
            .unwrap()
            .is_empty()
    );
}
