use super::*;
use serde_json::json;

// Squad runs require a registered project binding; this fixture stands in for the
// work-space registration step without touching any real directory.
const FIXTURE_PATH: &str = "/fixture/registered-project";

fn setup() -> (Store, String) {
    let store = Store::open_memory().unwrap();
    let project = store.save_project("fixture", FIXTURE_PATH).unwrap();
    let squad = store
        .create_squad("review team", &["claude", "codex"])
        .unwrap();
    store
        .set_squad_project(&squad.id, &project.id, FIXTURE_PATH)
        .unwrap();
    (store, squad.id)
}

fn input(agent: &str, role: &str, instruction: &str) -> CollaborationStepInput {
    CollaborationStepInput {
        agent: agent.into(),
        role: role.into(),
        instruction: instruction.into(),
        skill_refs: Vec::new(),
    }
}

fn start(
    store: &Store,
    squad_id: &str,
    request_id: &str,
    steps: &[CollaborationStepInput],
) -> CollaborationRun {
    store
        .collaboration_start(squad_id, "prompt", request_id, steps)
        .unwrap()
        .run
}

#[test]
fn configured_skill_refs_are_validated_and_frozen() {
    let (store, squad) = setup();
    let config = crate::SkillConfig {
        id: "skill-a".into(),
        name: "A".into(),
        description: "note".into(),
        agents: vec!["claude".into()],
    };
    store.save_skill(config, &["claude", "codex"]).unwrap();
    let mut good = input("claude", "role", "instruction");
    good.skill_refs = vec!["skill-a".into()];
    let run = start(&store, &squad, "with-skill", &[good.clone()]);
    assert_eq!(run.steps[0].skill_refs, ["skill-a"]);
    store.collaboration_cancel(&run.id).unwrap();
    let mut missing = good.clone();
    missing.skill_refs = vec!["missing".into()];
    assert!(matches!(
        store.collaboration_start(&squad, "prompt", "missing-ref", &[missing]),
        Err(CollaborationError::InvalidInput(_))
    ));
    let mut wrong_agent = good.clone();
    wrong_agent.agent = "codex".into();
    assert!(matches!(
        store.collaboration_start(&squad, "prompt", "wrong-agent", &[wrong_agent]),
        Err(CollaborationError::InvalidInput(_))
    ));
    let mut duplicate = good.clone();
    duplicate.skill_refs.push("skill-a".into());
    assert!(matches!(
        store.collaboration_start(&squad, "prompt", "duplicate-ref", &[duplicate]),
        Err(CollaborationError::InvalidInput(_))
    ));
    let legacy = CollaborationStepInput::deserialize(
        json!({"agent":"claude","role":"legacy","instruction":"old"}),
    )
    .unwrap();
    assert!(legacy.skill_refs.is_empty());
}

fn bind(store: &Store, run: &CollaborationRun, position: usize) -> CollaborationRun {
    let step = &run.steps[position];
    let conversation = store
        .create_conversation("step", Some(&step.agent))
        .unwrap();
    store
        .collaboration_step_start(&run.id, &step.id, &conversation.id)
        .unwrap()
}

#[test]
fn starts_with_ordered_role_snapshots_and_same_agent_can_fill_multiple_roles() {
    let (store, squad) = setup();
    let steps = [
        input("claude", "researcher", "find sources"),
        input("claude", "reviewer", "check sources"),
    ];
    let run = start(&store, &squad, "req-1", &steps);
    assert_eq!(run.status, "running");
    assert_eq!(
        run.steps.iter().map(|s| s.position).collect::<Vec<_>>(),
        [0, 1]
    );
    assert_eq!(
        run.steps
            .iter()
            .map(|s| s.role.as_str())
            .collect::<Vec<_>>(),
        ["researcher", "reviewer"]
    );
    assert_eq!(run.events[0].kind, "run_started");
    let running = bind(&store, &run, 0);
    let first = &running.steps[0];
    let second = &running.steps[1];
    let after_first = store
        .collaboration_step_finish(&run.id, &first.id, "found sources", None)
        .unwrap();
    assert_eq!(after_first.status, "running");
    assert_eq!(after_first.steps[0].output, "found sources");
    assert!(matches!(
        store.collaboration_step_start(
            &run.id,
            &second.id,
            first.conversation_id.as_deref().unwrap()
        ),
        Err(CollaborationError::InvalidInput(_))
    ));
    let running_second = bind(&store, &run, 1);
    assert_ne!(
        running_second.steps[0].conversation_id,
        running_second.steps[1].conversation_id
    );
    assert!(matches!(
        store.collaboration_step_finish(&run.id, &first.id, "old callback", Some("old error")),
        Err(CollaborationError::StaleStep)
    ));
    assert_eq!(
        store.collaboration_get(&run.id).unwrap().unwrap(),
        running_second
    );
    let complete = store
        .collaboration_step_finish(&run.id, &second.id, "checked sources", None)
        .unwrap();
    assert_eq!(complete.status, "review");
    assert!(
        complete
            .events
            .windows(2)
            .all(|pair| pair[0].id < pair[1].id)
    );
    assert_eq!(store.squad_members(&squad).unwrap(), ["claude", "codex"]);
}

#[test]
fn request_replay_and_conflict_take_precedence_over_busy() {
    let (store, squad) = setup();
    let steps = [
        input("claude", "draft", "do it"),
        input("codex", "review", "check"),
    ];
    let first = store
        .collaboration_start(&squad, "prompt", "same-id", &steps)
        .unwrap();
    let duplicate = store
        .collaboration_start(&squad, "prompt", "same-id", &steps)
        .unwrap();
    assert!(!first.duplicate);
    assert!(duplicate.duplicate);
    assert_eq!(first.run, duplicate.run);
    assert!(matches!(
        store.collaboration_start(&squad, "different", "same-id", &steps),
        Err(CollaborationError::RequestConflict)
    ));
    let mut changed = steps.clone();
    changed[1].instruction = "different".into();
    assert!(matches!(
        store.collaboration_start(&squad, "prompt", "same-id", &changed),
        Err(CollaborationError::RequestConflict)
    ));
    changed = steps.clone();
    changed.reverse();
    assert!(matches!(
        store.collaboration_start(&squad, "prompt", "same-id", &changed),
        Err(CollaborationError::RequestConflict)
    ));
    assert!(matches!(
        store.collaboration_start(&squad, "prompt", "other-id", &steps),
        Err(CollaborationError::Busy)
    ));
    assert_eq!(store.collaboration_list(&squad, 50).unwrap(), [first.run]);
}

#[test]
fn start_validates_step_count_membership_capability_and_input_bounds_atomically() {
    let (store, squad) = setup();
    assert!(matches!(
        store.collaboration_start(&squad, "p", "empty", &[]),
        Err(CollaborationError::InvalidInput(_))
    ));
    assert!(matches!(
        store.collaboration_start(&squad, "p", "outsider", &[input("gemini", "worker", "go")]),
        Err(CollaborationError::InvalidInput(_))
    ));
    assert!(matches!(
        store.collaboration_start(
            &squad,
            "p",
            "role",
            &[input("claude", &"r".repeat(129), "go")]
        ),
        Err(CollaborationError::InvalidInput(_))
    ));
    assert!(matches!(
        store.collaboration_start(
            &squad,
            "p",
            "nul",
            &[input("claude", "worker", "bad\0input")]
        ),
        Err(CollaborationError::InvalidInput(_))
    ));
    let steps = [input("claude", "worker", "")];
    for (prompt, request_id) in [
        ("é".repeat(MAX_PROMPT_BYTES / 2 + 1), "valid".to_owned()),
        ("prompt".to_owned(), "r".repeat(MAX_REQUEST_ID_BYTES + 1)),
    ] {
        assert!(matches!(
            store.collaboration_start(&squad, &prompt, &request_id, &steps),
            Err(CollaborationError::InvalidInput(_))
        ));
    }
    for step in [
        input(&"a".repeat(MAX_ID_BYTES + 1), "worker", "go"),
        input(
            "claude",
            "worker",
            &"é".repeat(MAX_INSTRUCTION_BYTES / 2 + 1),
        ),
    ] {
        assert!(matches!(
            store.collaboration_start(&squad, "p", "overlong", &[step]),
            Err(CollaborationError::InvalidInput(_))
        ));
    }
    let unsupported = store.create_squad("ACP team", &["kimi"]).unwrap();
    assert!(matches!(
        store.collaboration_start(
            &unsupported.id,
            "p",
            "unsupported",
            &[input("kimi", "worker", "go")]
        ),
        Err(CollaborationError::InvalidInput(_))
    ));
    assert!(matches!(
        store.collaboration_start(
            &squad,
            "p",
            "too-many",
            &vec![steps[0].clone(); MAX_STEPS + 1]
        ),
        Err(CollaborationError::InvalidInput(_))
    ));
    assert!(store.collaboration_list(&squad, 50).unwrap().is_empty());
    assert!(
        store
            .collaboration_list(&unsupported.id, 50)
            .unwrap()
            .is_empty()
    );

    let no_instruction = start(&store, &squad, "empty-instruction", &steps);
    assert_eq!(no_instruction.steps[0].instruction, "");
}

#[test]
fn steps_run_serially_failure_skips_remaining_and_secrets_are_not_persisted() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "fail",
        &[
            input("claude", "one", "first"),
            input("codex", "two", "second"),
            input("claude", "three", "third"),
        ],
    );
    let first = bind(&store, &run, 0);
    assert!(matches!(
        store
            .collaboration_step_start(&run.id, &run.steps[1].id, "wrong")
            .unwrap_err(),
        CollaborationError::StaleStep
    ));
    let failed = store
        .collaboration_step_finish(
            &run.id,
            &run.steps[0].id,
            "partial assistant result",
            Some("provider response API_KEY=secret"),
        )
        .unwrap();
    assert_eq!(failed.status, "failed");
    assert_eq!(failed.steps[0].status, "failed");
    assert_eq!(failed.steps[0].output, "partial assistant result");
    assert!(!failed.steps[0].error.contains("secret"));
    assert_eq!(
        failed.steps[1..]
            .iter()
            .map(|s| s.status.as_str())
            .collect::<Vec<_>>(),
        ["skipped", "skipped"]
    );
    assert!(
        failed
            .events
            .iter()
            .all(|e| !e.note.contains("provider response") && !e.note.contains("API_KEY"))
    );
    assert!(matches!(
        store.collaboration_step_finish(&run.id, &run.steps[1].id, "late", None),
        Err(CollaborationError::StaleStep)
    ));
    assert_eq!(first.steps[0].status, "running");
}

#[test]
fn failure_after_cancellation_stays_failed_and_records_normalization_truncation() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "cancel-then-fail",
        &[
            input("claude", "worker", "work"),
            input("codex", "reviewer", "check"),
        ],
    );
    bind(&store, &run, 0);
    store.collaboration_cancel(&run.id).unwrap();
    // Raw input is below the bound; NUL replacement alone causes truncation.
    let output = "\0".repeat(MAX_OUTPUT_BYTES / 2);
    assert!(output.len() < MAX_OUTPUT_BYTES);
    let failed = store
        .collaboration_step_finish(&run.id, &run.steps[0].id, &output, Some("provider-secret"))
        .unwrap();
    assert_eq!(failed.status, "failed");
    assert!(failed.cancel_requested);
    assert_eq!(failed.steps[0].status, "failed");
    assert_eq!(failed.steps[1].status, "skipped");
    assert_eq!(
        failed.steps[0].output,
        "�".repeat(MAX_OUTPUT_BYTES / "�".len())
    );
    assert!(failed.steps[0].output.len() <= MAX_OUTPUT_BYTES);
    assert_eq!(
        failed
            .events
            .iter()
            .find(|event| event.kind == "step_failed")
            .unwrap()
            .note,
        "Step failed. Stored partial output was truncated."
    );
    assert_eq!(failed.events.last().unwrap().kind, "failed");
    assert!(!failed.events.iter().any(|event| event.kind == "cancelled"));
    assert!(matches!(
        store.collaboration_cancel(&run.id),
        Err(CollaborationError::InvalidTransition)
    ));
    assert_eq!(store.collaboration_get(&run.id).unwrap().unwrap(), failed);
}

#[test]
fn output_normalization_truncation_is_audited_without_error() {
    for (case, output, truncated) in [
        ("expands", "\0".repeat(MAX_OUTPUT_BYTES / 2), true),
        ("fits", "before\0after".to_owned(), false),
    ] {
        let (store, squad) = setup();
        let run = start(&store, &squad, case, &[input("claude", "worker", "")]);
        bind(&store, &run, 0);
        let completed = store
            .collaboration_step_finish(&run.id, &run.steps[0].id, &output, None)
            .unwrap();
        assert_eq!(completed.status, "review");
        assert!(!completed.steps[0].output.contains('\0'));
        assert!(completed.steps[0].output.len() <= MAX_OUTPUT_BYTES);
        let event = completed
            .events
            .iter()
            .find(|event| event.kind == "step_finished")
            .unwrap();
        assert_eq!(event.note.contains("truncated"), truncated);
    }
}

#[test]
fn setup_failure_may_fail_pending_step_and_conversation_binding_is_validated() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "setup-fail",
        &[input("claude", "worker", "do it")],
    );
    assert!(matches!(
        store.collaboration_step_start(&run.id, &run.steps[0].id, "missing"),
        Err(CollaborationError::InvalidInput(_))
    ));
    let result = store
        .collaboration_step_finish(
            &run.id,
            &run.steps[0].id,
            "discard",
            Some("sensitive failure details"),
        )
        .unwrap();
    assert_eq!(result.status, "failed");
    assert_eq!(
        result.steps[0].error,
        "The collaboration step could not be started."
    );
    assert!(!result.steps[0].error.contains("sensitive"));
}

#[test]
fn cancellation_between_steps_is_immediate_and_during_step_waits_for_callback() {
    let (store, squad) = setup();
    let between = start(
        &store,
        &squad,
        "cancel-between",
        &[
            input("claude", "one", "first"),
            input("codex", "two", "second"),
        ],
    );
    bind(&store, &between, 0);
    let first_done = store
        .collaboration_step_finish(&between.id, &between.steps[0].id, "done", None)
        .unwrap();
    assert_eq!(first_done.steps[0].status, "done");
    let cancelled = store.collaboration_cancel(&between.id).unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(cancelled.cancel_requested);
    assert_eq!(cancelled.steps[1].status, "skipped");
    assert!(matches!(
        store.collaboration_step_start(&between.id, &between.steps[1].id, "late"),
        Err(CollaborationError::StaleStep)
    ));

    let running = start(
        &store,
        &squad,
        "cancel-running",
        &[
            input("claude", "one", "first"),
            input("codex", "two", "second"),
        ],
    );
    bind(&store, &running, 0);
    let requested = store.collaboration_cancel(&running.id).unwrap();
    assert_eq!(requested.status, "running");
    assert!(requested.cancel_requested);
    assert_eq!(store.collaboration_cancel(&running.id).unwrap(), requested);
    assert!(matches!(
        store.collaboration_start(
            &squad,
            "prompt",
            "blocked-until-return",
            &[input("claude", "worker", "")]
        ),
        Err(CollaborationError::Busy)
    ));
    let cancelled = store
        .collaboration_step_finish(&running.id, &running.steps[0].id, "complete", None)
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(cancelled.steps[0].status, "done");
    assert_eq!(cancelled.steps[1].status, "skipped");
    assert!(matches!(
        store.collaboration_review(&running.id, true, None),
        Err(CollaborationError::InvalidTransition)
    ));
}

#[test]
fn review_accept_or_reject_is_first_decision_only_and_reject_requires_reason() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "review",
        &[input("claude", "worker", "do it")],
    );
    bind(&store, &run, 0);
    store
        .collaboration_step_finish(&run.id, &run.steps[0].id, "result", None)
        .unwrap();
    assert!(matches!(
        store.collaboration_review(&run.id, false, Some("  ")),
        Err(CollaborationError::InvalidInput(_))
    ));
    let accepted = store.collaboration_review(&run.id, true, None).unwrap();
    assert_eq!(accepted.status, "done");
    assert_eq!(accepted.events.last().unwrap().kind, "done");
    assert!(matches!(
        store.collaboration_review(&run.id, false, Some("change")),
        Err(CollaborationError::InvalidTransition)
    ));
    assert!(matches!(
        store.collaboration_step_finish(&run.id, &run.steps[0].id, "late", Some("failure")),
        Err(CollaborationError::StaleStep)
    ));

    let rejected = start(
        &store,
        &squad,
        "reject",
        &[input("claude", "worker", "again")],
    );
    bind(&store, &rejected, 0);
    store
        .collaboration_step_finish(&rejected.id, &rejected.steps[0].id, "result", None)
        .unwrap();
    let rejected = store
        .collaboration_review(&rejected.id, false, Some("Needs sources"))
        .unwrap();
    assert_eq!(rejected.status, "rejected");
    assert_eq!(rejected.events.last().unwrap().note, "Needs sources");
}

#[test]
fn output_is_utf8_bounded_and_run_serializes_with_camel_case() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "output",
        &[input("claude", "worker", "do it")],
    );
    bind(&store, &run, 0);
    let output = format!("{}é", "x".repeat(MAX_OUTPUT_BYTES - 1));
    let done = store
        .collaboration_step_finish(&run.id, &run.steps[0].id, &output, None)
        .unwrap();
    assert_eq!(done.steps[0].output.len(), MAX_OUTPUT_BYTES - 1);
    let value = serde_json::to_value(&done).unwrap();
    assert_eq!(value["squadId"], squad);
    assert_eq!(value["requestId"], "output");
    assert_eq!(value["cancelRequested"], false);
    assert!(value["createdAt"].is_i64());
    assert!(value["steps"][0]["conversationId"].is_string());
    assert_eq!(
        value["events"][0].get("stepId"),
        Some(&serde_json::Value::Null)
    );
    assert_eq!(
        serde_json::from_value::<CollaborationRun>(value).unwrap(),
        done
    );
}

#[test]
fn recovery_fails_orphaned_runs_skips_pending_and_is_idempotent() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "recovery",
        &[
            input("claude", "one", "first"),
            input("codex", "two", "second"),
        ],
    );
    bind(&store, &run, 0);
    assert_eq!(store.collaboration_recover_interrupted().unwrap(), 1);
    let recovered = store.collaboration_get(&run.id).unwrap().unwrap();
    // A restart is never reported as success, and an unknown delivery is never replayed.
    assert_eq!(recovered.status, "needs_attention");
    assert_eq!(recovered.steps[0].status, "failed");
    assert!(recovered.steps[0].error.contains("unknown"));
    assert_eq!(recovered.steps[1].status, "pending");
    assert_eq!(recovered.events.last().unwrap().kind, "needs_attention");
    assert!(matches!(
        store.collaboration_resume(&run.id),
        Err(CollaborationError::InvalidTransition)
    ));
    assert!(matches!(
        store.collaboration_step_finish(&run.id, &run.steps[0].id, "late", None),
        Err(CollaborationError::StaleStep)
    ));
    // Idempotent second startup.
    assert_eq!(store.collaboration_recover_interrupted().unwrap(), 0);
    let cancelled = store
        .collaboration_cancel_with_reason(&run.id, Some("未知投递，人工终止"))
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(cancelled.steps[1].status, "skipped");
    assert!(cancelled.cancel_reason.contains("未知投递"));
}

#[test]
fn recovery_pauses_runs_without_an_executor_and_resume_continues_from_the_snapshot() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "recovery-paused",
        &[
            input("claude", "one", "first"),
            input("codex", "two", "second"),
        ],
    );
    bind(&store, &run, 0);
    let between = store
        .collaboration_step_finish(&run.id, &run.steps[0].id, "finished first", None)
        .unwrap();
    assert_eq!(between.status, "running");
    assert_eq!(store.collaboration_recover_interrupted().unwrap(), 1);
    let paused = store.collaboration_get(&run.id).unwrap().unwrap();
    assert_eq!(paused.status, "paused");
    assert_eq!(paused.steps[0].status, "done");
    assert_eq!(paused.steps[0].output, "finished first");
    assert_eq!(paused.steps[1].status, "pending");
    assert_eq!(paused.events.last().unwrap().kind, "paused");
    assert_eq!(store.collaboration_recover_interrupted().unwrap(), 0);

    let resumed = store.collaboration_resume(&run.id).unwrap();
    assert_eq!(resumed.status, "running");
    assert_eq!(resumed.steps[0].output, "finished first");
    assert_eq!(resumed.steps[1].status, "pending");
    assert_eq!(resumed.events.last().unwrap().kind, "resumed");
    let next = bind(&store, &resumed, 1);
    assert_eq!(next.steps[1].status, "running");
}

#[test]
fn paused_state_is_stored_as_a_flag_so_legacy_status_checks_stay_valid() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "pause-flag",
        &[input("claude", "one", "first")],
    );
    bind(&store, &run, 0);
    let paused = store.collaboration_pause(&run.id, None).unwrap();
    assert_eq!(paused.status, "paused");
    let (raw, flag): (String, String) = store
        .conn
        .query_row(
            "SELECT status,run_flag FROM collaboration_runs WHERE id=?1",
            [&run.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(raw, "running", "paused must not need a new status value");
    assert_eq!(flag, "paused");
    // Terminal transitions clear the flag so the visible state is the stored one.
    let review = store
        .collaboration_step_finish(&run.id, &run.steps[0].id, "kept", None)
        .unwrap();
    assert_eq!(review.status, "review");
    assert_eq!(review.steps[0].status, "done");
    assert_eq!(review.steps[0].output, "kept");
    assert_eq!(review.events.last().unwrap().kind, "review");
    assert!(matches!(
        store.collaboration_resume(&run.id),
        Err(CollaborationError::InvalidTransition)
    ));
    assert_eq!(store.collaboration_recover_interrupted().unwrap(), 0);
    assert_eq!(store.collaboration_get(&run.id).unwrap().unwrap(), review);
    let next = start(
        &store,
        &squad,
        "after-paused-review",
        &[input("claude", "one", "first")],
    );
    assert_eq!(next.status, "running");
    let flag: String = store
        .conn
        .query_row(
            "SELECT run_flag FROM collaboration_runs WHERE id=?1",
            [&run.id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(flag.is_empty());
}

#[test]
fn pause_blocks_new_steps_keeps_outputs_and_repeats_idempotently() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "pause",
        &[
            input("claude", "one", "first"),
            input("codex", "two", "second"),
        ],
    );
    bind(&store, &run, 0);
    let paused = store
        .collaboration_pause(&run.id, Some("维护窗口"))
        .unwrap();
    assert_eq!(paused.status, "paused");
    assert_eq!(paused.steps[0].status, "running");
    assert_eq!(paused.events.last().unwrap().note, "维护窗口");
    // Repeating pause changes nothing and appends no second event.
    let repeated = store.collaboration_pause(&run.id, None).unwrap();
    assert_eq!(repeated, paused);
    // A paused run must refuse to dispatch the next step.
    assert!(matches!(
        store.collaboration_step_start(&run.id, &run.steps[1].id, "conv-late"),
        Err(CollaborationError::StaleStep)
    ));
    let finished = store
        .collaboration_step_finish(&run.id, &run.steps[0].id, "kept output", None)
        .unwrap();
    assert_eq!(finished.status, "paused");
    assert_eq!(finished.steps[0].output, "kept output");
    assert_eq!(finished.steps[1].status, "pending");
    assert_eq!(finished.events.last().unwrap().kind, "paused");

    let resumed = store.collaboration_resume(&run.id).unwrap();
    assert_eq!(resumed.status, "running");
    assert_eq!(resumed.steps[0].output, "kept output");
    let second = bind(&store, &resumed, 1);
    assert_eq!(second.steps[1].status, "running");
    // Repeating resume while running is a no-op, not an error.
    assert_eq!(
        store.collaboration_resume(&run.id).unwrap().status,
        "running"
    );
}

#[test]
fn resume_refuses_to_redispatch_a_step_that_is_still_in_flight() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "resume-busy",
        &[input("claude", "one", "first")],
    );
    bind(&store, &run, 0);
    store.collaboration_pause(&run.id, None).unwrap();
    assert!(matches!(
        store.collaboration_resume(&run.id),
        Err(CollaborationError::Busy)
    ));
    let unchanged = store.collaboration_get(&run.id).unwrap().unwrap();
    assert_eq!(unchanged.status, "paused");
    assert_eq!(unchanged.steps[0].status, "running");
}

#[test]
fn cancel_is_terminal_keeps_the_reason_and_rejects_resume_and_pause() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "cancel-terminal",
        &[
            input("claude", "one", "first"),
            input("codex", "two", "second"),
        ],
    );
    bind(&store, &run, 0);
    let finished = store
        .collaboration_step_finish(&run.id, &run.steps[0].id, "done", None)
        .unwrap();
    assert_eq!(finished.status, "running");
    let cancelled = store
        .collaboration_cancel_with_reason(&run.id, Some("需求取消"))
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(cancelled.cancel_requested);
    assert_eq!(cancelled.cancel_reason, "需求取消");
    assert_eq!(cancelled.steps[0].status, "done");
    assert_eq!(cancelled.steps[1].status, "skipped");
    // Repeated cancel is idempotent; resume and pause are refused after termination.
    assert_eq!(store.collaboration_cancel(&run.id).unwrap(), cancelled);
    assert!(matches!(
        store.collaboration_resume(&run.id),
        Err(CollaborationError::InvalidTransition)
    ));
    assert!(matches!(
        store.collaboration_pause(&run.id, None),
        Err(CollaborationError::InvalidTransition)
    ));
    assert_eq!(
        store.collaboration_get(&run.id).unwrap().unwrap(),
        cancelled
    );
}

#[test]
fn pause_and_cancel_are_rejected_once_a_run_is_awaiting_review() {
    let (store, squad) = setup();
    let run = start(
        &store,
        &squad,
        "terminal",
        &[input("claude", "one", "first")],
    );
    bind(&store, &run, 0);
    let review = store
        .collaboration_step_finish(&run.id, &run.steps[0].id, "final", None)
        .unwrap();
    assert_eq!(review.status, "review");
    assert!(matches!(
        store.collaboration_pause(&run.id, None),
        Err(CollaborationError::InvalidTransition)
    ));
    assert!(matches!(
        store.collaboration_cancel(&run.id),
        Err(CollaborationError::InvalidTransition)
    ));
    assert!(matches!(
        store.collaboration_resume(&run.id),
        Err(CollaborationError::InvalidTransition)
    ));
}

#[test]
fn list_is_bounded_and_newest_first_and_review_does_not_hold_running_slot() {
    let (store, squad) = setup();
    let steps = [input("claude", "worker", "do")];
    let mut ids = Vec::new();
    for index in 0..=MAX_RUNS {
        let run = start(&store, &squad, &format!("req-{index}"), &steps);
        bind(&store, &run, 0);
        store
            .collaboration_step_finish(&run.id, &run.steps[0].id, "done", None)
            .unwrap();
        ids.push(run.id);
    }
    // Force identical timestamps to exercise the deterministic insertion-order tie break.
    store
        .conn
        .execute("UPDATE collaboration_runs SET created_at=1", [])
        .unwrap();
    let listed = store.collaboration_list(&squad, usize::MAX).unwrap();
    assert_eq!(listed.len(), MAX_RUNS);
    assert!(listed.iter().all(|run| run.status == "review"));
    assert!(
        listed
            .iter()
            .map(|run| &run.id)
            .eq(ids.iter().rev().take(MAX_RUNS))
    );
    assert_eq!(store.collaboration_list(&squad, 0).unwrap(), listed[..1]);
}

#[test]
fn migration_preserves_legacy_squad_and_collaboration_history_on_reopen() {
    let path =
        std::env::temp_dir().join(format!("agker-collaboration-{}.db", uuid::Uuid::new_v4()));
    let db = path.to_str().unwrap();
    {
        let conn = Connection::open(db).unwrap();
        conn.execute_batch(crate::MIGRATIONS).unwrap();
        conn.execute_batch(
            "INSERT INTO squads VALUES('legacy','Legacy team',1);
             INSERT INTO squad_members VALUES('legacy','claude',0);",
        )
        .unwrap();
    }
    let steps = [input("claude", "worker", "do")];
    let run = {
        let store = Store::open(db).unwrap();
        let squad = store.get_squad("legacy").unwrap().unwrap();
        assert_eq!(squad.name, "Legacy team");
        assert_eq!(squad.members, ["claude"]);
        let project = store.save_project("Legacy", "/legacy/project").unwrap();
        store
            .set_squad_project("legacy", &project.id, "/legacy/project")
            .unwrap();
        assert!(store.collaboration_list(&squad.id, 50).unwrap().is_empty());
        let run = start(&store, &squad.id, "legacy-run", &steps);
        bind(&store, &run, 0);
        store
            .collaboration_step_finish(&run.id, &run.steps[0].id, "result", None)
            .unwrap()
    };
    {
        let store = Store::open(db).unwrap();
        assert_eq!(store.squad_members("legacy").unwrap(), ["claude"]);
        let replay = store
            .collaboration_start("legacy", "prompt", "legacy-run", &steps)
            .unwrap();
        assert!(replay.duplicate);
        assert_eq!(replay.run, run);
        assert_eq!(store.collaboration_recover_interrupted().unwrap(), 0);
    }
    std::fs::remove_file(path).unwrap();
}

#[test]
fn serde_input_is_camel_case_and_rejects_unknown_fields() {
    let parsed: CollaborationStepInput =
        serde_json::from_value(json!({"agent":"claude","role":"worker","instruction":"do"}))
            .unwrap();
    assert_eq!(parsed.agent, "claude");
    assert!(
        serde_json::from_value::<CollaborationStepInput>(
            json!({"agent":"claude","role":"worker","instruction":"do","extra":true})
        )
        .is_err()
    );
}
