//! Deterministic loopback fixtures for SSE end-of-stream semantics.
//!
//! No live provider is contacted: every case serves a fixed byte body from an
//! in-process axum upstream and asserts what the proxy reports to the caller.
//! The question under test is narrow — when an upstream stream ends, does the
//! proxy distinguish a protocol-legal completion from a truncated one?

use std::net::SocketAddr;

use agker_proxy::{ProxyConfig, ProxyState, Upstream, UpstreamKind, router};
use axum::{
    Router,
    body::{Body, Bytes},
    http::StatusCode,
    response::Response,
    routing::post,
};
use futures_util::StreamExt;
use serde_json::json;

fn client() -> reqwest::Client {
    // Ambient proxy env vars must not hijack loopback calls.
    reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("client")
}

async fn spawn(app: Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    addr
}

fn sse(body: &'static str) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .body(Body::from(body))
        .expect("sse response")
}

/// Serves one fixed SSE body on `/v1/chat/completions`.
async fn chat_upstream(body: &'static str) -> SocketAddr {
    spawn(Router::new().route(
        "/v1/chat/completions",
        post(move || async move { sse(body) }),
    ))
    .await
}

/// Serves one fixed SSE body on `/v1/messages` (Anthropic same-wire upstream).
async fn anthropic_upstream(body: &'static str) -> SocketAddr {
    spawn(Router::new().route("/v1/messages", post(move || async move { sse(body) }))).await
}

async fn proxy_for(upstream: SocketAddr, kind: UpstreamKind) -> SocketAddr {
    let config = ProxyConfig {
        listen_port: 0,
        upstream: Upstream {
            base_url: format!("http://{upstream}/v1"),
            api_key: "fixture-upstream-key".to_string(),
            kind,
        },
    };
    spawn(router(ProxyState::with_client(config, None, client()))).await
}

async fn post_stream(proxy: SocketAddr, path: &str, payload: serde_json::Value) -> String {
    let response = client()
        .post(format!("http://{proxy}{path}"))
        .json(&payload)
        .send()
        .await
        .expect("send");
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "fixture call must succeed"
    );
    response.text().await.expect("body")
}

fn event_names(sse: &str) -> Vec<String> {
    sse.lines()
        .filter_map(|line| line.strip_prefix("event: "))
        .map(|name| name.trim().to_string())
        .collect()
}

const CONTENT_CHUNK: &str =
    "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hello\"}}]}\n\n";
const FINISH_CHUNK: &str = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}\n\n";
const DONE: &str = "data: [DONE]\n\n";

fn messages_payload() -> serde_json::Value {
    json!({"model":"fixture","max_tokens":16,"stream":true,
           "messages":[{"role":"user","content":"hi"}]})
}

fn responses_payload() -> serde_json::Value {
    json!({"model":"fixture","stream":true,"input":"hi"})
}

// --- translated streams (upstream wire is OpenAI Chat Completions) ----------

#[tokio::test]
async fn anthropic_legal_completion_with_done_marker_reports_success() {
    let body = format!("{CONTENT_CHUNK}{FINISH_CHUNK}{DONE}");
    let body: &'static str = Box::leak(body.into_boxed_str());
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    let events = event_names(&text);
    assert!(events.contains(&"message_stop".to_string()), "{text}");
    assert!(!events.contains(&"error".to_string()), "{text}");
    assert!(text.contains("Hello"), "{text}");
}

#[tokio::test]
async fn anthropic_finish_reason_without_done_marker_is_a_legal_completion() {
    // `[DONE]` is not forced: a chunk carrying a non-null `finish_reason`
    // is the upstream's own completion signal for this wire.
    let body = format!("{CONTENT_CHUNK}{FINISH_CHUNK}");
    let body: &'static str = Box::leak(body.into_boxed_str());
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    let events = event_names(&text);
    assert!(events.contains(&"message_stop".to_string()), "{text}");
    assert!(!events.contains(&"error".to_string()), "{text}");
}

#[tokio::test]
async fn anthropic_eof_without_completion_marker_is_not_reported_as_success() {
    let proxy = proxy_for(chat_upstream(CONTENT_CHUNK).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    let events = event_names(&text);
    assert!(
        events.contains(&"error".to_string()),
        "truncated upstream must surface an error frame, got: {text}"
    );
    assert!(
        !events.contains(&"message_stop".to_string()),
        "truncated upstream must not emit a successful terminal frame, got: {text}"
    );
    assert!(
        !text.contains("\"stop_reason\":\"end_turn\""),
        "truncated upstream must not claim a stop reason, got: {text}"
    );
}

#[tokio::test]
async fn responses_eof_without_completion_marker_is_not_reported_as_success() {
    let proxy = proxy_for(chat_upstream(CONTENT_CHUNK).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/responses", responses_payload()).await;
    assert!(
        text.contains("response.failed"),
        "truncated upstream must surface response.failed, got: {text}"
    );
    assert!(
        !text.contains("response.completed"),
        "truncated upstream must not emit response.completed, got: {text}"
    );
}

#[tokio::test]
async fn partial_final_frame_is_not_reported_as_success() {
    // The connection dies in the middle of a data frame.
    let body = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hel";
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    let events = event_names(&text);
    assert!(
        events.contains(&"error".to_string()),
        "residual frame must surface an error frame, got: {text}"
    );
    assert!(
        !events.contains(&"message_stop".to_string()),
        "residual frame must not emit a successful terminal frame, got: {text}"
    );
}

#[tokio::test]
async fn upstream_transport_error_midstream_is_not_reported_as_success() {
    use futures_util::stream;
    let upstream = spawn(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            // The first chunk must reach the caller so the failure really is
            // mid-stream rather than a pre-header connection error.
            let body = stream::once(async {
                Ok::<_, std::io::Error>(Bytes::from_static(CONTENT_CHUNK.as_bytes()))
            })
            .chain(stream::once(async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                Err::<Bytes, std::io::Error>(std::io::Error::other("fixture transport failure"))
            }));
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "text/event-stream")
                .body(Body::from_stream(body))
                .expect("sse response")
        }),
    ))
    .await;
    let proxy = proxy_for(upstream, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    let events = event_names(&text);
    assert!(
        !events.contains(&"message_stop".to_string()),
        "a failed upstream stream must not emit a successful terminal frame, got: {text}"
    );
    assert!(
        events.contains(&"error".to_string()),
        "a failed upstream stream must surface an error frame, got: {text}"
    );
    assert!(
        !text.contains("fixture transport failure"),
        "upstream error detail must not be echoed to the caller, got: {text}"
    );
}

#[tokio::test]
async fn client_cancellation_does_not_fabricate_completion_and_keeps_proxy_usable() {
    use futures_util::stream;
    let first = CONTENT_CHUNK;
    let last = format!("{FINISH_CHUNK}{DONE}");
    let last: &'static str = Box::leak(last.into_boxed_str());
    let upstream = spawn(Router::new().route(
        "/v1/chat/completions",
        post(move || async move {
            let body = stream::once(async move {
                Ok::<_, std::io::Error>(Bytes::from_static(first.as_bytes()))
            })
            .chain(stream::once(async move {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                Ok::<_, std::io::Error>(Bytes::from_static(last.as_bytes()))
            }));
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "text/event-stream")
                .body(Body::from_stream(body))
                .expect("sse response")
        }),
    ))
    .await;
    let proxy = proxy_for(upstream, UpstreamKind::OpenAiChat).await;

    let mut response = client()
        .post(format!("http://{proxy}/v1/messages"))
        .json(&messages_payload())
        .send()
        .await
        .expect("send");
    let mut seen = String::new();
    while !seen.contains("Hello") {
        let chunk = response
            .chunk()
            .await
            .expect("read")
            .expect("stream ends early");
        seen.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(
        !seen.contains("message_stop"),
        "no terminal frame may be fabricated before the upstream ends: {seen}"
    );
    drop(response); // client cancels mid-stream

    // The aborted request must not leave the proxy in a state that reports
    // success for a later caller: a fresh legal stream still terminates cleanly.
    let legal = format!("{CONTENT_CHUNK}{FINISH_CHUNK}{DONE}");
    let legal: &'static str = Box::leak(legal.into_boxed_str());
    let healthy = proxy_for(chat_upstream(legal).await, UpstreamKind::OpenAiChat).await;
    let text = post_stream(healthy, "/v1/messages", messages_payload()).await;
    assert!(
        event_names(&text).contains(&"message_stop".to_string()),
        "{text}"
    );
    assert!(!event_names(&text).contains(&"error".to_string()), "{text}");
}

// --- strict completion signalling ------------------------------------------

const EMPTY_FINISH_CHUNK: &str =
    "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"\"}]}\n\n";
const UNKNOWN_FINISH_CHUNK: &str = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"eos_token\"}]}\n\n";
/// A frame that stops before its blank-line terminator.
const PARTIAL_TAIL: &str =
    "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hel\"";
/// A complete data line that never got its blank-line terminator.
const UNTERMINATED_TAIL: &str =
    "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hi\"}]}\n";

fn leak(body: String) -> &'static str {
    Box::leak(body.into_boxed_str())
}

/// The proxy must fail closed: an error frame, and no successful terminal frame.
fn assert_failed_closed(text: &str) {
    let events = event_names(text);
    assert!(
        events.contains(&"error".to_string()),
        "expected an error frame, got: {text}"
    );
    assert!(
        !events.contains(&"message_stop".to_string()),
        "a failed stream must not emit a successful terminal frame, got: {text}"
    );
    assert!(
        !text.contains("\"stop_reason\":\"end_turn\""),
        "a failed stream must not claim a stop reason, got: {text}"
    );
}

#[tokio::test]
async fn empty_finish_reason_is_not_a_legal_completion() {
    let body = leak(format!("{CONTENT_CHUNK}{EMPTY_FINISH_CHUNK}"));
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert_failed_closed(&text);
}

#[tokio::test]
async fn unknown_finish_reason_is_not_a_legal_completion() {
    let body = leak(format!("{CONTENT_CHUNK}{UNKNOWN_FINISH_CHUNK}"));
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert_failed_closed(&text);
}

#[tokio::test]
async fn unknown_finish_reason_still_completes_when_the_done_marker_follows() {
    // The terminator is an independent, legal completion signal.
    let body = leak(format!("{CONTENT_CHUNK}{UNKNOWN_FINISH_CHUNK}{DONE}"));
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    let events = event_names(&text);
    assert!(events.contains(&"message_stop".to_string()), "{text}");
    assert!(!events.contains(&"error".to_string()), "{text}");
}

#[tokio::test]
async fn residual_frame_after_done_marker_fails_the_stream() {
    let body = leak(format!("{CONTENT_CHUNK}{FINISH_CHUNK}{DONE}{PARTIAL_TAIL}"));
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert_failed_closed(&text);
}

#[tokio::test]
async fn unterminated_frame_after_done_marker_fails_the_stream() {
    let body = leak(format!(
        "{CONTENT_CHUNK}{FINISH_CHUNK}{DONE}{UNTERMINATED_TAIL}"
    ));
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert_failed_closed(&text);
}

#[tokio::test]
async fn residual_frame_after_finish_reason_completion_fails_the_stream() {
    let body = leak(format!("{CONTENT_CHUNK}{FINISH_CHUNK}{PARTIAL_TAIL}"));
    let proxy = proxy_for(chat_upstream(body).await, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert_failed_closed(&text);
}

#[tokio::test]
async fn transport_error_after_done_marker_is_not_reported_as_success() {
    use futures_util::stream;
    let legal = leak(format!("{CONTENT_CHUNK}{FINISH_CHUNK}{DONE}"));
    let upstream = spawn(Router::new().route(
        "/v1/chat/completions",
        post(move || async move {
            let body = stream::once(async move {
                Ok::<_, std::io::Error>(Bytes::from_static(legal.as_bytes()))
            })
            .chain(stream::once(async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                Err::<Bytes, std::io::Error>(std::io::Error::other("fixture transport failure"))
            }));
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "text/event-stream")
                .body(Body::from_stream(body))
                .expect("sse response")
        }),
    ))
    .await;
    let proxy = proxy_for(upstream, UpstreamKind::OpenAiChat).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert_failed_closed(&text);
    assert!(
        !text.contains("fixture transport failure"),
        "upstream error detail must not be echoed to the caller, got: {text}"
    );
}

// --- same-wire streams: completion stays the upstream protocol's own --------

#[tokio::test]
async fn same_wire_anthropic_truncation_is_forwarded_without_a_fabricated_stop() {
    let body = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\n";
    let proxy = proxy_for(anthropic_upstream(body).await, UpstreamKind::Anthropic).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert!(text.contains("content_block_delta"), "{text}");
    assert!(
        !text.contains("message_stop"),
        "same-wire forwarding must not invent a terminal frame: {text}"
    );
}

#[tokio::test]
async fn same_wire_anthropic_legal_completion_is_forwarded_unchanged() {
    let body = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"done\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
    let proxy = proxy_for(anthropic_upstream(body).await, UpstreamKind::Anthropic).await;

    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    assert!(text.contains("message_stop"), "{text}");
    assert!(!text.contains("event: error"), "{text}");
}
// --- bounded wait for the end of the body after a completion signal --------

use axum::extract::State;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// Flips to `true` when the upstream body is dropped, i.e. when the proxy
/// released the upstream response instead of keeping the connection open.
struct Released(Arc<AtomicBool>);

impl Drop for Released {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// A harmless chunk: no content and no completion signal, so it cannot change
/// what the proxy already decided — it only proves the body is still open.
const IDLE_CHUNK: &str = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{}}]}\n\n";

fn legal_body() -> &'static str {
    leak(format!("{CONTENT_CHUNK}{FINISH_CHUNK}{DONE}"))
}

fn finish_reason_only_body() -> &'static str {
    leak(format!("{CONTENT_CHUNK}{FINISH_CHUNK}"))
}

/// First request: send `first`, then keep the body open forever — silently, or
/// by sending idle chunks. Every later request serves a complete legal stream.
async fn open_ended_upstream(
    first: &'static str,
    keep_sending: bool,
) -> (SocketAddr, Arc<AtomicBool>) {
    let requests = Arc::new(AtomicUsize::new(0));
    let released = Arc::new(AtomicBool::new(false));
    let app = Router::new()
        .route("/v1/chat/completions", post(open_ended_handler))
        .with_state((requests, released.clone(), keep_sending, first));
    (spawn(app).await, released)
}

async fn open_ended_handler(
    State((requests, released, keep_sending, first)): State<(
        Arc<AtomicUsize>,
        Arc<AtomicBool>,
        bool,
        &'static str,
    )>,
) -> Response {
    if requests.fetch_add(1, Ordering::SeqCst) > 0 {
        return sse(legal_body());
    }
    let guard = Released(released);
    let body = futures_util::stream::unfold((guard, 0u32), move |(guard, tick)| async move {
        if tick == 0 {
            return Some((
                Ok::<_, std::io::Error>(Bytes::from_static(first.as_bytes())),
                (guard, 1),
            ));
        }
        if keep_sending {
            tokio::time::sleep(Duration::from_millis(100)).await;
            return Some((
                Ok::<_, std::io::Error>(Bytes::from_static(IDLE_CHUNK.as_bytes())),
                (guard, tick + 1),
            ));
        }
        std::future::pending::<()>().await;
        None
    });
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(body))
        .expect("sse response")
}

/// The proxy must end the stream itself instead of waiting for an upstream
/// that never closes; a caller that hangs forever is the failure this guards.
async fn post_stream_bounded(
    proxy: SocketAddr,
    path: &str,
    payload: serde_json::Value,
    limit: Duration,
) -> String {
    tokio::time::timeout(limit, post_stream(proxy, path, payload))
        .await
        .expect("the proxy must end the stream instead of waiting for the upstream forever")
}

async fn wait_released(flag: &Arc<AtomicBool>) -> bool {
    for _ in 0..40 {
        if flag.load(Ordering::SeqCst) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

async fn assert_follow_up_request_still_completes(proxy: SocketAddr) {
    let text = post_stream(proxy, "/v1/messages", messages_payload()).await;
    let events = event_names(&text);
    assert!(
        events.contains(&"message_stop".to_string()),
        "a later request must still complete normally: {text}"
    );
    assert!(
        !events.contains(&"error".to_string()),
        "a later request must not inherit the earlier failure: {text}"
    );
}

#[tokio::test]
async fn body_that_never_ends_after_the_done_marker_fails_within_a_bounded_wait() {
    let (upstream, released) = open_ended_upstream(legal_body(), false).await;
    let proxy = proxy_for(upstream, UpstreamKind::OpenAiChat).await;

    let started = Instant::now();
    let text = post_stream_bounded(
        proxy,
        "/v1/messages",
        messages_payload(),
        Duration::from_secs(20),
    )
    .await;
    let elapsed = started.elapsed();

    assert_failed_closed(&text);
    assert!(
        elapsed < Duration::from_secs(15),
        "the wait for EOF after a completion signal must be bounded, took {elapsed:?}"
    );
    assert!(
        wait_released(&released).await,
        "the upstream response must be released instead of kept open"
    );
    assert_follow_up_request_still_completes(proxy).await;
}

#[tokio::test]
async fn chunks_after_a_finish_reason_do_not_extend_the_deadline() {
    // The upstream sends a legal `finish_reason` and then keeps the body open
    // with a chunk every 100 ms. If each chunk pushed the deadline back, this
    // request would never end.
    let (upstream, released) = open_ended_upstream(finish_reason_only_body(), true).await;
    let proxy = proxy_for(upstream, UpstreamKind::OpenAiChat).await;

    let started = Instant::now();
    let text = post_stream_bounded(
        proxy,
        "/v1/messages",
        messages_payload(),
        Duration::from_secs(20),
    )
    .await;
    let elapsed = started.elapsed();

    assert_failed_closed(&text);
    assert!(
        elapsed < Duration::from_secs(15),
        "later chunks must not extend the deadline, took {elapsed:?}"
    );
    assert!(
        wait_released(&released).await,
        "the upstream response must be released instead of kept open"
    );
    assert_follow_up_request_still_completes(proxy).await;
}

#[tokio::test]
async fn responses_body_that_never_ends_after_the_done_marker_fails_within_a_bounded_wait() {
    let (upstream, released) = open_ended_upstream(legal_body(), false).await;
    let proxy = proxy_for(upstream, UpstreamKind::OpenAiChat).await;

    let text = post_stream_bounded(
        proxy,
        "/v1/responses",
        responses_payload(),
        Duration::from_secs(20),
    )
    .await;

    assert!(
        text.contains("response.failed"),
        "an upstream that never ends must surface response.failed, got: {text}"
    );
    assert!(
        !text.contains("response.completed"),
        "an upstream that never ends must not emit response.completed, got: {text}"
    );
    assert!(
        wait_released(&released).await,
        "the upstream response must be released instead of kept open"
    );
}
