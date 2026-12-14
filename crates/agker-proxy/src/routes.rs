//! HTTP surface: the three protocol entry points plus a local-token setter.

use std::collections::VecDeque;
use std::sync::Arc;

use futures_util::StreamExt;

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::State,
    http::{
        HeaderMap, StatusCode,
        header::{AUTHORIZATION, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde_json::{Value, json};

use crate::{
    config::UpstreamKind,
    error::{bad_gateway, bad_request, not_implemented, unauthorized},
    state::ProxyState,
    translate,
};

/// Build the router. Callers supply the shared state.
pub fn router(state: Arc<ProxyState>) -> Router {
    Router::new()
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat_completions))
        .route("/v1/messages", post(messages))
        .route("/v1/responses", post(responses))
        .route("/__token", put(set_token))
        .with_state(state)
}

fn join(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

fn bearer(key: &str) -> String {
    format!("Bearer {key}")
}

fn to_status(status: reqwest::StatusCode) -> StatusCode {
    StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

/// Reject only when a token is configured and the caller's bearer is wrong/absent.
fn check_auth(state: &ProxyState, headers: &HeaderMap) -> Option<Response> {
    let expected = state.token()?;
    let matches = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|token| token.trim() == expected)
        .unwrap_or(false);
    if matches { None } else { Some(unauthorized()) }
}

/// Return only locally generated diagnostics; provider bodies/headers may contain credentials.
fn upstream_error(status: StatusCode, protocol: UpstreamKind) -> Response {
    let mut body = json!({
        "error": { "type": "upstream_error", "message": "upstream request failed" }
    });
    if matches!(protocol, UpstreamKind::Anthropic) {
        body["type"] = json!("error");
        body["error"]["type"] = json!("api_error");
    }
    (status, Json(body)).into_response()
}

/// Stream successful same-wire bodies unchanged; never consume provider error bodies.
fn pipe_upstream(resp: reqwest::Response, protocol: UpstreamKind) -> Response {
    let status = to_status(resp.status());
    if !status.is_success() {
        return upstream_error(status, protocol);
    }
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/json")
        .to_string();
    let stream = resp.bytes_stream();
    let builder = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, content_type);
    match builder.body(Body::from_stream(stream)) {
        Ok(response) => response,
        Err(_) => bad_gateway("failed to build response body"),
    }
}

/// How long a translated stream keeps waiting for the upstream body to end
/// after the upstream itself signalled a legal completion.
///
/// A Chat Completions provider closes the body as soon as it has sent its
/// completion signal, so a short grace is enough to receive what may still be
/// in flight behind it — a trailing `usage` chunk, a last blank line an
/// intermediary has not flushed yet — and to notice that the tail was cut in
/// the middle of a frame. Waiting without a bound is not acceptable: an
/// upstream that simply keeps the connection open (keep-alive comments, a
/// stalled intermediary) would leave this caller without any terminal frame,
/// forever. The wait is therefore capped by an absolute deadline measured
/// from the completion signal, and chunks that arrive afterwards do not push
/// it back; when it expires the stream fails closed and the upstream response
/// is released.
const COMPLETION_EOF_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// The upstream body of a translated stream, so it can be released before the
/// stream itself ends.
type UpstreamBody =
    std::pin::Pin<Box<dyn futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Send>>;
/// Translates an upstream SSE body on the fly: each decoded event is emitted as
/// soon as it arrives, so callers see the first token before the provider stops.
fn translated_sse(
    resp: reqwest::Response,
    translator: crate::stream::Translator,
    model: String,
) -> Response {
    struct State {
        /// `None` once the proxy gave up and released the upstream response.
        upstream: Option<UpstreamBody>,
        decoder: crate::stream::Decoder,
        translator: crate::stream::Translator,
        model: String,
        pending: VecDeque<Bytes>,
        closing: bool,
        /// Set once the upstream itself signalled a legal completion.
        completed: bool,
        /// Set once the upstream sent its `[DONE]` terminator. The body is
        /// still drained to EOF afterwards, so a truncated tail or a
        /// transport failure behind the marker cannot pass as a clean end.
        terminated: bool,
        /// Absolute instant by which the body must have ended once a
        /// completion was signalled. Fixed at the signal, never extended.
        deadline: Option<tokio::time::Instant>,
    }

    let mut initial = translator;
    let head = initial.start(&model);
    let state = State {
        upstream: Some(Box::pin(resp.bytes_stream())),
        decoder: crate::stream::Decoder::default(),
        translator: initial,
        model,
        pending: VecDeque::from([Bytes::from(head)]),
        closing: false,
        completed: false,
        terminated: false,
        deadline: None,
    };

    let stream = futures_util::stream::unfold(Some(state), |state| async move {
        let mut state = state?;
        loop {
            if let Some(bytes) = state.pending.pop_front() {
                return Some((Ok::<_, std::convert::Infallible>(bytes), Some(state)));
            }
            if state.closing {
                return None;
            }
            // Once a completion was signalled the body must end by an
            // absolute deadline; later chunks do not extend it.
            let next = {
                let Some(upstream) = state.upstream.as_mut() else {
                    // Only set after the proxy gave up; the stream is closed there.
                    return None;
                };
                match state.deadline {
                    Some(deadline) => tokio::time::timeout_at(deadline, upstream.next()).await,
                    None => Ok(upstream.next().await),
                }
            };
            let next = match next {
                Ok(next) => next,
                Err(_elapsed) => {
                    // Fixed local text, and no successful terminal frame:
                    // the body never ended, so nothing proves the tail was
                    // delivered. Releasing the response drops the upstream
                    // connection instead of holding it open.
                    state.upstream = None;
                    state.pending.push_back(Bytes::from(
                        state
                            .translator
                            .error("upstream stream did not end after a completion signal"),
                    ));
                    state.closing = true;
                    continue;
                }
            };
            match next {
                Some(Ok(chunk)) => {
                    for event in state.decoder.push(&chunk) {
                        let event = event.trim();
                        if event.is_empty() {
                            continue;
                        }
                        if event == "[DONE]" {
                            // The terminator is a legal completion, but the
                            // body is still drained to EOF: a truncated frame
                            // or a transport failure behind it must not be
                            // reported as a finished answer.
                            state.completed = true;
                            state.terminated = true;
                            // First signal wins: the wait for EOF starts here
                            // and no later chunk can move the deadline.
                            state.deadline.get_or_insert_with(|| {
                                tokio::time::Instant::now() + COMPLETION_EOF_GRACE
                            });
                            continue;
                        }
                        if state.terminated {
                            // Nothing after the terminator belongs to the
                            // answer; it is only decoded to detect residue.
                            continue;
                        }
                        let translated = state.translator.chunk(event, &state.model);
                        if !translated.is_empty() {
                            state.pending.push_back(Bytes::from(translated));
                        }
                        if crate::stream::signals_completion(event) {
                            state.completed = true;
                            state.deadline.get_or_insert_with(|| {
                                tokio::time::Instant::now() + COMPLETION_EOF_GRACE
                            });
                        }
                    }
                }
                Some(Err(_)) => {
                    // Fixed local text: a reqwest error string can carry
                    // upstream URLs and other provider detail.
                    state.pending.push_back(Bytes::from(
                        state.translator.error("upstream stream failed"),
                    ));
                    state.closing = true;
                }
                None => {
                    // A residual frame means the body was cut mid-frame; fail
                    // closed even when a completion marker was already seen.
                    let terminal = match state.decoder.finish() {
                        crate::stream::End::Truncated { .. } => state
                            .translator
                            .error("upstream stream ended inside an incomplete frame"),
                        crate::stream::End::Clean if state.completed => {
                            state.translator.finish(&state.model)
                        }
                        crate::stream::End::Clean => state
                            .translator
                            .error("upstream stream ended before a completion signal"),
                    };
                    state.pending.push_back(Bytes::from(terminal));
                    state.closing = true;
                }
            }
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/event-stream")
        .header("cache-control", "no-cache")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| bad_gateway("failed to build SSE body"))
}

async fn models(State(state): State<Arc<ProxyState>>, headers: HeaderMap) -> Response {
    if let Some(response) = check_auth(&state, &headers) {
        return response;
    }
    let upstream = state.upstream();
    if !matches!(upstream.kind, UpstreamKind::OpenAiChat) {
        return not_implemented("anthropic upstream is not implemented yet");
    }
    let url = join(&upstream.base_url, "models");
    let result = state
        .http
        .get(url)
        .header(AUTHORIZATION, bearer(&upstream.api_key))
        .send()
        .await;

    match result {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(value) => {
                state.cache_models(&value);
                (StatusCode::OK, Json(value)).into_response()
            }
            Err(_) => (StatusCode::OK, Json(state.models_fallback())).into_response(),
        },
        _ => (StatusCode::OK, Json(state.models_fallback())).into_response(),
    }
}

async fn chat_completions(
    State(state): State<Arc<ProxyState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(response) = check_auth(&state, &headers) {
        return response;
    }
    let upstream = state.upstream();
    if !matches!(upstream.kind, UpstreamKind::OpenAiChat) {
        return not_implemented("anthropic upstream is not implemented yet");
    }
    let url = join(&upstream.base_url, "chat/completions");
    let result = state
        .http
        .post(url)
        .header(AUTHORIZATION, bearer(&upstream.api_key))
        .header(CONTENT_TYPE, "application/json")
        .body(body.to_vec())
        .send()
        .await;

    match result {
        Ok(resp) => pipe_upstream(resp, UpstreamKind::OpenAiChat),
        Err(_) => bad_gateway("upstream request failed"),
    }
}

async fn messages(
    State(state): State<Arc<ProxyState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(response) = check_auth(&state, &headers) {
        return response;
    }
    let upstream = state.upstream();
    if matches!(upstream.kind, UpstreamKind::OpenAiResponses) {
        return not_implemented(
            "Responses upstream cannot serve Anthropic Messages; select a matching protocol",
        );
    }
    if matches!(upstream.kind, UpstreamKind::Anthropic) {
        // Same-wire forwarding preserves tools, images and true SSE streaming.
        let mut request = state
            .http
            .post(join(&upstream.base_url, "messages"))
            .header("x-api-key", &upstream.api_key)
            .header(
                "anthropic-version",
                headers
                    .get("anthropic-version")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("2023-06-01"),
            )
            .header(CONTENT_TYPE, "application/json");
        if let Some(beta) = headers.get("anthropic-beta") {
            request = request.header("anthropic-beta", beta);
        }
        return match request.body(body.to_vec()).send().await {
            Ok(response) => pipe_upstream(response, UpstreamKind::Anthropic),
            Err(_) => bad_gateway("upstream request failed"),
        };
    }
    let request: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(err) => return bad_request(format!("invalid JSON body: {err}")),
    };
    let stream = request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let model = request
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let openai = match translate::anthropic_to_openai(&request) {
        Ok(value) => value,
        Err(err) => return bad_request(err),
    };

    let url = join(&upstream.base_url, "chat/completions");
    let result = state
        .http
        .post(url)
        .header(AUTHORIZATION, bearer(&upstream.api_key))
        .json(&openai)
        .send()
        .await;
    let resp = match result {
        Ok(resp) => resp,
        Err(_) => return bad_gateway("upstream request failed"),
    };

    if !resp.status().is_success() {
        return upstream_error(to_status(resp.status()), UpstreamKind::Anthropic);
    }

    if stream {
        let is_event_stream = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("text/event-stream"));
        if !is_event_stream {
            return bad_gateway(
                "upstream did not return text/event-stream for a streaming request",
            );
        }
        translated_sse(
            resp,
            crate::stream::Translator::Anthropic(Default::default()),
            model,
        )
    } else {
        let value: Value = match resp.json().await {
            Ok(value) => value,
            Err(_) => return bad_gateway("upstream request failed"),
        };
        let translated = translate::openai_to_anthropic(&value, &model);
        (StatusCode::OK, Json(translated)).into_response()
    }
}

async fn responses(
    State(state): State<Arc<ProxyState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(response) = check_auth(&state, &headers) {
        return response;
    }
    let upstream = state.upstream();
    if matches!(upstream.kind, UpstreamKind::OpenAiResponses) {
        return match state
            .http
            .post(join(&upstream.base_url, "responses"))
            .header(AUTHORIZATION, bearer(&upstream.api_key))
            .header(CONTENT_TYPE, "application/json")
            .body(body.to_vec())
            .send()
            .await
        {
            Ok(response) => pipe_upstream(response, UpstreamKind::OpenAiResponses),
            Err(_) => bad_gateway("upstream request failed"),
        };
    }
    if !matches!(upstream.kind, UpstreamKind::OpenAiChat) {
        return not_implemented(
            "Anthropic upstream cannot serve Responses; select a matching protocol",
        );
    }
    let request: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(err) => return bad_request(format!("invalid JSON body: {err}")),
    };
    let stream = request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let model = request
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let openai = match translate::responses_to_openai(&request) {
        Ok(value) => value,
        Err(err) => return bad_request(err),
    };

    let url = join(&upstream.base_url, "chat/completions");
    let result = state
        .http
        .post(url)
        .header(AUTHORIZATION, bearer(&upstream.api_key))
        .json(&openai)
        .send()
        .await;
    let resp = match result {
        Ok(resp) => resp,
        Err(_) => return bad_gateway("upstream request failed"),
    };
    if !resp.status().is_success() {
        return upstream_error(to_status(resp.status()), UpstreamKind::OpenAiResponses);
    }
    if stream {
        let is_event_stream = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("text/event-stream"));
        if !is_event_stream {
            return bad_gateway(
                "upstream did not return text/event-stream for a streaming request",
            );
        }
        return translated_sse(
            resp,
            crate::stream::Translator::Responses(Default::default()),
            model,
        );
    }
    let value: Value = match resp.json().await {
        Ok(value) => value,
        Err(_) => return bad_gateway("upstream request failed"),
    };
    let translated = translate::openai_to_responses(&value, &model);
    (StatusCode::OK, Json(translated)).into_response()
}

async fn set_token(
    State(state): State<Arc<ProxyState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(response) = check_auth(&state, &headers) {
        return response;
    }
    let raw = String::from_utf8_lossy(&body);
    let trimmed = raw.trim();
    let token = if trimmed.starts_with('{') {
        serde_json::from_str::<Value>(trimmed)
            .ok()
            .and_then(|value| {
                value
                    .get("token")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_else(|| trimmed.to_string())
    } else {
        trimmed.to_string()
    };
    if token.is_empty() {
        return bad_request("token must not be empty");
    }
    state.set_token(Some(token));
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}
