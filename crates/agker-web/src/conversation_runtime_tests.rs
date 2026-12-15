//! Isolated fake-CLI tests. No credentials, installs or external model requests.
use super::*;
use agker_store::Store;
use axum::{Router, routing::get};
use futures_util::{SinkExt, StreamExt};
use std::{path::PathBuf, time::Duration};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

struct Fixture {
    root: PathBuf,
    app: App,
}
impl Fixture {
    fn new(error: bool) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("agker-runtime-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let program = root.join("fake-cli");
        let script=r##"#!/bin/sh
printf '%s\n' BEGIN "$@" END >> "$0.args"
sid="fixture-$(basename "$(dirname "$(dirname "$CLAUDE_CONFIG_DIR")")")"
previous=''
for arg in "$@"; do
  if [ "$previous" = '--resume' ] && [ "$arg" != "$sid" ]; then
    printf '%s\n' '{"type":"result","is_error":true,"result":"cross-conversation resume"}'
    exit 0
  fi
  previous="$arg"
done
printf '{"type":"system","subtype":"init","session_id":"%s"}\n' "$sid"
printf '%s\n' '{"type":"content_block_delta","delta":{"text":"hello "}}'
i=0
while [ ! -f "$0.release" ] && [ "$i" -lt 300 ]; do
  sleep 0.01
  i=$((i+1))
done
printf '%s\n' '{"type":"content_block_delta","delta":{"text":"world"}}'
FINAL
"##.replace("FINAL",if error {"printf '%s\\n' '{\"type\":\"result\",\"is_error\":true,\"result\":\"fixture logical failure\"}'"}else{"printf '%s\\n' '{\"type\":\"result\",\"is_error\":false,\"result\":\"hello world\"}'"});
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let app = App {
            port: 0,
            home: root.clone(),
            workspace_roots: Vec::new(),
            token: Arc::new("fixture-token".into()),
            public_dir: Arc::new(String::new()),
            store: Arc::new(Mutex::new(
                Store::open(root.join("test.db").to_str().unwrap()).unwrap(),
            )),
            proxy: Arc::new(Mutex::new(None)),
            installing: Arc::new(Mutex::new(Default::default())),
            commands: agker_agentd::commands::CommandManager::default(),
            turn_fixture: Some(Arc::new(program)),
        };
        Self { root, app }
    }
    fn release(&self) {
        std::fs::write(self.root.join("fake-cli.release"), "").unwrap();
    }
    fn conversation(&self) -> String {
        self.app
            .store
            .lock()
            .unwrap()
            .create_conversation("fixture", Some("claude"))
            .unwrap()
            .id
    }
    async fn server(&self) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = Router::new()
            .route("/rpc", get(crate::rpc))
            .with_state(self.app.clone());
        let handle = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (format!("ws://{addr}/rpc"), handle)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.release();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

async fn recv(client: &mut Client) -> Value {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), client.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Text(text) = frame {
            return serde_json::from_str(&text).unwrap();
        }
    }
}
async fn rpc(
    client: &mut Client,
    id: u64,
    method: &str,
    mut params: Value,
    notes: &mut Vec<Value>,
) -> Value {
    params["token"] = json!("fixture-token");
    client
        .send(Message::Text(
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    loop {
        let message = recv(client).await;
        if message.get("id") == Some(&json!(id)) {
            return message;
        }
        notes.push(message);
    }
}
async fn wait_terminal(app: &App, cid: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let page = app.store.lock().unwrap().chat_history(cid, 0, 500).unwrap();
            if page.run.as_ref().is_some_and(|r| r.status != "running") {
                return json!(page);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}
fn call(app: &App, method: &str, mut p: Value) -> RpcResult {
    p["token"] = json!("fixture-token");
    dispatch(app, method, &p, &Arc::new(Mutex::new(HashMap::new())))
}

#[test]
fn gateway_home_has_one_owner_and_releases_lock() {
    let f = Fixture::new(false);
    let owner = claim_gateway_home(&f.root).unwrap();
    assert!(claim_gateway_home(&f.root).is_err());
    drop(owner);
    assert!(claim_gateway_home(&f.root).is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_valid_json_and_partial_text_cannot_complete_a_structured_chat() {
    for output in [
        r#"{"type":"future.notice","message":"not a turn result"}"#,
        r#"{"type":"content_block_delta","delta":{"text":"partial only"}}"#,
    ] {
        let fixture = Fixture::new(false);
        let program = fixture.root.join("fake-cli");
        std::fs::write(&program, format!("#!/bin/sh\nprintf '%s\\n' '{output}'\n")).unwrap();
        let cid = fixture.conversation();
        let response = call(
            &fixture.app,
            "chat.send",
            json!({
                "conversationId":cid,"prompt":"fixture prompt","requestId":"incomplete"
            }),
        )
        .unwrap();
        assert_eq!(response["accepted"], true);
        let history = wait_terminal(&fixture.app, &cid).await;
        assert_eq!(history["run"]["status"], "failed");
        assert!(history["events"].as_array().unwrap().iter().any(|entry| {
            entry["event"]["type"] == "error"
                && entry["event"]
                    .to_string()
                    .contains("without a completed response")
        }));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_sockets_nonblocking_disconnect_and_cursor_replay_are_lossless() {
    let f = Fixture::new(false);
    let cid = f.conversation();
    f.app
        .store
        .lock()
        .unwrap()
        .append_message(&cid, "assistant", "pre-runtime legacy")
        .unwrap();
    let (url, server) = f.server().await;
    let (mut sender, _) = connect_async(&url).await.unwrap();
    let (mut observer, _) = connect_async(&url).await.unwrap();
    let mut sender_notes = Vec::new();
    let mut observed = Vec::new();
    let watch = rpc(
        &mut observer,
        1,
        "conversations.watch",
        json!({"conversationId":cid}),
        &mut observed,
    )
    .await;
    assert_eq!(
        watch["result"]["legacyMessages"].as_array().unwrap().len(),
        1
    );
    let accepted = tokio::time::timeout(
        Duration::from_millis(500),
        rpc(
            &mut sender,
            2,
            "chat.send",
            json!({"conversationId":cid,"prompt":"fixture prompt","requestId":"send-1"}),
            &mut sender_notes,
        ),
    )
    .await
    .expect("acceptance cannot wait for CLI exit");
    assert_eq!(accepted["result"]["accepted"], true);
    assert_eq!(
        f.app
            .store
            .lock()
            .unwrap()
            .chat_history(&cid, 0, 100)
            .unwrap()
            .run
            .unwrap()
            .status,
        "running"
    );
    let ping = rpc(
        &mut sender,
        3,
        "conversations.list",
        json!({}),
        &mut sender_notes,
    )
    .await;
    assert!(
        ping["result"].is_array(),
        "same socket must serve RPC while CLI is blocked"
    );
    let busy = rpc(
        &mut observer,
        4,
        "chat.send",
        json!({"conversationId":cid,"prompt":"second"}),
        &mut observed,
    )
    .await;
    assert_eq!(busy["error"]["code"], -32009);
    let duplicate = rpc(
        &mut sender,
        5,
        "chat.send",
        json!({"conversationId":cid,"prompt":"fixture prompt","requestId":"send-1"}),
        &mut sender_notes,
    )
    .await;
    assert_eq!(duplicate["result"]["runId"], accepted["result"]["runId"]);
    assert_eq!(duplicate["result"]["duplicate"], true);
    while !observed
        .iter()
        .any(|n| n["params"]["event"]["type"] == "text")
    {
        observed.push(recv(&mut observer).await);
    }
    sender.close(None).await.unwrap();
    drop(sender);
    f.release();
    while !observed
        .iter()
        .any(|n| n["params"]["event"]["type"] == "completed")
    {
        observed.push(recv(&mut observer).await);
    }
    let page = f
        .app
        .store
        .lock()
        .unwrap()
        .chat_history(&cid, 0, 500)
        .unwrap();
    let seqs: Vec<i64> = observed
        .iter()
        .filter(|n| n["method"] == "chat.event")
        .map(|n| n["params"]["seq"].as_i64().unwrap())
        .collect();
    assert_eq!(seqs, page.events.iter().map(|e| e.seq).collect::<Vec<_>>());
    assert_eq!(page.events.last().unwrap().event["text"], "hello world");
    assert_eq!(
        f.app
            .store
            .lock()
            .unwrap()
            .list_messages(&cid)
            .unwrap()
            .len(),
        3
    );
    let (mut reconnected, _) = connect_async(&url).await.unwrap();
    let mut replay_notes = Vec::new();
    let replay = rpc(
        &mut reconnected,
        6,
        "conversations.watch",
        json!({"conversationId":cid,"afterSeq":2,"limit":2}),
        &mut replay_notes,
    )
    .await;
    let mut replay_seqs: Vec<i64> = replay["result"]["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["seq"].as_i64().unwrap())
        .collect();
    while replay_seqs.last() != seqs.last() {
        let n = recv(&mut reconnected).await;
        replay_seqs.push(n["params"]["seq"].as_i64().unwrap());
    }
    assert_eq!(
        replay_seqs,
        seqs.iter().copied().filter(|s| *s > 2).collect::<Vec<_>>()
    );
    let retried = rpc(
        &mut reconnected,
        7,
        "chat.send",
        json!({"conversationId":cid,"prompt":"fixture prompt","requestId":"send-1"}),
        &mut replay_notes,
    )
    .await;
    assert_eq!(retried["result"]["duplicate"], true);
    assert_eq!(retried["result"]["status"], "completed");
    observer.close(None).await.unwrap();
    reconnected.close(None).await.unwrap();
    server.abort();
    // Open the isolated database again: events and native scope IDs survive restart.
    let reopened = Store::open(f.root.join("test.db").to_str().unwrap()).unwrap();
    assert_eq!(
        reopened.chat_history(&cid, 0, 500).unwrap().events.len(),
        seqs.len()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conversation_sessions_resume_exact_ids_and_do_not_cross_scopes() {
    let f = Fixture::new(false);
    f.release();
    let a = f.conversation();
    let b = f.conversation();
    for cid in [&a, &b, &a, &b] {
        let accepted = call(
            &f.app,
            "chat.send",
            json!({"conversationId":cid,"prompt":"hello"}),
        )
        .unwrap();
        assert_eq!(accepted["accepted"], true);
        let page = wait_terminal(&f.app, cid).await;
        assert_eq!(page["run"]["status"], "completed");
    }
    let args = std::fs::read_to_string(f.root.join("fake-cli.args")).unwrap();
    assert_eq!(args.matches("--resume\n").count(), 2);
    assert!(args.contains(&format!("--resume\nfixture-{a}\n")));
    assert!(args.contains(&format!("--resume\nfixture-{b}\n")));
    call(
        &f.app,
        "chat.send",
        json!({"conversationId":a,"prompt":"hello","model":"different-scope"}),
    )
    .unwrap();
    wait_terminal(&f.app, &a).await;
    assert_eq!(
        std::fs::read_to_string(f.root.join("fake-cli.args"))
            .unwrap()
            .matches("--resume\n")
            .count(),
        2
    );
}

#[test]
fn collaboration_cwd_variant_keeps_squad_id_separate_from_project_path() {
    let turn = super::SquadTurn::CollaborationCwd {
        squad_id: "squad-real-id".into(),
        cwd: "/authorized/project".into(),
    };
    match turn {
        super::SquadTurn::CollaborationCwd { squad_id, cwd } => {
            assert_eq!(squad_id, "squad-real-id");
            assert_eq!(cwd, "/authorized/project");
            assert_ne!(squad_id, cwd);
        }
        _ => unreachable!(),
    }
}

#[test]
fn task_create_validation_and_draft_plan_are_explicit_fail_closed() {
    let f = Fixture::new(false);
    let invalid_agent = call(
        &f.app,
        "tasks.create",
        json!({"title":"x","agent":"not-real"}),
    )
    .unwrap_err();
    assert_eq!(invalid_agent.0, -32602);
    assert!(invalid_agent.1.contains("unknown agent"));
    let disabled = call(&f.app, "tasks.draftPlan", json!({"id":"x"})).unwrap_err();
    assert_eq!(disabled.0, -32601);
    assert!(disabled.1.contains("disabled"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tasks_use_approved_snapshot_sticky_failure_and_human_acceptance() {
    let f = Fixture::new(false);
    let task = call(
        &f.app,
        "tasks.create",
        json!({"title":"safe fixture","description":"details","agent":"claude"}),
    )
    .unwrap();
    let id = task["id"].as_str().unwrap();
    assert!(call(&f.app, "tasks.run", json!({"id":id})).is_err());
    call(
        &f.app,
        "tasks.submitPlan",
        json!({"id":id,"plan":"approved fixture plan"}),
    )
    .unwrap();
    call(
        &f.app,
        "tasks.approve",
        json!({"id":id,"actor":"forged-admin"}),
    )
    .unwrap();
    assert!(
        call(
            &f.app,
            "tasks.run",
            json!({"id":id,"prompt":"unapproved change"})
        )
        .is_err()
    );
    let started = call(&f.app, "tasks.run", json!({"id":id})).unwrap();
    assert!(call(&f.app, "tasks.run", json!({"id":id})).is_err());
    assert!(call(&f.app, "tasks.accept", json!({"id":id})).is_err());
    f.release();
    wait_terminal(&f.app, started["conversationId"].as_str().unwrap()).await;
    let detail = call(&f.app, "tasks.get", json!({"id":id})).unwrap();
    assert_eq!(detail["status"], "review");
    assert!(
        detail["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "approved" && e["actor"] == "session-user")
    );
    assert_eq!(
        call(&f.app, "tasks.accept", json!({"id":id})).unwrap()["status"],
        "done"
    );
    let delegated = call(
        &f.app,
        "tasks.delegate",
        json!({"id":id,"prompt":"child needs separate approval"}),
    )
    .unwrap();
    assert_eq!(delegated["status"], "pending");
    let bad = Fixture::new(true);
    bad.release();
    let failed_task = call(
        &bad.app,
        "tasks.create",
        json!({"title":"failure fixture","agent":"claude"}),
    )
    .unwrap();
    let failed_id = failed_task["id"].as_str().unwrap();
    call(
        &bad.app,
        "tasks.submitPlan",
        json!({"id":failed_id,"plan":"test failure"}),
    )
    .unwrap();
    call(&bad.app, "tasks.approve", json!({"id":failed_id})).unwrap();
    let failed_run = call(&bad.app, "tasks.run", json!({"id":failed_id})).unwrap();
    wait_terminal(&bad.app, failed_run["conversationId"].as_str().unwrap()).await;
    assert_eq!(
        call(&bad.app, "tasks.get", json!({"id":failed_id})).unwrap()["status"],
        "failed"
    );
    let cid = bad.conversation();
    call(
        &bad.app,
        "chat.send",
        json!({"conversationId":cid,"prompt":"fail with exit zero"}),
    )
    .unwrap();
    let page = wait_terminal(&bad.app, &cid).await;
    assert_eq!(page["run"]["status"], "failed");
    assert_eq!(
        page["events"].as_array().unwrap().last().unwrap()["event"]["error"],
        "fixture logical failure"
    );
    assert_eq!(
        page["events"].as_array().unwrap().last().unwrap()["event"]["code"],
        0
    );
}
