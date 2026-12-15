//! Agker web gateway: static frontend, /health, /session, and JSON-RPC over WebSocket at /rpc.
mod collaboration_runtime;
mod conversation_runtime;
#[cfg(test)]
mod model_routing_tests;
mod workspace;
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use agker_agents::{AGENTS, locate};
use agker_protocol::{CoreInfo, Health, PROTOCOL_VERSION, SessionInfo, methods};
use agker_store::Store;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::{Json, Router, extract::State, http::StatusCode, response::IntoResponse, routing::get};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedSender;
use tower_http::services::ServeDir;

/// A running local proxy plus what an agent needs to reach it.
struct ProxyHandle {
    base_url: String,
    active: bool,
    state: Arc<agker_proxy::ProxyState>,
}

#[derive(Clone)]
struct App {
    port: u16,
    /// Data directory and allowed extra roots are captured when the gateway starts.
    home: PathBuf,
    workspace_roots: Vec<PathBuf>,
    token: Arc<String>,
    public_dir: Arc<String>,
    store: Arc<Mutex<Store>>,
    /// Local three-protocol proxy; swappable at runtime when the provider changes.
    proxy: Arc<Mutex<Option<ProxyHandle>>>,
    /// Agent ids with an install currently running; guards against double starts.
    installing: Arc<Mutex<HashSet<String>>>,
    commands: agker_agentd::commands::CommandManager,
    /// An explicit fake executable; tests must never locate or invoke a real CLI.
    #[cfg(test)]
    turn_fixture: Option<Arc<PathBuf>>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // `--print-entry` is what the fnOS lifecycle calls before and after install:
    // it must rewrite the app's UI entry with the chosen port and exit at once.
    // Without this branch the binary starts the server and never returns, so the
    // install callback hangs and app-center reports the install as failed.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--print-entry") {
        return print_entry();
    }

    let port: u16 = std::env::var("AGKER_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4780);
    let host = std::env::var("AGKER_HOST").unwrap_or_else(|_| "0.0.0.0".into());
    let public_dir = std::env::var("AGKER_PUBLIC").unwrap_or_else(|_| "dist".into());
    let token =
        std::env::var("AGKER_TOKEN").unwrap_or_else(|_| uuid::Uuid::new_v4().simple().to_string());
    let data_dir = std::env::var("AGKER_HOME").unwrap_or_else(|_| ".".into());
    std::fs::create_dir_all(&data_dir)?;
    // Only the exclusive gateway owner may recover persisted in-flight runs.
    let _owner = conversation_runtime::claim_gateway_home(std::path::Path::new(&data_dir))?;
    let store = Store::open(&format!("{data_dir}/agker.db"))?;
    recover_interrupted(&store)?;
    // The shared listener serves the environment pin. Profile-backed turns use
    // their own proxy so a shared listener cannot retain a revoked profile key.
    let proxy = Arc::new(Mutex::new(None));
    if let Some(upstream) = provider_from_env()
        && let Err(err) = start_proxy(&proxy, upstream, None)
    {
        eprintln!("[agker-proxy] {err}");
    }
    let app = App {
        port,
        home: PathBuf::from(&data_dir),
        workspace_roots: std::env::var_os("AGKER_WORKSPACE_ROOTS")
            .map(|paths| std::env::split_paths(&paths).collect())
            .unwrap_or_default(),
        token: Arc::new(token),
        public_dir: Arc::new(public_dir),
        store: Arc::new(Mutex::new(store)),
        proxy,
        installing: Arc::new(Mutex::new(HashSet::new())),
        commands: agker_agentd::commands::CommandManager::default(),
        #[cfg(test)]
        turn_fixture: None,
    };

    let router = Router::new()
        .route("/health", get(health))
        .route("/session", get(session))
        .route("/rpc", get(rpc))
        .fallback_service(ServeDir::new(app.public_dir.as_str()))
        .with_state(app.clone());

    let addr: SocketAddr = format!("{host}:{port}").parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!("[agker-web] listening on {addr}");
    axum::serve(listener, router).await?;
    Ok(())
}

/// Call only while holding the exclusive gateway home lock.
fn recover_interrupted(store: &Store) -> Result<(), Box<dyn std::error::Error>> {
    store.chat_recover_interrupted()?;
    // Task and squad attempts may exist before a chat claim or after its terminal commit.
    store.task_recover_interrupted()?;
    store.collaboration_recover_interrupted()?;
    Ok(())
}

/// Rewrites the fnOS UI entry with the port this install chose, then exits.
///
/// The entry lives at `<appdest>/ui/config` and the gateway binary sits at
/// `<appdest>/server/bin/agker`, so it is derived from the public dir unless
/// `AGKER_ENTRY` names it outright.
fn print_entry() -> Result<(), Box<dyn std::error::Error>> {
    let entry = match std::env::var_os("AGKER_ENTRY") {
        Some(path) => PathBuf::from(path),
        None => {
            let public = std::env::var("AGKER_PUBLIC").unwrap_or_else(|_| "dist".into());
            PathBuf::from(public)
                .parent()
                .and_then(|server| server.parent())
                .map(|appdest| appdest.join("ui").join("config"))
                .ok_or("cannot derive the UI entry path; set AGKER_ENTRY")?
        }
    };
    let port = std::env::var("AGKER_PORT").unwrap_or_else(|_| "4790".into());

    let text = std::fs::read_to_string(&entry)?;
    let mut config: Value = serde_json::from_str(&text)?;
    let Some(url) = config.get_mut(".url").and_then(Value::as_object_mut) else {
        return Err(format!("{} has no .url object", entry.display()).into());
    };
    let Some(app) = url
        .get_mut("agker.Application")
        .and_then(Value::as_object_mut)
    else {
        return Err(format!("{} has no .url.agker.Application", entry.display()).into());
    };
    app.insert("port".into(), json!(port));
    app.insert("url".into(), json!("/"));

    let temp = entry.with_extension("tmp");
    std::fs::write(
        &temp,
        format!("{}\n", serde_json::to_string_pretty(&config)?),
    )?;
    std::fs::rename(&temp, &entry)?;
    println!("entry {} port {port}", entry.display());
    Ok(())
}

async fn health(State(app): State<App>) -> Json<Health> {
    Json(Health {
        ok: true,
        core: Some(CoreInfo {
            port: app.port,
            protocol_version: PROTOCOL_VERSION,
        }),
    })
}

async fn session(
    State(app): State<App>,
    headers: axum::http::HeaderMap,
) -> axum::response::Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    (
        StatusCode::OK,
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(SessionInfo {
            port: app.port,
            token: app.token.as_ref().clone(),
            protocol_version: PROTOCOL_VERSION,
        }),
    )
        .into_response()
}

async fn rpc(
    ws: WebSocketUpgrade,
    State(app): State<App>,
    headers: axum::http::HeaderMap,
) -> axum::response::Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |socket| handle(socket, app))
}

// Cross-site WebSocket protection, not device authentication. Non-browser clients
// have no Origin and can still obtain /session under the existing trust model.
fn same_origin(headers: &axum::http::HeaderMap) -> bool {
    let Some(origin) = headers.get(axum::http::header::ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    let Some(host) = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Some(authority) = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
    else {
        return false;
    };
    !authority.is_empty()
        && !authority.contains(['/', '?', '#', '@'])
        && authority.eq_ignore_ascii_case(host)
}

async fn handle(mut socket: WebSocket, app: App) {
    // Background installs outlive a single request, so they push notifications
    // through this channel and the connection loop forwards them in order.
    let (notify, mut notes) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let watches = Arc::new(Mutex::new(HashMap::<String, i64>::new()));
    let mut replay = tokio::time::interval(std::time::Duration::from_millis(50));
    replay.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                let text = match incoming {
                    Some(Ok(WsMessage::Text(text))) => text,
                    Some(Ok(WsMessage::Ping(_))) | Some(Ok(WsMessage::Pong(_))) | Some(Ok(WsMessage::Binary(_))) => continue,
                    _ => break,
                };
                let request: Value = match serde_json::from_str(&text) { Ok(v) => v, Err(_) => continue };
                let id = request.get("id").cloned().unwrap_or(Value::Null);
                let method = request.get("method").and_then(Value::as_str).unwrap_or("");
                let params = request.get("params").cloned().unwrap_or(json!({}));
                if method == "provider.models" {
                    // Discovery may consume its entire deadline. Keep chat replay and
                    // unrelated requests responsive on the same WebSocket.
                    let app = app.clone();
                    let notify = notify.clone();
                    tokio::spawn(async move {
                        let (result,error) = dispatch(&app,"provider.models",&params).await;
                        let reply = match error {
                            Some((code,message)) => json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
                            None => json!({"jsonrpc":"2.0","id":id,"result":result}),
                        };
                        let _ = notify.send(reply);
                    });
                    continue;
                }
                if method == "squads.send" {
                    // Compatibility broadcast sends the same prompt to each member and returns final replies.
                    let app = app.clone();
                    let notify = notify.clone();
                    let watches = watches.clone();
                    tokio::spawn(async move {
                        let result = conversation_runtime::squad_send(&app, &params, &watches).await;
                        let reply = match result {
                            Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                            Err((code,message)) => json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
                        };
                        let _ = notify.send(reply);
                    });
                    continue;
                }
                if conversation_runtime::handles(method) {
                    let result = conversation_runtime::dispatch(&app, method, &params, &watches);
                    let reply = match result {
                        Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                        Err((code,message)) => json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
                    };
                    if socket.send(WsMessage::Text(reply.to_string().into())).await.is_err() { break; }
                    continue;
                }
                if method == "agents.install" {
                    agent_install(&mut socket, &app, &notify, id, &params).await;
                    continue;
                }
                if method == "agents.uninstall" {
                    agent_uninstall(&mut socket, &app, id, &params).await;
                    continue;
                }
                let (result, error) = dispatch(&app, method, &params).await;
                let reply = match error {
                    Some((code, message)) => json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
                    None => json!({"jsonrpc":"2.0","id":id,"result":result}),
                };
                if socket.send(WsMessage::Text(reply.to_string().into())).await.is_err() { break; }
            }
            note = notes.recv() => {
                let Some(note) = note else { break };
                if socket.send(WsMessage::Text(note.to_string().into())).await.is_err() { break; }
            }
            _ = replay.tick() => {
                // SQLite is the queue. A slow/disconnected client never holds a turn open
                // or grows an in-memory stream buffer; at most 100 events/read.
                let subscriptions = watches.lock().map(|w| w.clone()).unwrap_or_default();
                for (cid, cursor) in subscriptions {
                    let page = app.store.lock().map_err(|_| "store poisoned".to_string())
                        .and_then(|store| store.chat_poll(&cid,cursor,100).map_err(|e|e.to_string()));
                    match page {
                        Ok(page) => {
                            for event in page.events {
                                let seq = event.seq;
                                let note = json!({"jsonrpc":"2.0","method":"chat.event","params":event});
                                if socket.send(WsMessage::Text(note.to_string().into())).await.is_err() { return; }
                                if let Ok(mut w) = watches.lock() { w.insert(cid.clone(),seq); }
                            }
                        }
                        Err(error) => {
                            if let Ok(mut w) = watches.lock() { w.remove(&cid); }
                            let note = json!({"jsonrpc":"2.0","method":"conversation.watchError","params":{"conversationId":cid,"error":error}});
                            if socket.send(WsMessage::Text(note.to_string().into())).await.is_err() { return; }
                        }
                    }
                }
            }
        }
    }
}

/// Where npm installs global packages for this app. A private prefix keeps the
/// app's binaries out of the user's global node_modules.
fn npm_global_root() -> PathBuf {
    if let Ok(dir) = std::env::var("AGKER_NPM_GLOBAL") {
        return PathBuf::from(dir);
    }
    data_home().join("npm-global")
}

fn data_home() -> PathBuf {
    std::env::var("AGKER_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// Puts the private Node bin/lib in front of the child's search paths: npm
/// shims use `#!/usr/bin/env node`, and the bundled Node needs `libatomic`.
fn node_env(home: &std::path::Path) -> Vec<(String, String)> {
    let mut env = Vec::new();
    let bin = home.join("node").join("bin");
    if bin.is_dir() {
        env.push((
            "PATH".to_string(),
            agker_agents::runtime::prepend_search_path(&bin, std::env::var_os("PATH")),
        ));
    }
    let lib = home.join("node").join("lib");
    if lib.is_dir() {
        env.push((
            "LD_LIBRARY_PATH".to_string(),
            agker_agents::runtime::prepend_search_path(&lib, std::env::var_os("LD_LIBRARY_PATH")),
        ));
    }
    env
}

fn private_bin() -> PathBuf {
    npm_global_root().join("bin")
}

/// Starts an install in the background and replies immediately. Progress is
/// pushed as `agent.event` notifications; the busy set prevents double starts.
async fn agent_install(
    socket: &mut WebSocket,
    app: &App,
    notify: &UnboundedSender<Value>,
    id: Value,
    params: &Value,
) {
    let agent_id = params.get("id").and_then(Value::as_str).unwrap_or("");
    if agker_agents::spec_of(agent_id).is_none() {
        let reply = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":format!("unknown agent: {agent_id}")}});
        let _ = socket.send(WsMessage::Text(reply.to_string().into())).await;
        return;
    }

    // Take and release the lock before awaiting; a guard is not Send and must
    // never span a socket write.
    let claim = match app.installing.lock() {
        Ok(mut installing) => {
            if installing.contains(agent_id) {
                Some(false)
            } else {
                installing.insert(agent_id.to_string());
                Some(true)
            }
        }
        Err(_) => None,
    };
    match claim {
        Some(true) => {}
        Some(false) => {
            let reply = json!({"jsonrpc":"2.0","id":id,"result":{"started":false,"busy":true}});
            let _ = socket.send(WsMessage::Text(reply.to_string().into())).await;
            return;
        }
        None => {
            let reply = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32603,"message":"installer state poisoned"}});
            let _ = socket.send(WsMessage::Text(reply.to_string().into())).await;
            return;
        }
    }

    let reply = json!({"jsonrpc":"2.0","id":id,"result":{"started":true}});
    if socket
        .send(WsMessage::Text(reply.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    let prefix = npm_global_root();
    let notify = notify.clone();
    let installing = Arc::clone(&app.installing);
    let id_owned = agent_id.to_string();
    tokio::spawn(async move {
        let home = data_home();

        // Phase 1: private Node runtime. Announce it before any blocking work
        // so the UI shows progress during a ~50 MB download.
        let _ = notify.send(agent_event(
            &id_owned,
            "node",
            json!({ "line": "preparing runtime" }),
        ));
        let node_notify = notify.clone();
        let node_id = id_owned.clone();
        let runtime = agker_agents::ensure_node(&home, move |stage| {
            let _ = node_notify.send(agent_event(&node_id, "node", json!({ "line": stage })));
        })
        .await;

        let runtime = match runtime {
            Ok(runtime) => runtime,
            Err(error) => {
                if let Ok(mut set) = installing.lock() {
                    set.remove(&id_owned);
                }
                let _ = notify.send(agent_event(
                    &id_owned,
                    "failed",
                    json!({ "error": error.clone(), "line": error }),
                ));
                return;
            }
        };

        // Phase 2: npm install against the resolved absolute npm path.
        let install_id = id_owned.clone();
        let line_tx = notify.clone();
        let line_id = id_owned.clone();
        let npm = runtime.npm.clone();
        let joined = tokio::task::spawn_blocking(move || {
            agker_agents::install_agent_with_npm(
                &install_id,
                &prefix,
                Some(&npm),
                move |_stream, line| {
                    let _ = line_tx.send(agent_event(&line_id, "install", json!({ "line": line })));
                },
            )
        })
        .await;

        if let Ok(mut set) = installing.lock() {
            set.remove(&id_owned);
        }

        let note = match joined {
            Ok(Ok(version)) => agent_event(&id_owned, "done", json!({ "version": version })),
            Ok(Err(err)) => {
                let message = err.to_string();
                agent_event(
                    &id_owned,
                    "failed",
                    json!({ "line": message, "error": message }),
                )
            }
            Err(err) => agent_event(
                &id_owned,
                "failed",
                json!({ "error": format!("install task failed: {err}") }),
            ),
        };
        let _ = notify.send(note);
    });
}

/// Uninstalls synchronously (the caller waits), reporting the version that was
/// removed when it can still be probed.
async fn agent_uninstall(socket: &mut WebSocket, app: &App, id: Value, params: &Value) {
    let agent_id = params.get("id").and_then(Value::as_str).unwrap_or("");
    if agker_agents::spec_of(agent_id).is_none() {
        let reply = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":format!("unknown agent: {agent_id}")}});
        let _ = socket.send(WsMessage::Text(reply.to_string().into())).await;
        return;
    }
    let busy = app
        .installing
        .lock()
        .map(|set| set.contains(agent_id))
        .unwrap_or(false);
    if busy {
        let reply = json!({"jsonrpc":"2.0","id":id,"result":{"ok":false,"busy":true,"error":"install in progress"}});
        let _ = socket.send(WsMessage::Text(reply.to_string().into())).await;
        return;
    }

    let prefix = npm_global_root();
    let version = match locate(agent_id, Some(&private_bin())) {
        Some(path) => tokio::task::block_in_place(|| agker_agents::probe_agent_version(&path)),
        None => None,
    };
    let id_owned = agent_id.to_string();
    let result = match tokio::task::spawn_blocking(move || {
        agker_agents::uninstall_agent(&id_owned, &prefix)
    })
    .await
    {
        Ok(Ok(())) => {
            let mut value = json!({ "ok": true });
            if let Some(version) = version {
                value["version"] = json!(version);
            }
            value
        }
        Ok(Err(err)) => json!({ "ok": false, "error": err.to_string() }),
        Err(err) => json!({ "ok": false, "error": format!("uninstall task failed: {err}") }),
    };
    let reply = json!({"jsonrpc":"2.0","id":id,"result":result});
    let _ = socket.send(WsMessage::Text(reply.to_string().into())).await;
}

fn parse_upstream_kind(kind: &str) -> Option<agker_proxy::UpstreamKind> {
    match kind {
        "openai_chat" | "open_ai_chat" => Some(agker_proxy::UpstreamKind::OpenAiChat),
        "openai_responses" | "open_ai_responses" => {
            Some(agker_proxy::UpstreamKind::OpenAiResponses)
        }
        "anthropic" => Some(agker_proxy::UpstreamKind::Anthropic),
        _ => None,
    }
}

fn agent_supports_upstream(agent: &str, kind: agker_proxy::UpstreamKind) -> bool {
    let capabilities = agker_agents::capabilities(agent);
    match kind {
        agker_proxy::UpstreamKind::OpenAiChat => capabilities.third_party_provider_adapter,
        agker_proxy::UpstreamKind::OpenAiResponses => agent == "codex",
        agker_proxy::UpstreamKind::Anthropic => agent == "claude",
    }
}

fn upstream_kind_name(kind: agker_proxy::UpstreamKind) -> &'static str {
    match kind {
        agker_proxy::UpstreamKind::OpenAiChat => "openai_chat",
        agker_proxy::UpstreamKind::OpenAiResponses => "openai_responses",
        agker_proxy::UpstreamKind::Anthropic => "anthropic",
    }
}

fn environment_provider_pinned() -> bool {
    std::env::var_os("AGKER_UPSTREAM_BASE_URL").is_some()
}

/// Provider configured by the environment (a preconfigured image or the fpk).
fn provider_from_env() -> Option<agker_proxy::Upstream> {
    let base = std::env::var("AGKER_UPSTREAM_BASE_URL").ok()?;
    Some(agker_proxy::Upstream {
        base_url: base,
        api_key: std::env::var("AGKER_UPSTREAM_KEY").unwrap_or_default(),
        kind: parse_upstream_kind(
            &std::env::var("AGKER_UPSTREAM_KIND").unwrap_or_else(|_| "openai_chat".into()),
        )?,
    })
}

/// Provider the user saved in the app, if any.
fn provider_from_store(store: &Store, id: &str) -> Result<agker_proxy::Upstream, (i32, String)> {
    let secret = store
        .provider_secret(id)
        .map_err(model_routing_error)?
        .ok_or_else(|| {
            (
                -32006,
                "legacy provider was removed; native fallback refused".into(),
            )
        })?;
    if !secret.enabled {
        return Err((
            -32006,
            "legacy provider is disabled; native fallback refused".into(),
        ));
    }
    Ok(agker_proxy::Upstream {
        base_url: secret.base_url,
        api_key: secret.api_key,
        kind: parse_upstream_kind(&secret.upstream_kind)
            .ok_or_else(|| (-32602, "legacy provider kind is invalid".into()))?,
    })
}

/// Starts or reconfigures the local proxy so agents reach the given upstream.
///
/// The listener is bound once; later provider changes swap the upstream inside
/// the running state instead of rebinding the port.
fn start_proxy(
    slot: &Arc<Mutex<Option<ProxyHandle>>>,
    upstream: agker_proxy::Upstream,
    token: Option<String>,
) -> Result<(), String> {
    let mut guard = slot
        .lock()
        .map_err(|_| "proxy state poisoned".to_string())?;
    let port: u16 = std::env::var("AGKER_PROXY_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3426);
    if let Some(handle) = guard.as_mut() {
        handle.state.set_upstream(upstream);
        handle.active = true;
        return Ok(());
    }
    // Bind synchronously before accepting the config. A port collision must be
    // returned to the caller instead of reporting "saved" while the proxy fails
    // to start in a detached task.
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let listener = std::net::TcpListener::bind(addr)
        .map_err(|err| format!("cannot bind local proxy port {port}: {err}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|err| format!("cannot configure local proxy listener: {err}"))?;
    let listener = tokio::net::TcpListener::from_std(listener)
        .map_err(|err| format!("cannot prepare local proxy listener: {err}"))?;
    let token = token
        .or_else(|| {
            std::env::var("AGKER_PROXY_TOKEN")
                .ok()
                .filter(|value| !value.is_empty())
        })
        .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    let config = agker_proxy::ProxyConfig {
        listen_port: port,
        upstream,
    };
    let state = agker_proxy::ProxyState::with_token(config, Some(token.clone()));
    let router = agker_proxy::router(Arc::clone(&state));
    tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, router).await {
            eprintln!("[agker-proxy] {err}");
        }
    });
    *guard = Some(ProxyHandle {
        base_url: format!("http://127.0.0.1:{port}"),
        active: true,
        state,
    });
    Ok(())
}

struct EffectiveRoute {
    upstream: Option<agker_proxy::Upstream>,
    model: Option<String>,
    scope: String,
}

fn validate_route_upstream(
    agent: &str,
    upstream: &agker_proxy::Upstream,
) -> Result<(), (i32, String)> {
    let uri = upstream
        .base_url
        .parse::<axum::http::Uri>()
        .map_err(|_| (-32602, "invalid provider baseUrl".into()))?;
    if !matches!(uri.scheme_str(), Some("http" | "https"))
        || uri.host().is_none()
        || upstream.base_url.contains(['@', '#', '?'])
        || upstream.api_key.trim().is_empty()
    {
        return Err((-32602, "provider requires an http(s) baseUrl and key; native credentials were not used as fallback".into()));
    }
    if !agent_supports_upstream(agent, upstream.kind) {
        return Err((
            -32006,
            format!(
                "{agent} cannot use {} upstream with its current adapter",
                upstream_kind_name(upstream.kind)
            ),
        ));
    }
    Ok(())
}

/// Resolve once before launching: every chat, task and squad member uses this path.
/// Explicit request model wins over a saved model, but never bypasses an environment pin.
fn resolve_route(
    app: &App,
    agent: &str,
    explicit: Option<&Value>,
    model: Option<&str>,
) -> Result<EffectiveRoute, (i32, String)> {
    resolve_route_with_environment(
        app,
        agent,
        explicit,
        model,
        environment_provider_pinned(),
        provider_from_env(),
    )
}

fn resolve_route_with_environment(
    app: &App,
    agent: &str,
    explicit: Option<&Value>,
    model: Option<&str>,
    pinned: bool,
    environment: Option<agker_proxy::Upstream>,
) -> Result<EffectiveRoute, (i32, String)> {
    use sha2::{Digest, Sha256};
    let mut selected_model = model.map(str::to_string);
    let (upstream, identity) = if pinned {
        let upstream = environment.ok_or_else(|| {
            (
                -32602,
                "invalid environment-pinned provider; native fallback refused".into(),
            )
        })?;
        (Some(upstream), json!(["environment"]))
    } else if let Some(p) = explicit {
        let base = p.get("baseUrl").and_then(Value::as_str).unwrap_or("");
        let key = p.get("token").and_then(Value::as_str).unwrap_or("");
        let kind = match p.get("upstreamKind").or_else(|| p.get("kind")) {
            Some(value) => value
                .as_str()
                .and_then(parse_upstream_kind)
                .ok_or_else(|| (-32602, "unsupported explicit upstream kind".into()))?,
            None if agent == "codex" => agker_proxy::UpstreamKind::OpenAiResponses,
            None => agker_proxy::UpstreamKind::Anthropic,
        };
        (
            Some(agker_proxy::Upstream {
                base_url: base.into(),
                api_key: key.into(),
                kind,
            }),
            json!(["explicit"]),
        )
    } else {
        let store = app
            .store
            .lock()
            .map_err(|_| (-32603, "store poisoned".into()))?;
        let saved = if matches!(agent, "claude" | "codex") {
            store
                .get_agent_model_route(agent)
                .map_err(model_routing_error)?
        } else {
            None
        };
        if let Some(route) = saved {
            let secret = store
                .provider_secret(&route.provider_id)
                .map_err(model_routing_error)?
                .ok_or_else(|| {
                    (
                        -32006,
                        "saved route provider is missing; native fallback refused".into(),
                    )
                })?;
            if !secret.enabled {
                return Err((
                    -32006,
                    "saved route provider is disabled; native fallback refused".into(),
                ));
            }
            if selected_model.is_none() {
                selected_model = Some(route.model_id);
            }
            let kind = parse_upstream_kind(&secret.upstream_kind)
                .ok_or_else(|| (-32602, "saved route upstream kind is invalid".into()))?;
            let identity = json!(["agent", secret.id, secret.revision]);
            (
                Some(agker_proxy::Upstream {
                    base_url: secret.base_url,
                    api_key: secret.api_key,
                    kind,
                }),
                identity,
            )
        } else {
            let legacy = match store
                .legacy_default_provider_id()
                .map_err(model_routing_error)?
            {
                None => None,
                Some(id) if id.is_empty() => {
                    return Err((
                        -32006,
                        "legacy provider requires an explicit agent route".into(),
                    ));
                }
                Some(id) => Some(provider_from_store(&store, &id)?),
            };
            (legacy, json!(["legacy-or-native"]))
        }
    };
    if let Some(upstream) = &upstream {
        validate_route_upstream(agent, upstream)?;
    }
    let key_hash = upstream
        .as_ref()
        .map(|u| format!("{:x}", Sha256::digest(u.api_key.as_bytes())));
    let scope = format!(
        "{:x}",
        Sha256::digest(
            json!([
                identity,
                selected_model,
                key_hash,
                upstream
                    .as_ref()
                    .map(|u| json!([u.base_url, upstream_kind_name(u.kind)]))
            ])
            .to_string()
            .as_bytes()
        )
    );
    Ok(EffectiveRoute {
        upstream,
        model: selected_model,
        scope,
    })
}

fn model_routing_error(error: agker_store::model_routing::ModelRoutingError) -> (i32, String) {
    use agker_store::model_routing::ModelRoutingError;
    let code = match &error {
        ModelRoutingError::Database(_) => -32603,
        ModelRoutingError::ProviderNotFound => -32001,
        ModelRoutingError::ProviderDisabled | ModelRoutingError::ProviderInUse => -32006,
        _ => -32602,
    };
    (code, error.to_string())
}

fn agent_event(id: &str, phase: &str, extra: Value) -> Value {
    let mut params = json!({ "id": id, "phase": phase });
    if let Value::Object(map) = extra {
        for (key, value) in map {
            params[key] = value;
        }
    }
    json!({"jsonrpc":"2.0","method":"agent.event","params":params})
}

fn backend_error(error: agker_store::backend::BackendError) -> (i32, String) {
    match error {
        agker_store::backend::BackendError::InvalidInput(message) => (-32602, message),
        agker_store::backend::BackendError::NotFound => (-32001, "conversation not found".into()),
        agker_store::backend::BackendError::Busy => {
            (-32009, "conversation has a running chat or task".into())
        }
        agker_store::backend::BackendError::Database(_) => {
            (-32000, "backend storage operation failed".into())
        }
    }
}

/// Settings and conversation management share one token-gated, store-only path.
/// Every write runs in a store transaction; errors never include SQL or paths.
// Both conversation creation paths use the same capability and installation gate.
// Unit tests inject installation state through the existing explicit CLI fixture.
fn conversation_agent<'a>(app: &App, params: &'a Value) -> Result<&'a str, (i32, String)> {
    let agent = params
        .get("agent")
        .and_then(Value::as_str)
        .ok_or_else(|| (-32602, "agent required".into()))?;
    validate_conversation_agent(agent, || conversation_agent_installed(app, agent))?;
    Ok(agent)
}

fn conversation_agent_installed(_app: &App, agent: &str) -> bool {
    #[cfg(test)]
    if let Some(executable) = _app.turn_fixture.as_ref() {
        return executable.is_file();
    }
    locate(agent, Some(&private_bin())).is_some()
}

fn validate_conversation_agent(
    agent: &str,
    installed: impl FnOnce() -> bool,
) -> Result<(), (i32, String)> {
    if !AGENTS.contains(&agent) {
        return Err((-32602, format!("unknown agent: {agent}")));
    }
    if !agker_agents::capabilities(agent).conversation_adapter {
        return Err((-32005, "agent does not support conversations".into()));
    }
    if !installed() {
        return Err((-32002, format!("agent not installed: {agent}")));
    }
    Ok(())
}

fn dispatch_backend(app: &App, method: &str, params: &Value) -> (Value, Option<(i32, String)>) {
    let store = match app.store.lock() {
        Ok(store) => store,
        Err(_) => return (Value::Null, Some((-32603, "store poisoned".into()))),
    };
    let result = (|| -> Result<Value, agker_store::backend::BackendError> {
        match method {
            methods::SETTINGS_GET => Ok(json!({ "settings": store.appearance_settings()? })),
            methods::SETTINGS_SET => {
                let patch = params.get("settings").ok_or_else(|| {
                    agker_store::backend::BackendError::InvalidInput(
                        "settings object is required".into(),
                    )
                })?;
                Ok(json!({ "settings": store.update_appearance_settings(patch)? }))
            }
            methods::CONVERSATIONS_RENAME => {
                let id = params.get("id").and_then(Value::as_str).ok_or_else(|| {
                    agker_store::backend::BackendError::InvalidInput("id required".into())
                })?;
                let title = params.get("title").and_then(Value::as_str).ok_or_else(|| {
                    agker_store::backend::BackendError::InvalidInput("title required".into())
                })?;
                Ok(json!({ "conversation": store.rename_conversation(id, title)? }))
            }
            methods::CONVERSATIONS_ARCHIVE => {
                let id = params.get("id").and_then(Value::as_str).ok_or_else(|| {
                    agker_store::backend::BackendError::InvalidInput("id required".into())
                })?;
                let archived =
                    params
                        .get("archived")
                        .and_then(Value::as_bool)
                        .ok_or_else(|| {
                            agker_store::backend::BackendError::InvalidInput(
                                "archived boolean required".into(),
                            )
                        })?;
                Ok(json!({ "conversation": store.archive_conversation(id, archived)? }))
            }
            methods::CONVERSATIONS_DELETE => {
                let id = params.get("id").and_then(Value::as_str).ok_or_else(|| {
                    agker_store::backend::BackendError::InvalidInput("id required".into())
                })?;
                let confirm = params.get("confirm").and_then(Value::as_bool) == Some(true);
                store.delete_conversation(id, confirm)?;
                Ok(json!({ "ok": true }))
            }
            methods::CONVERSATIONS_SEARCH => {
                let query = params.get("query").and_then(Value::as_str).ok_or_else(|| {
                    agker_store::backend::BackendError::InvalidInput("query required".into())
                })?;
                let limit = match params.get("limit") {
                    None => 20,
                    Some(value) => value
                        .as_u64()
                        .filter(|limit| *limit > 0)
                        .ok_or_else(|| {
                            agker_store::backend::BackendError::InvalidInput(
                                "limit must be a positive integer (at most 50 are returned)".into(),
                            )
                        })?
                        .min(50) as usize,
                };
                Ok(json!({ "results": store.search_conversations(query, limit)? }))
            }
            _ => Err(agker_store::backend::BackendError::InvalidInput(
                "unknown backend method".into(),
            )),
        }
    })();
    match result {
        Ok(value) => (value, None),
        Err(error) => (Value::Null, Some(backend_error(error))),
    }
}

async fn dispatch_model_routing(
    app: &App,
    method: &str,
    params: &Value,
) -> Result<Value, (i32, String)> {
    use agker_store::model_routing::{AgentModelRoute, ProviderSave};
    if matches!(
        method,
        "provider.save" | "provider.delete" | "provider.models" | "agentModels.set"
    ) && params.get("token").and_then(Value::as_str) != Some(app.token.as_str())
    {
        return Err((-32010, "session token required".into()));
    }
    if method == "provider.routingStatus" {
        let store = app
            .store
            .lock()
            .map_err(|_| (-32603, "store poisoned".into()))?;
        let legacy_default = store
            .legacy_default_provider_id()
            .map_err(model_routing_error)?
            .map(|id| {
                if id.is_empty() {
                    return Ok(json!({"providerId": null, "state":"unbound"}));
                }
                let state = match store.provider_secret(&id).map_err(model_routing_error)? {
                    None => "missing",
                    Some(secret) if secret.enabled => "enabled",
                    Some(_) => "disabled",
                };
                Ok(json!({"providerId":id,"state":state}))
            })
            .transpose()?;
        return Ok(
            json!({"environmentPinned":environment_provider_pinned(),"legacyDefault":legacy_default,"precedence":["environment","explicit","agent","legacy","native"]}),
        );
    }
    if method == "provider.models" {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "id required".into()))?;
        // Copy the secret inside a short lock; discovery never holds SQLite over await.
        let secret = {
            let store = app
                .store
                .lock()
                .map_err(|_| (-32603, "store poisoned".into()))?;
            store
                .provider_secret(id)
                .map_err(model_routing_error)?
                .ok_or_else(|| (-32001, "provider not found".into()))?
        };
        if !secret.enabled {
            return Err((-32006, "provider is disabled".into()));
        }
        let kind = parse_upstream_kind(&secret.upstream_kind)
            .ok_or_else(|| (-32602, "unsupported upstream kind".into()))?;
        let models = agker_proxy::discover_models(&secret.base_url, &secret.api_key, kind)
            .await
            .map_err(|error| (-32006, error.to_string()))?;
        return Ok(json!(models));
    }
    let store = app
        .store
        .lock()
        .map_err(|_| (-32603, "store poisoned".into()))?;
    match method {
        "provider.get" => {
            let secret = match store
                .legacy_default_provider_id()
                .map_err(model_routing_error)?
            {
                Some(id) if !id.is_empty() => {
                    store.provider_secret(&id).map_err(model_routing_error)?
                }
                _ => None,
            };
            let proxy = app.proxy.lock().ok().and_then(|guard| {
                guard
                    .as_ref()
                    .filter(|handle| handle.active)
                    .map(|handle| handle.base_url.clone())
            });
            Ok(json!({
                "baseUrl": secret.as_ref().map_or("", |secret| &secret.base_url),
                "upstreamKind": secret.as_ref().map_or("openai_chat", |secret| &secret.upstream_kind),
                "hasKey": secret.as_ref().is_some_and(|secret| !secret.api_key.is_empty()),
                "enabled": secret.is_some_and(|secret| secret.enabled),
                "environmentPinned": environment_provider_pinned(),
                "proxy": proxy,
            }))
        }
        "provider.list" => Ok(json!(store.list_providers().map_err(model_routing_error)?)),
        "provider.save" => {
            let input: ProviderSave = serde_json::from_value(params.clone()).map_err(|_| {
                (
                    -32602,
                    "provider requires name, baseUrl, upstreamKind, apiKey and enabled".into(),
                )
            })?;
            // A provider update cannot invalidate existing agent bindings silently.
            let kind = parse_upstream_kind(&input.upstream_kind)
                .ok_or_else(|| (-32602, "unsupported upstream kind".into()))?;
            if let Some(id) = &input.id {
                for route in store
                    .get_agent_model_routes()
                    .map_err(model_routing_error)?
                {
                    if route.provider_id == *id && !agent_supports_upstream(&route.agent, kind) {
                        return Err((-32602,"upstream kind is incompatible with an existing agent route; clear it first".into()));
                    }
                }
            }
            Ok(json!(
                store.save_provider(&input).map_err(model_routing_error)?
            ))
        }
        "provider.delete" => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| (-32602, "id required".into()))?;
            store.delete_provider(id).map_err(model_routing_error)?;
            Ok(json!({"ok":true}))
        }
        "agentModels.get" => Ok(json!(
            store
                .get_agent_model_routes()
                .map_err(model_routing_error)?
        )),
        "agentModels.set" => {
            let route: AgentModelRoute = serde_json::from_value(params.clone()).map_err(|_| {
                (
                    -32602,
                    "agent, providerId and modelId strings required".into(),
                )
            })?;
            if !route.provider_id.is_empty() {
                let secret = store
                    .provider_secret(&route.provider_id)
                    .map_err(model_routing_error)?
                    .ok_or_else(|| (-32001, "provider not found".into()))?;
                let kind = parse_upstream_kind(&secret.upstream_kind)
                    .ok_or_else(|| (-32602, "unsupported upstream kind".into()))?;
                if !agent_supports_upstream(&route.agent, kind) {
                    return Err((-32602, "agent does not support this upstream kind".into()));
                }
            }
            Ok(json!(
                store
                    .set_agent_model_route(&route)
                    .map_err(model_routing_error)?
            ))
        }
        _ => Err((-32601, "method not found".into())),
    }
}

async fn dispatch(app: &App, method: &str, params: &Value) -> (Value, Option<(i32, String)>) {
    if collaboration_runtime::handles(method) {
        return match collaboration_runtime::dispatch(app, method, params) {
            Ok(value) => (value, None),
            Err(error) => (Value::Null, Some(error)),
        };
    }
    if matches!(
        method,
        "provider.list"
            | "provider.get"
            | "provider.save"
            | "provider.delete"
            | "provider.models"
            | "provider.routingStatus"
            | "agentModels.get"
            | "agentModels.set"
    ) {
        return match dispatch_model_routing(app, method, params).await {
            Ok(value) => (value, None),
            Err(error) => (Value::Null, Some(error)),
        };
    }
    if method == "provider.set"
        && params.get("token").and_then(Value::as_str) != Some(app.token.as_str())
    {
        return (Value::Null, Some((-32010, "session token required".into())));
    }
    if method == "provider.set" {
        return (
            Value::Null,
            Some((
                -32602,
                "provider.set is obsolete; use provider.save and agentModels.set".into(),
            )),
        );
    }
    if matches!(
        method,
        methods::SKILLS_LIST | methods::SKILLS_SAVE | methods::SKILLS_DELETE
    ) {
        if params.get("token").and_then(Value::as_str) != Some(app.token.as_str()) {
            return (Value::Null, Some((-32010, "session token required".into())));
        }
        let store = match app.store.lock() {
            Ok(store) => store,
            Err(_) => return (Value::Null, Some((-32603, "store poisoned".into()))),
        };
        let result = match method {
            methods::SKILLS_LIST => store.list_skills().map(|skills| json!({"skills":skills,"mcp":{"configured":false,"runtime":false,"status":"not connected"}})),
            methods::SKILLS_SAVE => { let parsed = serde_json::from_value::<agker_store::SkillConfig>(params.get("skill").cloned().unwrap_or(Value::Null)); match parsed { Ok(skill) => store.save_skill(skill, AGENTS).map(|saved| json!({"skill":saved})), Err(_) => return (Value::Null,Some((-32602,"skill with id, name, description and agents required".into()))) } },
            methods::SKILLS_DELETE => match params.get("id").and_then(Value::as_str) { Some(id)=>store.delete_skill(id).map(|_|json!({"ok":true})),None=>return (Value::Null,Some((-32602,"id required".into()))) },
            _ => unreachable!(),
        };
        return match result {
            Ok(value) => (value, None),
            Err(agker_store::SkillError::Invalid(message)) => {
                (Value::Null, Some((-32602, message)))
            }
            Err(agker_store::SkillError::NotFound) => {
                (Value::Null, Some((-32001, "skill not found".into())))
            }
            Err(agker_store::SkillError::Database(_)) => {
                (Value::Null, Some((-32000, "skill storage failed".into())))
            }
        };
    }
    if matches!(
        method,
        methods::SETTINGS_GET
            | methods::SETTINGS_SET
            | methods::SKILLS_LIST
            | methods::SKILLS_SAVE
            | methods::SKILLS_DELETE
            | methods::CONVERSATIONS_RENAME
            | methods::CONVERSATIONS_ARCHIVE
            | methods::CONVERSATIONS_DELETE
            | methods::CONVERSATIONS_SEARCH
    ) {
        if params.get("token").and_then(Value::as_str) != Some(app.token.as_str()) {
            return (Value::Null, Some((-32010, "session token required".into())));
        }
        return dispatch_backend(app, method, params);
    }
    if conversation_runtime::handles(method) {
        return match conversation_runtime::dispatch(
            app,
            method,
            params,
            &Arc::new(Mutex::new(HashMap::new())),
        ) {
            Ok(value) => (value, None),
            Err(error) => (Value::Null, Some(error)),
        };
    }
    if workspace::handles(method) {
        return match workspace::dispatch(app, method, params).await {
            Ok(value) => (value, None),
            Err(message) => (Value::Null, Some((-32010, message))),
        };
    }
    if method == methods::TASKS_CONVERSATIONS {
        if params.get("token").and_then(Value::as_str) != Some(app.token.as_str()) {
            return (Value::Null, Some((-32010, "session token required".into())));
        }
        let task_id = match params.get("taskId") {
            None => None,
            Some(Value::String(id)) if !id.trim().is_empty() => Some(id.as_str()),
            Some(_) => {
                return (
                    Value::Null,
                    Some((-32602, "taskId must be nonempty".into())),
                );
            }
        };
        let store = match app.store.lock() {
            Ok(store) => store,
            Err(_) => return (Value::Null, Some((-32603, "store poisoned".into()))),
        };
        return match store.task_conversation_links(task_id) {
            Ok(links) => (json!({"links": links}), None),
            Err(error) => (Value::Null, Some(conversation_runtime::task_error(error))),
        };
    }
    if method == "conversations.create" && params.get("taskId").is_some() {
        if params.get("token").and_then(Value::as_str) != Some(app.token.as_str()) {
            return (Value::Null, Some((-32010, "session token required".into())));
        }
        let task_id = match params.get("taskId").and_then(Value::as_str) {
            Some(id) if !id.trim().is_empty() => id,
            _ => {
                return (
                    Value::Null,
                    Some((-32602, "taskId must be nonempty".into())),
                );
            }
        };
        let title = params
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("任务讨论");
        let agent = match conversation_agent(app, params) {
            Ok(agent) => agent,
            Err(error) => return (Value::Null, Some(error)),
        };
        let store = match app.store.lock() {
            Ok(store) => store,
            Err(_) => return (Value::Null, Some((-32603, "store poisoned".into()))),
        };
        return match store.create_task_conversation(task_id, title, Some(agent)) {
            Ok(conversation) => (json!(conversation), None),
            Err(error) => (Value::Null, Some(conversation_runtime::task_error(error))),
        };
    }
    if method == "agents.list" {
        let private = private_bin();
        let home = data_home();
        // "Installable" now means Node is present or can be bootstrapped; the
        // UI keeps the button enabled and warns about the download instead.
        let node_ready = agker_agents::node_ready(&home);
        let installable = node_ready || agker_agents::downloads_allowed();
        let mut out = Vec::new();
        for id in AGENTS {
            let path = locate(id, Some(&private));
            let version = match &path {
                // Agent binaries are node shims; probe them with the private
                // runtime instead of whatever `node` the host happens to have.
                Some(p) => tokio::task::block_in_place(|| agker_agents::probe_agent_version(p)),
                None => None,
            };
            out.push(json!({
                "id": id,
                "available": agker_agents::spec_of(id).is_some(),
                "installed": path.is_some(),
                "installable": installable,
                "nodeReady": node_ready,
                // ACP-only agents install fine but cannot take a one-shot turn
                // yet; the UI needs to know before offering them for a chat.
                "chatCapable": agker_agents::capabilities(id).conversation_adapter,
                "chatUnavailableReason": if agker_agents::capabilities(id).conversation_adapter {
                    None
                } else {
                    Some(agker_agents::unsupported_reason(id))
                },
                "capabilities": agker_agents::capabilities(id),
                "path": path.map(|p| p.to_string_lossy().to_string()),
                "version": version,
            }));
        }
        return (Value::Array(out), None);
    }
    if method == "conversations.configuration" || method == "conversations.setProject" {
        if params.get("token").and_then(Value::as_str) != Some(app.token.as_str()) {
            return (Value::Null, Some((-32010, "session token required".into())));
        }
        let cid = params
            .get("conversationId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if cid.is_empty() {
            return (
                Value::Null,
                Some((-32602, "conversationId required".into())),
            );
        }
        let store = match app.store.lock() {
            Ok(store) => store,
            Err(_) => return (Value::Null, Some((-32603, "store poisoned".into()))),
        };
        if method == "conversations.setProject" {
            let project = params
                .get("projectId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            if let Err(err) = store.set_conversation_project(cid, project) {
                return (Value::Null, Some((-32602, err.to_string())));
            }
        }
        let configuration = match store.get_conversation_configuration(cid) {
            Ok(Some(configuration)) => configuration,
            Ok(None) => return (Value::Null, Some((-32001, "conversation not found".into()))),
            Err(err) => return (Value::Null, Some((-32000, err.to_string()))),
        };
        // project_path re-locks the store; never call it while holding the guard.
        drop(store);
        let path = configuration
            .project_id
            .as_deref()
            .and_then(|id| workspace::project_path(app, id).ok());
        return (
            json!({
                "conversationId": configuration.conversation_id,
                "projectId": configuration.project_id,
                "projectPath": path.map(|path| path.to_string_lossy().to_string()),
            }),
            None,
        );
    }
    if method == "agents.log" {
        // The packaged app has no reachable shell, so the installer's own log is
        // surfaced here instead of requiring someone to read the NAS disk.
        let lines = params
            .get("lines")
            .and_then(Value::as_u64)
            .unwrap_or(200)
            .min(2000) as usize;
        let path = data_home().join("logs").join("agent-install.log");
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let tail: Vec<&str> = text
            .lines()
            .rev()
            .take(lines)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return (
            json!({ "path": path.to_string_lossy(), "exists": path.exists(), "lines": tail }),
            None,
        );
    }
    let store = match app.store.lock() {
        Ok(s) => s,
        Err(_) => return (Value::Null, Some((-32603, "store poisoned".into()))),
    };
    match method {
        "conversations.list" => match store.list_conversations() {
            Ok(list) => (serde_json::to_value(list).unwrap_or(Value::Null), None),
            Err(e) => (Value::Null, Some((-32000, e.to_string()))),
        },
        "conversations.create" => {
            let title = params
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("新会话");
            let agent = match conversation_agent(app, params) {
                Ok(agent) => agent,
                Err(error) => return (Value::Null, Some(error)),
            };
            match store.create_conversation(title, Some(agent)) {
                Ok(c) => (serde_json::to_value(c).unwrap_or(Value::Null), None),
                Err(e) => (Value::Null, Some((-32000, e.to_string()))),
            }
        }
        "messages.append" => {
            let cid = params
                .get("conversationId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let role = params.get("role").and_then(Value::as_str).unwrap_or("user");
            let text = params.get("text").and_then(Value::as_str).unwrap_or("");
            match store.append_message(cid, role, text) {
                Ok(m) => (serde_json::to_value(m).unwrap_or(Value::Null), None),
                Err(e) => (Value::Null, Some((-32000, e.to_string()))),
            }
        }
        "tasks.list" => match store.list_tasks() {
            Ok(list) => (serde_json::to_value(list).unwrap_or(Value::Null), None),
            Err(e) => (Value::Null, Some((-32000, e.to_string()))),
        },
        "tasks.children" => {
            let id = params.get("id").and_then(Value::as_str).unwrap_or("");
            match store.children_of(id) {
                Ok(list) => (serde_json::to_value(list).unwrap_or(Value::Null), None),
                Err(e) => (Value::Null, Some((-32000, e.to_string()))),
            }
        }
        "squads.create" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("新团队");
            let agents: Vec<&str> = params
                .get("agents")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            match store.create_squad(name, &agents) {
                Ok(squad) => (serde_json::to_value(squad).unwrap_or(Value::Null), None),
                Err(e) => (Value::Null, Some((-32000, e.to_string()))),
            }
        }
        "squads.list" => match store.list_squads() {
            Ok(list) => (serde_json::to_value(list).unwrap_or(Value::Null), None),
            Err(e) => (Value::Null, Some((-32000, e.to_string()))),
        },
        "tasks.setStatus" => {
            let id = params.get("id").and_then(Value::as_str).unwrap_or("");
            let status = params.get("status").and_then(Value::as_str).unwrap_or("");
            match store.set_task_status(id, status) {
                Ok(found) => (json!({ "ok": found }), None),
                Err(e) => (Value::Null, Some((-32000, e.to_string()))),
            }
        }
        "messages.list" => {
            let cid = params
                .get("conversationId")
                .and_then(Value::as_str)
                .unwrap_or("");
            match store.list_messages(cid) {
                Ok(ms) => (serde_json::to_value(ms).unwrap_or(Value::Null), None),
                Err(e) => (Value::Null, Some((-32000, e.to_string()))),
            }
        }
        _ => (
            Value::Null,
            Some((-32601, format!("unknown method: {method}"))),
        ),
    }
}

/// Board titles come from the instruction; keep them to one readable line.
fn task_title_from(prompt: &str, parent_title: &str) -> String {
    let line = prompt.lines().next().unwrap_or("").trim();
    let base = if line.is_empty() { parent_title } else { line };
    let mut title: String = base.chars().take(80).collect();
    if base.chars().count() > 80 {
        title.push('…');
    }
    title
}

#[cfg(test)]
mod tests {
    use super::node_env;
    use agker_protocol::methods;

    #[test]
    fn browser_origins_must_match_host_exactly() {
        use axum::http::{HeaderMap, HeaderValue};
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("nas.example:4790"));
        assert!(super::same_origin(&headers));
        headers.insert(
            "origin",
            HeaderValue::from_static("http://nas.example:4790"),
        );
        assert!(super::same_origin(&headers));
        for origin in [
            "https://evil.example",
            "null",
            "http://nas.example:4790.evil.example",
            "http://nas.example:4790/path",
        ] {
            headers.insert("origin", HeaderValue::from_str(origin).unwrap());
            assert!(!super::same_origin(&headers));
        }
    }

    #[tokio::test]
    async fn workspace_requires_session_token_before_any_io() {
        use std::sync::{Arc, Mutex};
        let app = super::App {
            port: 0,
            home: std::env::temp_dir(),
            workspace_roots: Vec::new(),
            token: Arc::new("required-token".into()),
            public_dir: Arc::new(String::new()),
            store: Arc::new(Mutex::new(agker_store::Store::open_memory().unwrap())),
            proxy: Arc::new(Mutex::new(None)),
            installing: Arc::new(Mutex::new(std::collections::HashSet::new())),
            commands: agker_agentd::commands::CommandManager::default(),
            #[cfg(test)]
            turn_fixture: None,
        };
        for method in [
            "projects.add",
            "files.read",
            "files.write",
            "commands.start",
            "ports.list",
        ] {
            let (_, error) =
                super::dispatch(&app, method, &serde_json::json!({"token":"incorrect"})).await;
            assert_eq!(error.unwrap().1, "session token required");
        }
    }

    // Runs on every platform: pause/cancel transitions and their guards do not need a CLI.
    #[test]
    fn collaboration_pause_and_cancel_rpc_are_guarded_and_idempotent() {
        use serde_json::json;
        let store = agker_store::Store::open_memory().unwrap();
        let project = store
            .save_project("fixture", "/fixture/rpc-project")
            .unwrap();
        let squad = store.create_squad("team", &["claude"]).unwrap();
        store
            .set_squad_project(&squad.id, &project.id, "/fixture/rpc-project")
            .unwrap();
        let run = store
            .collaboration_start(
                &squad.id,
                "goal",
                "rpc-pause",
                &[agker_store::CollaborationStepInput {
                    agent: "claude".into(),
                    role: "worker".into(),
                    instruction: "inspect".into(),
                    skill_refs: Vec::new(),
                }],
            )
            .unwrap()
            .run;
        let app = routing_test_app(store);
        let call = |method: &str, params: serde_json::Value| {
            super::collaboration_runtime::dispatch(&app, method, &params)
        };

        let error = call("squads.pause", json!({"runId":run.id,"token":"wrong"})).unwrap_err();
        assert_eq!(error.0, -32010);

        let paused = call(
            "squads.pause",
            json!({"runId":run.id,"token":"test-token","reason":"维护窗口"}),
        )
        .unwrap();
        assert_eq!(paused["status"], "paused");
        assert_eq!(
            paused["events"].as_array().unwrap().last().unwrap()["note"],
            "维护窗口"
        );
        let repeated = call("squads.pause", json!({"runId":run.id,"token":"test-token"})).unwrap();
        assert_eq!(repeated, paused, "repeat pause changes nothing");

        let cancelled = call(
            "squads.cancel",
            json!({"runId":run.id,"token":"test-token","reason":"需求取消"}),
        )
        .unwrap();
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["cancelReason"], "需求取消");
        let repeated = call(
            "squads.cancel",
            json!({"runId":run.id,"token":"test-token"}),
        )
        .unwrap();
        assert_eq!(repeated, cancelled, "repeat cancel keeps the first reason");

        for method in ["squads.resume", "squads.pause"] {
            let error = call(method, json!({"runId":run.id,"token":"test-token"})).unwrap_err();
            assert_eq!(error.0, -32009, "{method} must be refused after cancel");
        }
        let error = call(
            "squads.pause",
            json!({"runId":"missing","token":"test-token"}),
        )
        .unwrap_err();
        assert_eq!(error.0, -32001);
    }

    #[tokio::test]
    async fn skill_config_rpc_is_token_gated_and_mcp_stays_unavailable() {
        let app = routing_test_app(agker_store::Store::open_memory().unwrap());
        let bad = super::dispatch(
            &app,
            methods::SKILLS_LIST,
            &serde_json::json!({"token":"wrong"}),
        )
        .await;
        assert_eq!(bad.1.unwrap().0, -32010);
        let skill = serde_json::json!({"id":"rpc-skill","name":"Review","description":"notes","agents":["claude"]});
        let saved = super::dispatch(
            &app,
            methods::SKILLS_SAVE,
            &serde_json::json!({"token":"test-token","skill":skill}),
        )
        .await;
        assert!(saved.1.is_none(), "{:?}", saved.1);
        let listed = super::dispatch(
            &app,
            methods::SKILLS_LIST,
            &serde_json::json!({"token":"test-token"}),
        )
        .await;
        assert_eq!(listed.0["skills"][0]["name"], "Review");
        assert_eq!(listed.0["mcp"]["runtime"], false);
        let removed = super::dispatch(
            &app,
            methods::SKILLS_DELETE,
            &serde_json::json!({"token":"test-token","id":"rpc-skill"}),
        )
        .await;
        assert!(removed.1.is_none());
        assert!(
            super::dispatch(
                &app,
                methods::SKILLS_LIST,
                &serde_json::json!({"token":"test-token"})
            )
            .await
            .0["skills"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    fn routing_test_app(store: agker_store::Store) -> super::App {
        use std::sync::{Arc, Mutex};
        super::App {
            port: 0,
            home: std::env::temp_dir(),
            workspace_roots: Vec::new(),
            token: Arc::new("test-token".into()),
            public_dir: Arc::new(String::new()),
            store: Arc::new(Mutex::new(store)),
            proxy: Arc::new(Mutex::new(None)),
            installing: Arc::new(Mutex::new(std::collections::HashSet::new())),
            commands: agker_agentd::commands::CommandManager::default(),
            turn_fixture: None,
        }
    }

    #[test]
    fn stale_legacy_settings_never_supply_an_upstream_after_migration() {
        let app = routing_test_app(agker_store::Store::open_memory().unwrap());
        app.store
            .lock()
            .unwrap()
            .set_settings(&[
                ("provider.base_url", "https://obsolete.invalid/v1"),
                ("provider.api_key", "obsolete-fixture-key"),
            ])
            .unwrap();
        let route = super::resolve_route_with_environment(&app, "claude", None, None, false, None)
            .expect("clean database can still use native routing");
        assert!(
            route.upstream.is_none(),
            "obsolete settings selected an upstream"
        );
    }

    #[tokio::test]
    async fn obsolete_provider_set_cannot_restore_a_global_provider() {
        let app = routing_test_app(agker_store::Store::open_memory().unwrap());
        let params = serde_json::json!({
            "token":app.token.as_str(), "baseUrl":"https://obsolete.invalid/v1",
            "apiKey":"obsolete-fixture-key", "enabled":true,
        });
        let (_, error) = super::dispatch(&app, "provider.set", &params).await;
        assert_eq!(error.unwrap().0, -32602);
        let (provider, error) = super::dispatch(&app, "provider.get", &serde_json::json!({})).await;
        assert!(error.is_none());
        assert_eq!(provider["baseUrl"], "");
        assert_eq!(provider["enabled"], false);
        assert_eq!(provider["hasKey"], false);
        let (status, error) =
            super::dispatch(&app, "provider.routingStatus", &serde_json::json!({})).await;
        assert!(error.is_none());
        assert_eq!(status["legacyDefault"], serde_json::Value::Null);
        assert!(
            app.store
                .lock()
                .unwrap()
                .provider_settings()
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn conversation_project_binding_requires_token_and_roundtrips() {
        let app = super::App {
            port: 0,
            home: std::env::temp_dir(),
            workspace_roots: Vec::new(),
            token: std::sync::Arc::new("bind-token".into()),
            public_dir: std::sync::Arc::new(String::new()),
            store: std::sync::Arc::new(std::sync::Mutex::new(
                agker_store::Store::open_memory().unwrap(),
            )),
            proxy: std::sync::Arc::new(std::sync::Mutex::new(None)),
            installing: std::sync::Arc::new(
                std::sync::Mutex::new(std::collections::HashSet::new()),
            ),
            commands: agker_agentd::commands::CommandManager::default(),
            #[cfg(test)]
            turn_fixture: None,
        };
        let (conversation, project) = {
            let store = app.store.lock().unwrap();
            let conversation = store
                .create_conversation("binding", Some("claude"))
                .unwrap();
            let project = store.save_project("Demo", "/tmp/agker-bind-demo").unwrap();
            (conversation, project)
        };
        let unauthorized =
            serde_json::json!({"conversationId": conversation.id, "projectId": project.id});
        assert_eq!(
            super::dispatch(&app, "conversations.setProject", &unauthorized)
                .await
                .1
                .unwrap()
                .0,
            -32010
        );
        let bind = serde_json::json!({"conversationId": conversation.id, "projectId": project.id, "token": "bind-token"});
        let (value, error) = super::dispatch(&app, "conversations.setProject", &bind).await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(value["projectId"], project.id);
        // The stored selection is what run_turn resolves through the workspace guard.
        let stored = app
            .store
            .lock()
            .unwrap()
            .get_conversation_configuration(&conversation.id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.project_id.as_deref(), Some(project.id.as_str()));
        let missing = serde_json::json!({"conversationId": conversation.id, "projectId": "missing", "token": "bind-token"});
        assert_eq!(
            super::dispatch(&app, "conversations.setProject", &missing)
                .await
                .1
                .unwrap()
                .0,
            -32602
        );
        let clear = serde_json::json!({"conversationId": conversation.id, "token": "bind-token"});
        let (value, error) = super::dispatch(&app, "conversations.setProject", &clear).await;
        assert!(error.is_none());
        assert!(value["projectId"].is_null());
    }

    #[tokio::test]
    async fn backend_rpc_requires_token_and_roundtrips_settings_and_conversations() {
        let app = super::App {
            port: 0,
            home: std::env::temp_dir(),
            workspace_roots: Vec::new(),
            token: std::sync::Arc::new("backend-token".into()),
            public_dir: std::sync::Arc::new(String::new()),
            store: std::sync::Arc::new(std::sync::Mutex::new(
                agker_store::Store::open_memory().unwrap(),
            )),
            proxy: std::sync::Arc::new(std::sync::Mutex::new(None)),
            installing: std::sync::Arc::new(
                std::sync::Mutex::new(std::collections::HashSet::new()),
            ),
            commands: agker_agentd::commands::CommandManager::default(),
            #[cfg(test)]
            turn_fixture: Some(std::sync::Arc::new(std::env::current_exe().unwrap())),
        };
        for method in [
            methods::SETTINGS_GET,
            methods::SETTINGS_SET,
            methods::CONVERSATIONS_RENAME,
            methods::CONVERSATIONS_ARCHIVE,
            methods::CONVERSATIONS_DELETE,
            methods::CONVERSATIONS_SEARCH,
            methods::TASKS_CONVERSATIONS,
        ] {
            let (_, error) =
                super::dispatch(&app, method, &serde_json::json!({"token": "wrong"})).await;
            assert_eq!(error.expect("token gate").0, -32010, "{method}");
        }

        for params in [
            serde_json::json!({"taskId":"missing"}),
            serde_json::json!({"taskId":"missing","token":"wrong"}),
        ] {
            assert_eq!(
                super::dispatch(&app, "conversations.create", &params)
                    .await
                    .1
                    .unwrap()
                    .0,
                -32010
            );
        }
        let task = app
            .store
            .lock()
            .unwrap()
            .create_task("Discussion fixture", Some("claude"))
            .unwrap();
        // Both API paths reject invalid capabilities and missing installation
        // before writing anything. The installation fixture never invokes a CLI.
        for task_id in [None, Some(task.id.as_str())] {
            for (agent, installed, expected) in [
                ("unknown-agent", true, Some(-32602)),
                ("pi", true, Some(-32005)),
                ("claude", false, Some(-32002)),
                ("claude", true, None),
            ] {
                let mut isolated = app.clone();
                isolated.store = std::sync::Arc::new(std::sync::Mutex::new(
                    agker_store::Store::open_memory().unwrap(),
                ));
                let isolated_task = isolated
                    .store
                    .lock()
                    .unwrap()
                    .create_task("gate", Some("claude"))
                    .unwrap();
                isolated.turn_fixture = Some(std::sync::Arc::new(if installed {
                    std::env::current_exe().unwrap()
                } else {
                    std::path::PathBuf::from("nonexistent-conversation-gate-fixture")
                }));
                let mut params = serde_json::json!({"agent":agent,"token":"backend-token"});
                if task_id.is_some() {
                    params["taskId"] = serde_json::json!(isolated_task.id);
                }
                let before = isolated
                    .store
                    .lock()
                    .unwrap()
                    .list_conversations()
                    .unwrap()
                    .len();
                let (value, error) =
                    super::dispatch(&isolated, "conversations.create", &params).await;
                assert_eq!(
                    error.as_ref().map(|error| error.0),
                    expected,
                    "{agent} {task_id:?}: {error:?}"
                );
                if expected.is_some() {
                    assert_eq!(
                        isolated
                            .store
                            .lock()
                            .unwrap()
                            .list_conversations()
                            .unwrap()
                            .len(),
                        before
                    );
                } else {
                    assert_eq!(value["agent"], "claude");
                    assert!(
                        value["projectId"].is_null(),
                        "ordinary chat needs no project"
                    );
                }
            }
        }
        let token = serde_json::json!("backend-token");
        let (discussion, error) = super::dispatch(
            &app,
            "conversations.create",
            &serde_json::json!({
                "taskId":task.id,"title":"Task discussion","agent":"claude","token":token
            }),
        )
        .await;
        assert!(error.is_none(), "{error:?}");
        let (links, error) = super::dispatch(
            &app,
            methods::TASKS_CONVERSATIONS,
            &serde_json::json!({
                "taskId":task.id,"token":token
            }),
        )
        .await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(links["links"][0]["conversationId"], discussion["id"]);
        assert_eq!(links["links"][0]["kind"], "discussion");
        assert_eq!(
            super::dispatch(
                &app,
                methods::TASKS_CONVERSATIONS,
                &serde_json::json!({
                    "taskId":"missing","token":token
                })
            )
            .await
            .1
            .unwrap()
            .0,
            -32001
        );
        let (value, error) = super::dispatch(
            &app,
            methods::SETTINGS_GET,
            &serde_json::json!({"token": token}),
        )
        .await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(value["settings"]["palette"], "terracotta");
        assert_eq!(value["settings"]["fontScale"], 1.0);

        let partial =
            serde_json::json!({"token": token, "settings": {"mode": "dark", "fontScale": 1.15}});
        let (value, error) = super::dispatch(&app, methods::SETTINGS_SET, &partial).await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(value["settings"]["mode"], "dark");
        assert_eq!(value["settings"]["palette"], "terracotta");

        let invalid = serde_json::json!({"token": token, "settings": {"palette": "neon"}});
        assert_eq!(
            super::dispatch(&app, methods::SETTINGS_SET, &invalid)
                .await
                .1
                .unwrap()
                .0,
            -32602
        );
        let unknown = serde_json::json!({"token": token, "settings": {"theme": "dark"}});
        assert_eq!(
            super::dispatch(&app, methods::SETTINGS_SET, &unknown)
                .await
                .1
                .unwrap()
                .0,
            -32602
        );
        let out_of_range = serde_json::json!({"token": token, "settings": {"fontScale": 2}});
        assert_eq!(
            super::dispatch(&app, methods::SETTINGS_SET, &out_of_range)
                .await
                .1
                .unwrap()
                .0,
            -32602
        );

        let conversation = app
            .store
            .lock()
            .unwrap()
            .create_conversation("Deploy notes", Some("claude"))
            .unwrap();
        let rename =
            serde_json::json!({"token": token, "id": conversation.id, "title": "  Renamed  "});
        let (value, error) = super::dispatch(&app, methods::CONVERSATIONS_RENAME, &rename).await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(value["conversation"]["title"], "Renamed");
        let blank = serde_json::json!({"token": token, "id": conversation.id, "title": "   "});
        assert_eq!(
            super::dispatch(&app, methods::CONVERSATIONS_RENAME, &blank)
                .await
                .1
                .unwrap()
                .0,
            -32602
        );
        let missing = serde_json::json!({"token": token, "id": "missing", "title": "x"});
        assert_eq!(
            super::dispatch(&app, methods::CONVERSATIONS_RENAME, &missing)
                .await
                .1
                .unwrap()
                .0,
            -32001
        );

        let archive = serde_json::json!({"token": token, "id": conversation.id, "archived": true});
        let (value, error) = super::dispatch(&app, methods::CONVERSATIONS_ARCHIVE, &archive).await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(value["conversation"]["archived"], true);
        let list = super::dispatch(&app, "conversations.list", &serde_json::json!({}))
            .await
            .0;
        assert_eq!(
            list[0]["archived"], true,
            "list must expose the archived flag"
        );

        app.store
            .lock()
            .unwrap()
            .append_message(&conversation.id, "user", "rollback keyword")
            .unwrap();
        let search = serde_json::json!({"token": token, "query": "KEYWORD", "limit": 100});
        let (value, error) = super::dispatch(&app, methods::CONVERSATIONS_SEARCH, &search).await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(value["results"].as_array().unwrap().len(), 1);
        assert_eq!(value["results"][0]["id"], conversation.id);
        assert_eq!(value["results"][0]["archived"], true);
        assert!(
            value["results"][0]["snippet"]
                .as_str()
                .unwrap()
                .chars()
                .count()
                <= 160
        );

        let unconfirmed = serde_json::json!({"token": token, "id": conversation.id});
        assert_eq!(
            super::dispatch(&app, methods::CONVERSATIONS_DELETE, &unconfirmed)
                .await
                .1
                .unwrap()
                .0,
            -32602
        );
        let delete = serde_json::json!({"token": token, "id": conversation.id, "confirm": true});
        let (value, error) = super::dispatch(&app, methods::CONVERSATIONS_DELETE, &delete).await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(value["ok"], true);
        let history = serde_json::json!({"token": token, "conversationId": conversation.id});
        assert_eq!(
            super::dispatch(&app, "conversations.history", &history)
                .await
                .1
                .unwrap()
                .0,
            -32001
        );
        let gone = serde_json::json!({"token": token, "query": "keyword"});
        assert_eq!(
            super::dispatch(&app, methods::CONVERSATIONS_SEARCH, &gone)
                .await
                .0["results"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let dir =
            std::env::temp_dir().join(format!("agker-web-{name}-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn node_env_prepends_runtime_dirs() {
        let home = scratch("node-env");
        std::fs::create_dir_all(home.join("node/bin")).expect("create bin");
        std::fs::create_dir_all(home.join("node/lib")).expect("create lib");

        let env = node_env(&home);
        let path = env
            .iter()
            .find(|(key, _)| key == "PATH")
            .expect("PATH is set")
            .1
            .clone();
        assert!(
            path.starts_with(&format!("{}/node/bin", home.display())),
            "PATH: {path}"
        );
        let lib = env
            .iter()
            .find(|(key, _)| key == "LD_LIBRARY_PATH")
            .expect("LD_LIBRARY_PATH is set")
            .1
            .clone();
        assert!(
            lib.starts_with(&format!("{}/node/lib", home.display())),
            "LD_LIBRARY_PATH: {lib}"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn node_env_is_empty_without_runtime() {
        let home = scratch("no-node");
        assert!(node_env(&home).is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }
}
