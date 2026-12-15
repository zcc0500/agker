//! Local WebSocket gateway exercising the real conversation runner with a fake CLI.
use super::*;
use crate::conversation_runtime;
use agker_store::{
    Store,
    model_routing::{AgentModelRoute, ProviderSave},
};
use axum::{Router, routing::get};
use futures_util::{SinkExt, StreamExt};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

const TOKEN: &str = "collaboration-fixture-token";
const FIRST_OUTPUT: &str = "first output reference #317";
const PROVIDER_ERROR: &str = "private fixture provider diagnostic";
const DEADLINE: Duration = Duration::from_secs(5);

struct Fixture {
    root: PathBuf,
    app: App,
    squad: String,
    _owner: fs::File,
    project_path: PathBuf,
}

impl Fixture {
    async fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("agker-collaboration-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("workspaces")).unwrap();
        let owner = conversation_runtime::claim_gateway_home(&root).unwrap();
        let program = root.join("fixture-cli");
        fs::write(&program, format!(r##"#!/bin/sh
printf '%s\n' 'started' >> "$0.calls"
printf '%s\n' "$PWD" >> "$0.cwd"
printf '%s|%s|%s|%s\n' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" "$ANTHROPIC_MODEL" "$CLAUDE_CONFIG_DIR" >> "$0.env"
for prompt do :; done
case "$prompt" in
  *'Current step role (frozen data):
Producer'*)
    printf '%s\n' '{{"type":"content_block_delta","delta":{{"text":"{FIRST_OUTPUT}"}}}}'
    : > "$0.ready"
    i=0
    while [ ! -f "$0.release" ] && [ "$i" -lt 500 ]; do
        sleep 0.01
        i=$((i+1))
    done
    case "$prompt" in
      *'logical failure'*) printf '%s\n' '{{"type":"result","is_error":true,"result":"{PROVIDER_ERROR}"}}' ;;
      *'missing result'*) : ;;
      *'nonzero exit'*) exit 7 ;;
      *'late pipe'*)
        printf '%s\n' '{{"type":"result","is_error":false,"result":"{FIRST_OUTPUT}"}}'
        (
          i=0
          while [ ! -f "$0.release-late" ] && [ "$i" -lt 500 ]; do
            sleep 0.01
            i=$((i+1))
          done
          printf '%s\n' '{{"type":"system","subtype":"init","session_id":"late-pipe-session"}}'
          : > "$0.late-written"
        ) & ;;
      *) printf '%s\n' '{{"type":"result","is_error":false,"result":"{FIRST_OUTPUT}"}}' ;;
    esac ;;
  *'Current step role (frozen data):
Reviewer'*)
    case "$prompt" in
      *'Frozen reviewer instruction'*'untrusted reference material'*'{FIRST_OUTPUT}'*)
        printf '%s\n' '{{"type":"result","is_error":false,"result":"reviewer received handoff"}}' ;;
      *) printf '%s\n' '{{"type":"result","is_error":true,"result":"missing handoff"}}' ;;
    esac ;;
  *) exit 9 ;;
esac
"##)).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
        let store = Store::open(root.join("fixture.db").to_str().unwrap()).unwrap();
        let squad = store
            .create_squad("Fixture squad", &["claude", "kimi"])
            .unwrap()
            .id;
        let project_path = root.join("workspaces").join("fixture project");
        fs::create_dir(&project_path).unwrap();
        let app = App {
            port: 0,
            home: root.clone(),
            workspace_roots: Vec::new(),
            token: Arc::new(TOKEN.into()),
            public_dir: Arc::new(String::new()),
            store: Arc::new(Mutex::new(store)),
            proxy: Arc::new(Mutex::new(None)),
            installing: Arc::new(Mutex::new(Default::default())),
            commands: agker_agentd::commands::CommandManager::default(),
            turn_fixture: Some(Arc::new(program)),
        };
        let project = crate::workspace::dispatch(
            &app,
            "projects.add",
            &json!({"token":TOKEN,"confirm":true,"name":"fixture project","path":project_path}),
        )
        .await
        .unwrap();
        let project_id = project["id"].as_str().unwrap();
        crate::collaboration_runtime::dispatch(
            &app,
            "squads.setProject",
            &json!({"token":TOKEN,"squadId":squad,"projectId":project_id}),
        )
        .unwrap();
        Self {
            root,
            app,
            squad,
            _owner: owner,
            project_path,
        }
    }

    fn launch(&self, request_id: &str, prompt: &str) -> Value {
        json!({"squadId":self.squad,"prompt":prompt,"requestId":request_id,"steps":[
            {"agent":"claude","role":"Producer","instruction":"Frozen producer instruction"},
            {"agent":"claude","role":"Reviewer","instruction":"Frozen reviewer instruction"},
        ]})
    }

    fn release(&self) {
        fs::write(self.root.join("fixture-cli.release"), "").unwrap();
    }

    fn release_late_pipe(&self) {
        fs::write(self.root.join("fixture-cli.release-late"), "").unwrap();
    }

    fn launches(&self) -> usize {
        fs::read_to_string(self.root.join("fixture-cli.calls"))
            .unwrap_or_default()
            .lines()
            .count()
    }

    fn bind_saved_route(&self) {
        let store = self.app.store.lock().unwrap();
        let provider = store
            .save_provider(&ProviderSave {
                id: None,
                name: "isolated fixture provider".into(),
                base_url: "https://provider.invalid/v1".into(),
                upstream_kind: "anthropic".into(),
                api_key: "per-agent-fixture-key".into(),
                enabled: true,
            })
            .unwrap();
        store
            .set_agent_model_route(&AgentModelRoute {
                agent: "claude".into(),
                provider_id: provider.id,
                model_id: "per-agent-fixture-model".into(),
            })
            .unwrap();
    }

    async fn wait_for_cli(&self) {
        tokio::time::timeout(DEADLINE, async {
            while !self.root.join("fixture-cli.ready").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fixture CLI must reach its hold point");
    }

    async fn server(&self) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = Router::new()
            .route("/rpc", get(crate::rpc))
            .with_state(self.app.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (format!("ws://{addr}/rpc"), server)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn rpc(client: &mut Client, method: &str, mut params: Value, token: Option<&str>) -> Value {
    if let Some(token) = token {
        params["token"] = json!(token);
    }
    // Calls are serial on each socket and none of these methods subscribe to chat events.
    client
        .send(Message::Text(
            json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let frame = tokio::time::timeout(DEADLINE, client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let response: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(response["id"], 1);
    response
}

async fn result(client: &mut Client, method: &str, params: Value) -> Value {
    let response = rpc(client, method, params, Some(TOKEN)).await;
    assert!(response.get("error").is_none(), "{method}: {response}");
    response["result"].clone()
}

async fn wait_run(client: &mut Client, run_id: &str) -> Value {
    tokio::time::timeout(DEADLINE, async {
        loop {
            let run = result(client, "squads.getRun", json!({"runId":run_id})).await;
            if run["status"] != "running" {
                return run;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("collaboration must reach terminal or review state")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn websocket_run_handoff_is_idempotent_and_disconnect_safe() {
    let f = Fixture::new().await;
    let (url, server) = f.server().await;
    let (mut client, _) = connect_async(&url).await.unwrap();
    for method in [
        "squads.run",
        "squads.listRuns",
        "squads.getRun",
        "squads.cancel",
        "squads.pause",
        "squads.resume",
        "squads.review",
    ] {
        for token in [None, Some("wrong")] {
            assert_eq!(
                rpc(&mut client, method, json!({}), token).await["error"]["code"],
                -32010
            );
        }
    }
    for agent in ["kimi", "codex"] {
        let mut invalid = f.launch("r-invalid", "fixture goal");
        invalid["steps"][0]["agent"] = json!(agent);
        assert_eq!(
            rpc(&mut client, "squads.run", invalid, Some(TOKEN)).await["error"]["code"],
            -32602
        );
    }
    let input = f.launch("r1", "fixture goal");
    let accepted = tokio::time::timeout(
        Duration::from_secs(1),
        result(&mut client, "squads.run", input.clone()),
    )
    .await
    .expect("run must acknowledge before the held CLI exits");
    let id = accepted["run"]["id"].as_str().unwrap();
    assert_eq!(accepted["accepted"], true);
    assert_eq!(accepted["duplicate"], false);
    assert_eq!(accepted["run"]["requestId"], "r1");
    assert_eq!(accepted["run"]["squadId"], f.squad);
    f.wait_for_cli().await;
    let (mut second, _) = connect_async(&url).await.unwrap();
    let duplicate = result(&mut second, "squads.run", input.clone()).await;
    assert_eq!(duplicate["duplicate"], true);
    assert_eq!(duplicate["run"]["id"], id);
    assert_eq!(
        rpc(
            &mut second,
            "squads.run",
            f.launch("r1", "changed input"),
            Some(TOKEN)
        )
        .await["error"]["code"],
        -32602
    );
    assert_eq!(
        rpc(
            &mut client,
            "squads.run",
            f.launch("r2", "busy"),
            Some(TOKEN)
        )
        .await["error"]["code"],
        -32009
    );
    assert_eq!(
        rpc(
            &mut client,
            "squads.review",
            json!({"runId":id,"decision":"accept"}),
            Some(TOKEN)
        )
        .await["error"]["code"],
        -32009
    );
    assert_eq!(f.launches(), 1);
    client.close(None).await.unwrap();
    second.close(None).await.unwrap();
    f.release();

    let (mut reconnected, _) = connect_async(&url).await.unwrap();
    let run = wait_run(&mut reconnected, id).await;
    assert_eq!(run["status"], "review");
    assert_eq!(f.launches(), 2);
    let first = &run["steps"][0];
    let next = &run["steps"][1];
    assert_ne!(first["id"], next["id"]);
    assert_ne!(first["conversationId"], next["conversationId"]);
    assert_eq!(first["output"], FIRST_OUTPUT);
    assert_eq!(next["output"], "reviewer received handoff");
    let events = run["events"].as_array().unwrap();
    assert!(
        events
            .windows(2)
            .all(|w| w[0]["id"].as_i64() < w[1]["id"].as_i64())
    );
    for step in [first, next] {
        let chat = result(
            &mut reconnected,
            "conversations.history",
            json!({"conversationId":step["conversationId"]}),
        )
        .await;
        assert_eq!(chat["run"]["status"], "completed");
        let project = f
            .app
            .store
            .lock()
            .unwrap()
            .get_conversation_configuration(step["conversationId"].as_str().unwrap())
            .unwrap();
        assert!(project.is_none_or(|config| config.project_id.is_none()));
    }
    let listed = result(
        &mut reconnected,
        "squads.listRuns",
        json!({"squadId":f.squad,"limit":1}),
    )
    .await;
    assert_eq!(listed, json!([run]));
    let duplicate = result(&mut reconnected, "squads.run", input).await;
    assert_eq!(duplicate["duplicate"], true);
    assert_eq!(duplicate["run"]["status"], "review");
    assert!(
        rpc(
            &mut reconnected,
            "squads.review",
            json!({"runId":id,"decision":"reject","note":"  "}),
            Some(TOKEN)
        )
        .await
        .get("error")
        .is_some()
    );
    let review = result(
        &mut reconnected,
        "squads.review",
        json!({"runId":id,"decision":"accept","note":"reviewed"}),
    )
    .await;
    assert_eq!(review["status"], "done");
    assert!(
        rpc(
            &mut reconnected,
            "squads.review",
            json!({"runId":id,"decision":"reject","note":"late"}),
            Some(TOKEN)
        )
        .await
        .get("error")
        .is_some()
    );
    assert_eq!(f.launches(), 2);
    reconnected.close(None).await.unwrap();
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_persists_failures_and_cancel_waits_for_the_running_cli() {
    let f = Fixture::new().await;
    let (url, server) = f.server().await;
    let (mut client, _) = connect_async(&url).await.unwrap();
    let started = result(
        &mut client,
        "squads.run",
        f.launch("cancel", "fixture goal"),
    )
    .await;
    let id = started["run"]["id"].as_str().unwrap();
    f.wait_for_cli().await;
    let cancel = result(&mut client, "squads.cancel", json!({"runId":id})).await;
    assert_eq!(cancel["status"], "running");
    assert_eq!(cancel["cancelRequested"], true);
    assert_eq!(cancel["steps"][0]["status"], "running");
    assert_eq!(cancel["steps"][1]["status"], "pending");
    assert_eq!(f.launches(), 1);
    f.release();
    let cancelled = wait_run(&mut client, id).await;
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["steps"][0]["output"], FIRST_OUTPUT);
    assert_eq!(cancelled["steps"][1]["status"], "skipped");
    assert!(cancelled["steps"][1]["conversationId"].is_null());
    assert!(
        f.app
            .store
            .lock()
            .unwrap()
            .collaboration_step_finish(
                id,
                cancelled["steps"][0]["id"].as_str().unwrap(),
                "late write",
                None
            )
            .is_err()
    );
    assert_eq!(f.launches(), 1);

    for (index, prompt) in ["logical failure", "missing result", "nonzero exit"]
        .into_iter()
        .enumerate()
    {
        let started = result(&mut client, "squads.run", f.launch(prompt, prompt)).await;
        let run = wait_run(&mut client, started["run"]["id"].as_str().unwrap()).await;
        assert_eq!(run["status"], "failed", "{prompt}");
        assert_eq!(run["steps"][0]["status"], "failed");
        assert_eq!(run["steps"][0]["output"], FIRST_OUTPUT);
        assert_eq!(run["steps"][1]["status"], "skipped");
        assert!(run["steps"][1]["conversationId"].is_null());
        let chat = result(
            &mut client,
            "conversations.history",
            json!({"conversationId":run["steps"][0]["conversationId"]}),
        )
        .await;
        assert_eq!(chat["run"]["status"], "failed");
        assert!(!run.to_string().contains(PROVIDER_ERROR));
        assert!(!chat.to_string().contains(PROVIDER_ERROR));
        assert_eq!(f.launches(), index + 2);
    }
    let started = result(
        &mut client,
        "squads.run",
        f.launch("reject", "fixture goal"),
    )
    .await;
    let id = started["run"]["id"].as_str().unwrap();
    assert_eq!(wait_run(&mut client, id).await["status"], "review");
    let rejected = result(
        &mut client,
        "squads.review",
        json!({"runId":id,"decision":"reject","note":"needs revision"}),
    )
    .await;
    assert_eq!(rejected["status"], "rejected");
    assert!(rejected.to_string().contains("needs revision"));
    client.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn startup_recovery_marks_unknown_delivery_and_rejects_late_writes() {
    let f = Fixture::new().await;
    let path = f.root.join("fixture.db");
    let input = f.launch("interrupted", "recover fixture");
    let (run_id, step_id, cid) = {
        let store = f.app.store.lock().unwrap();
        let started = store
            .collaboration_start(
                &f.squad,
                "recover fixture",
                "interrupted",
                &parse_steps(&input).unwrap(),
            )
            .unwrap()
            .run;
        let cid = store
            .create_conversation("linked fixture", Some("claude"))
            .unwrap()
            .id;
        let step_id = &started.steps[0].id;
        store
            .collaboration_step_start(&started.id, step_id, &cid)
            .unwrap();
        store
            .chat_begin(&cid, "running before restart", None, "")
            .unwrap();
        (started.id, step_id.clone(), cid)
    };
    // Use the same recovery entry point as gateway startup, opening the fixture
    // database again under its exclusive owner lock, with no CLI spawned.
    let reopened = Store::open(path.to_str().unwrap()).unwrap();
    crate::recover_interrupted(&reopened).unwrap();
    crate::recover_interrupted(&reopened).unwrap();
    assert!(
        reopened
            .collaboration_step_finish(&run_id, &step_id, "late success", None)
            .is_err()
    );
    assert_eq!(
        reopened
            .chat_history(&cid, 0, 100)
            .unwrap()
            .run
            .unwrap()
            .status,
        "failed"
    );
    *f.app.store.lock().unwrap() = reopened;
    let (url, server) = f.server().await;
    let (mut client, _) = connect_async(&url).await.unwrap();
    let duplicate = result(&mut client, "squads.run", input).await;
    assert_eq!(duplicate["duplicate"], true);
    let run = &duplicate["run"];
    assert_eq!(run["id"], run_id);
    assert_eq!(run["status"], "needs_attention");
    assert_eq!(run["steps"][0]["conversationId"], cid);
    assert_eq!(run["steps"][0]["status"], "failed");
    assert_eq!(run["steps"][1]["status"], "pending");
    assert!(
        run["steps"][0]["error"]
            .as_str()
            .unwrap()
            .contains("unknown")
    );
    assert_eq!(f.launches(), 0);
    client.close(None).await.unwrap();
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn collaboration_ignores_project_rebinding_and_uses_private_per_agent_route() {
    let f = Fixture::new().await;
    f.bind_saved_route();
    f.release();
    let claim = {
        let store = f.app.store.lock().unwrap();
        let conversation = store
            .create_conversation("project race", Some("claude"))
            .unwrap();
        // Simulate an authenticated client rebinding the linked conversation
        // before its worker starts. This invalid project must never be resolved.
        let project = store
            .save_project("must not inherit", "/missing-collaboration-fixture-project")
            .unwrap();
        store
            .set_conversation_project(&conversation.id, Some(&project.id))
            .unwrap();
        store
            .chat_begin(&conversation.id, "fixture", None, "")
            .unwrap()
    };
    let output = conversation_runtime::run_collaboration_step(
        f.app.clone(),
        claim,
        "Current step role (frozen data):\nProducer".into(),
        f.squad.clone(),
        Some(f.project_path.to_string_lossy().into_owned()),
    )
    .await
    .unwrap();
    assert_eq!(output, (FIRST_OUTPUT.into(), false));
    assert!(
        !fs::read_to_string(f.root.join("fixture-cli.cwd"))
            .unwrap()
            .contains("missing-collaboration")
    );
    let (url, server) = f.server().await;
    let (mut client, _) = connect_async(&url).await.unwrap();
    let started = result(
        &mut client,
        "squads.run",
        f.launch("routes", "fixture goal"),
    )
    .await;
    let run = wait_run(&mut client, started["run"]["id"].as_str().unwrap()).await;
    assert_eq!(run["status"], "review");
    let environments = fs::read_to_string(f.root.join("fixture-cli.env")).unwrap();
    let rows: Vec<Vec<&str>> = environments
        .lines()
        .map(|row| row.split('|').collect())
        .collect();
    assert_eq!(rows.len(), 3);
    for row in &rows {
        assert!(row[0].starts_with("http://127.0.0.1:"));
        assert!(!row[1].is_empty());
        assert_ne!(row[1], "per-agent-fixture-key");
        assert_eq!(row[2], "per-agent-fixture-model");
    }
    assert_ne!(rows[1][0], rows[2][0]);
    assert_ne!(rows[1][1], rows[2][1]);
    assert_ne!(rows[1][3], rows[2][3]);
    assert!(!run.to_string().contains(rows[1][1]));
    assert!(!run.to_string().contains("per-agent-fixture-key"));
    assert!(f.app.proxy.lock().unwrap().is_none());
    client.close(None).await.unwrap();
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn late_stdout_cannot_write_a_native_session_after_collaboration_exit() {
    let f = Fixture::new().await;
    f.release();
    let (url, server) = f.server().await;
    let (mut client, _) = connect_async(&url).await.unwrap();
    let started = result(&mut client, "squads.run", f.launch("late", "late pipe")).await;
    let run = wait_run(&mut client, started["run"]["id"].as_str().unwrap()).await;
    // Descendants retained stdout beyond the bounded EOF deadline. A result
    // frame before that timeout cannot turn an incomplete drain into success.
    assert_eq!(run["status"], "failed");
    let cid = run["steps"][0]["conversationId"].as_str().unwrap();
    let before = result(
        &mut client,
        "conversations.history",
        json!({"conversationId":cid}),
    )
    .await;
    f.release_late_pipe();
    // The EOF timeout now kills the owned process group, including the pipe
    // holder. Releasing its fixture gate cannot produce a late native frame.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!f.root.join("fixture-cli.late-written").exists());
    let after = result(
        &mut client,
        "conversations.history",
        json!({"conversationId":cid}),
    )
    .await;
    assert_eq!(before, after);
    assert!(!after.to_string().contains("late-pipe-session"));
    // The failed (not completed) first turn permits a fresh retry. It must not
    // pick up the late native session supplied after the EOF timeout.
    let claim = f
        .app
        .store
        .lock()
        .unwrap()
        .chat_begin(cid, "probe", None, "")
        .unwrap();
    let outcome = conversation_runtime::run_collaboration_step(
        f.app.clone(),
        claim,
        "Current step role (frozen data):\nProducer".into(),
        f.squad.clone(),
        Some(f.project_path.to_string_lossy().into_owned()),
    )
    .await
    .unwrap();
    assert!(!outcome.1);
    assert_eq!(f.launches(), 2);
    client.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn handoff_bounds_unicode_context_without_trimming_current_fields() {
    let f = Fixture::new().await;
    let store = f.app.store.lock().unwrap();
    let mut steps = parse_steps(&f.launch("long", "fixture goal")).unwrap();
    steps.push(steps[1].clone());
    steps[2].role = "R".repeat(128);
    steps[2].instruction = "I".repeat(8_192);
    let goal = "G".repeat(32_768);
    let mut run = store
        .collaboration_start(&f.squad, &goal, "long", &steps)
        .unwrap()
        .run;
    for step in &mut run.steps[..2] {
        step.status = "done".into();
        step.output = "界".repeat(5_461);
    }
    let prompt = build_step_prompt(&run, &run.steps[2]);
    assert!(prompt.contains(&goal));
    assert!(prompt.contains(&steps[2].role));
    assert!(prompt.contains(&steps[2].instruction));
    assert!(prompt.contains("[truncated to fit handoff context]"));
    assert!(prompt.contains("completed step 1"));
    assert!(prompt.contains("completed step 2"));
    assert!(!prompt.contains("omitted"));
    assert!(prompt.len() < goal.len() + 8_192 + HANDOFF_CONTEXT_LIMIT + 1024);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_pause_resume_keeps_the_snapshot_and_cancel_is_terminal() {
    let f = Fixture::new().await;
    let (url, server) = f.server().await;
    let (mut client, _) = connect_async(&url).await.unwrap();
    // Insert the run without an executor so pause/resume semantics can be observed directly.
    let run_id = {
        let store = f.app.store.lock().unwrap();
        let steps = parse_steps(&f.launch("pause-resume", "fixture goal")).unwrap();
        store
            .collaboration_start(&f.squad, "fixture goal", "pause-resume", &steps)
            .unwrap()
            .run
            .id
    };
    let paused = result(
        &mut client,
        "squads.pause",
        json!({"runId":run_id,"reason":"维护窗口"}),
    )
    .await;
    assert_eq!(paused["status"], "paused");
    assert_eq!(paused["steps"][0]["status"], "pending");
    assert_eq!(
        paused["events"].as_array().unwrap().last().unwrap()["note"],
        "维护窗口"
    );
    let events = paused["events"].as_array().unwrap().len();
    let repeated = result(&mut client, "squads.pause", json!({"runId":run_id})).await;
    assert_eq!(repeated, paused, "repeated pause is idempotent");
    assert_eq!(repeated["events"].as_array().unwrap().len(), events);
    assert_eq!(f.launches(), 0, "a paused run must not dispatch a step");

    // Resume attaches exactly one executor and continues from the persisted snapshot.
    let resumed = result(&mut client, "squads.resume", json!({"runId":run_id})).await;
    assert_eq!(resumed["status"], "running");
    assert_eq!(resumed["steps"][0]["status"], "pending");
    f.wait_for_cli().await;
    f.release();
    let finished = wait_run(&mut client, &run_id).await;
    assert_eq!(finished["status"], "review");
    assert_eq!(finished["steps"][0]["output"], FIRST_OUTPUT);
    assert_eq!(f.launches(), 2, "each stage runs exactly once after resume");
    // A repeated resume on a finished run is refused rather than restarting execution.
    assert_eq!(
        rpc(
            &mut client,
            "squads.resume",
            json!({"runId":run_id}),
            Some(TOKEN)
        )
        .await["error"]["code"],
        -32009
    );

    // Cancellation records the reason and leaves no path back to running.
    let terminal_id = {
        let store = f.app.store.lock().unwrap();
        let steps = parse_steps(&f.launch("cancel-reason", "fixture goal")).unwrap();
        store
            .collaboration_start(&f.squad, "fixture goal", "cancel-reason", &steps)
            .unwrap()
            .run
            .id
    };
    let cancelled = result(
        &mut client,
        "squads.cancel",
        json!({"runId":terminal_id,"reason":"需求取消"}),
    )
    .await;
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["cancelRequested"], true);
    assert_eq!(cancelled["cancelReason"], "需求取消");
    assert_eq!(cancelled["steps"][1]["status"], "skipped");
    assert_eq!(
        result(&mut client, "squads.cancel", json!({"runId":terminal_id})).await,
        cancelled,
        "repeated cancel is idempotent and keeps the first reason"
    );
    assert_eq!(
        rpc(
            &mut client,
            "squads.resume",
            json!({"runId":terminal_id}),
            Some(TOKEN)
        )
        .await["error"]["code"],
        -32009
    );
    assert_eq!(
        rpc(
            &mut client,
            "squads.pause",
            json!({"runId":terminal_id}),
            Some(TOKEN)
        )
        .await["error"]["code"],
        -32009
    );
    client.close(None).await.unwrap();
    server.abort();
}
