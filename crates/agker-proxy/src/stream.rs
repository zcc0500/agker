//! Incremental SSE decoding and streamed protocol translation.
//!
//! Upstream bodies are decoded as they arrive, so the first event reaches the
//! caller before the provider finishes. The decoder keeps unfinished bytes of a
//! multi-byte UTF-8 sequence, tolerates CRLF, ignores comments and `event:`
//! lines, and accepts several `data:` lines per event.

use std::collections::BTreeMap;

use serde_json::{Value, json};

const LF: u8 = 10;
const CR: u8 = 13;

/// Splits a byte stream into `data:` payloads, one event per blank line.
#[derive(Default)]
pub struct Decoder {
    tail: Vec<u8>,
    event: Vec<u8>,
}

impl Decoder {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        let mut events = Vec::new();
        let mut bytes = std::mem::take(&mut self.tail);
        bytes.extend_from_slice(chunk);
        let mut start = 0;
        while let Some(offset) = bytes[start..].iter().position(|byte| *byte == LF) {
            let end = start + offset;
            let mut line = &bytes[start..end];
            if line.last() == Some(&CR) {
                line = &line[..line.len() - 1];
            }
            self.consume_line(line, &mut events);
            start = end + 1;
        }
        self.tail = bytes[start..].to_vec();
        events
    }

    /// Reports how the body ended, so a caller can tell a clean end of
    /// stream from one that stopped in the middle of a frame.
    ///
    /// An SSE frame is only complete once its terminating blank line arrived.
    /// Bytes left over at EOF — a `data:` line without its line
    /// terminator, or a frame without its blank line — are a truncated frame,
    /// not an event, and must never be forwarded as one.
    pub fn finish(&mut self) -> End {
        let tail = std::mem::take(&mut self.tail);
        let event = std::mem::take(&mut self.event);
        if tail.is_empty() && event.is_empty() {
            return End::Clean;
        }
        let mut residual = event;
        if !tail.is_empty() {
            if !residual.is_empty() {
                residual.push(LF);
            }
            residual.extend_from_slice(&tail);
        }
        End::Truncated {
            data: String::from_utf8_lossy(&residual).into_owned(),
        }
    }

    fn consume_line(&mut self, line: &[u8], events: &mut Vec<String>) {
        if line.is_empty() {
            if !self.event.is_empty() {
                events.push(self.take_event());
            }
            return;
        }
        let Some(rest) = line.strip_prefix(b"data:") else {
            // `event:`, `id:`, `retry:` and `:comment` carry nothing we forward.
            return;
        };
        let rest = rest.strip_prefix(b" ").unwrap_or(rest);
        if !self.event.is_empty() {
            self.event.push(LF);
        }
        self.event.extend_from_slice(rest);
    }

    fn take_event(&mut self) -> String {
        let event = std::mem::take(&mut self.event);
        String::from_utf8_lossy(&event).into_owned()
    }
}

/// How an upstream SSE body ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum End {
    /// The body stopped on an event boundary; nothing is left undecoded.
    Clean,
    /// The body stopped inside a frame. `data` is what had been decoded so
    /// far; it is not a legal event and must not be forwarded as one.
    Truncated { data: String },
}

/// `finish_reason` values the Chat Completions wire defines for a choice
/// that finished generating.
///
/// Anything outside this set — an empty string, a non-string, or a vendor
/// value this proxy does not know — is not accepted as a completion signal, so
/// such a stream cannot be reported as a finished answer unless the upstream
/// also sends its `[DONE]` terminator.
const COMPLETION_FINISH_REASONS: [&str; 5] = [
    "stop",
    "length",
    "tool_calls",
    "content_filter",
    "function_call",
];

/// True when an upstream Chat Completions chunk carries a supported
/// `finish_reason`, which is that wire's own completion signal for a choice.
///
/// `[DONE]` is the stream terminator, but it is not the only legal way an
/// OpenAI-compatible upstream ends: a final chunk with a supported
/// `finish_reason` is already complete. An EOF with neither is a truncated
/// stream, not a success.
pub fn signals_completion(data: &str) -> bool {
    let Ok(chunk) = serde_json::from_str::<Value>(data) else {
        return false;
    };
    let Some(choices) = chunk.get("choices").and_then(Value::as_array) else {
        return false;
    };
    choices.iter().any(|choice| {
        choice
            .get("finish_reason")
            .and_then(Value::as_str)
            .is_some_and(|reason| COMPLETION_FINISH_REASONS.contains(&reason))
    })
}

fn frame(event: &str, value: &Value) -> String {
    format!(
        "event: {event}\ndata: {}\n\n",
        serde_json::to_string(value).unwrap_or_default()
    )
}

/// Chat Completions SSE chunks to Anthropic Messages SSE, one chunk at a time.
#[derive(Default)]
pub struct AnthropicStream {
    /// The text block is always index 0; tool blocks follow.
    next_index: usize,
    text_open: bool,
    tools: BTreeMap<u64, ToolBlock>,
    stop_reason: Option<String>,
    input_tokens: i64,
    output_tokens: i64,
}

struct ToolBlock {
    id: String,
    name: String,
    index: usize,
}

impl AnthropicStream {
    pub fn start(&mut self, model: &str) -> String {
        frame(
            "message_start",
            &json!({
                "type": "message_start",
                "message": {
                    "id": "msg_agker", "type": "message", "role": "assistant", "model": model,
                    "content": [], "stop_reason": Value::Null, "stop_sequence": Value::Null,
                    "usage": { "input_tokens": 0, "output_tokens": 0 }
                }
            }),
        )
    }

    /// Translates one upstream `data:` payload; empty when it carries nothing.
    pub fn chunk(&mut self, data: &str, _model: &str) -> String {
        let Ok(chunk) = serde_json::from_str::<Value>(data) else {
            return String::new();
        };
        let mut out = String::new();
        if let Some(usage) = chunk.get("usage") {
            self.input_tokens = usage
                .get("prompt_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(self.input_tokens);
            self.output_tokens = usage
                .get("completion_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(self.output_tokens);
        }
        let Some(choice) = chunk.get("choices").and_then(|c| c.get(0)) else {
            return out;
        };
        let delta = choice.get("delta").unwrap_or(&Value::Null);

        if let Some(text) = delta.get("content").and_then(Value::as_str)
            && !text.is_empty()
        {
            if !self.text_open {
                self.text_open = true;
                out.push_str(&frame(
                    "content_block_start",
                    &json!({
                        "type": "content_block_start", "index": 0,
                        "content_block": { "type": "text", "text": "" }
                    }),
                ));
            }
            out.push_str(&frame(
                "content_block_delta",
                &json!({
                    "type": "content_block_delta", "index": 0,
                    "delta": { "type": "text_delta", "text": text }
                }),
            ));
        }

        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let key = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                if !self.tools.contains_key(&key) {
                    let index = self.next_index.max(1);
                    self.next_index = index + 1;
                    let id = call
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let name = call
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    out.push_str(&frame("content_block_start", &json!({
                        "type": "content_block_start", "index": index,
                        "content_block": { "type": "tool_use", "id": id, "name": name, "input": {} }
                    })));
                    self.tools.insert(key, ToolBlock { id, name, index });
                }
                let block = self.tools.get(&key).expect("just inserted");
                if let Some(args) = call.pointer("/function/arguments").and_then(Value::as_str)
                    && !args.is_empty()
                {
                    out.push_str(&frame(
                        "content_block_delta",
                        &json!({
                            "type": "content_block_delta", "index": block.index,
                            "delta": { "type": "input_json_delta", "partial_json": args }
                        }),
                    ));
                }
            }
        }
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            self.stop_reason = Some(reason.to_string());
        }
        out
    }

    /// Closes open blocks and emits the Anthropic trailing events.
    pub fn finish(&mut self, _model: &str) -> String {
        let mut out = String::new();
        if self.text_open {
            out.push_str(&frame(
                "content_block_stop",
                &json!({ "type": "content_block_stop", "index": 0 }),
            ));
        }
        for block in self.tools.values() {
            out.push_str(&frame(
                "content_block_stop",
                &json!({ "type": "content_block_stop", "index": block.index }),
            ));
        }
        let stop = self
            .stop_reason
            .as_deref()
            .map(crate::translate::map_stop_reason)
            .unwrap_or("end_turn");
        out.push_str(&frame(
            "message_delta",
            &json!({
                "type": "message_delta",
                "delta": { "stop_reason": stop, "stop_sequence": Value::Null },
                "usage": { "output_tokens": self.output_tokens }
            }),
        ));
        out.push_str(&frame("message_stop", &json!({ "type": "message_stop" })));
        out
    }

    pub fn usage(&self) -> (i64, i64) {
        (self.input_tokens, self.output_tokens)
    }

    pub fn tools(&self) -> impl Iterator<Item = (&String, &String)> {
        self.tools.values().map(|block| (&block.id, &block.name))
    }
}

/// Chat Completions SSE chunks to OpenAI Responses SSE, one chunk at a time.
#[derive(Default)]
pub struct ResponsesStream {
    id: String,
    model: String,
    message_started: bool,
    message_text: String,
    tools: BTreeMap<u64, ResponsesTool>,
    finished: bool,
    input_tokens: i64,
    output_tokens: i64,
}

struct ResponsesTool {
    id: String,
    name: String,
    index: usize,
    arguments: String,
}

impl ResponsesStream {
    pub fn start(&mut self, model: &str) -> String {
        self.model = model.to_string();
        self.id = "resp_agker".to_string();
        frame(
            "response.created",
            &json!({
                "type": "response.created",
                "response": { "id": self.id, "object": "response", "status": "in_progress", "model": model, "output": [] }
            }),
        )
    }

    /// Translates one upstream `data:` payload; empty when it carries nothing.
    pub fn chunk(&mut self, data: &str) -> String {
        let Ok(chunk) = serde_json::from_str::<Value>(data) else {
            return String::new();
        };
        if let Some(id) = chunk.get("id").and_then(Value::as_str) {
            self.id = id.to_string();
        }
        if let Some(usage) = chunk.get("usage") {
            self.input_tokens = usage
                .get("prompt_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(self.input_tokens);
            self.output_tokens = usage
                .get("completion_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(self.output_tokens);
        }
        let Some(choice) = chunk.get("choices").and_then(|c| c.get(0)) else {
            return String::new();
        };
        let delta = choice.get("delta").unwrap_or(&Value::Null);
        let mut out = String::new();

        if let Some(text) = delta.get("content").and_then(Value::as_str)
            && !text.is_empty()
        {
            if !self.message_started {
                self.message_started = true;
                out.push_str(&frame("response.output_item.added", &json!({
                    "type": "response.output_item.added", "output_index": 0,
                    "item": { "id": self.id, "type": "message", "role": "assistant", "status": "in_progress", "content": [] }
                })));
                out.push_str(&frame(
                    "response.content_part.added",
                    &json!({
                        "type": "response.content_part.added", "item_id": self.id,
                        "output_index": 0, "content_index": 0,
                        "part": { "type": "output_text", "text": "", "annotations": [] }
                    }),
                ));
            }
            self.message_text.push_str(text);
            out.push_str(&frame(
                "response.output_text.delta",
                &json!({
                    "type": "response.output_text.delta", "item_id": self.id,
                    "output_index": 0, "content_index": 0, "delta": text
                }),
            ));
        }

        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let key = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                if !self.tools.contains_key(&key) {
                    let index = self.tools.len() + 1;
                    let id = call
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let name = call
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    out.push_str(&frame("response.output_item.added", &json!({
                        "type": "response.output_item.added", "output_index": index,
                        "item": { "id": id, "type": "function_call", "status": "in_progress", "call_id": id, "name": name, "arguments": "" }
                    })));
                    self.tools.insert(
                        key,
                        ResponsesTool {
                            id,
                            name,
                            index,
                            arguments: String::new(),
                        },
                    );
                }
                let tool = self.tools.get_mut(&key).expect("just inserted");
                if let Some(args) = call.pointer("/function/arguments").and_then(Value::as_str)
                    && !args.is_empty()
                {
                    tool.arguments.push_str(args);
                    out.push_str(&frame(
                        "response.function_call_arguments.delta",
                        &json!({
                            "type": "response.function_call_arguments.delta",
                            "item_id": tool.id, "output_index": tool.index, "delta": args
                        }),
                    ));
                }
            }
        }
        out
    }

    /// Closes every item and emits `response.completed`.
    pub fn finish(&mut self, _model: &str) -> String {
        if self.finished {
            return String::new();
        }
        self.finished = true;
        let mut out = String::new();
        let mut output: Vec<Value> = Vec::new();
        if self.message_started {
            output.push(json!({
                "id": self.id, "type": "message", "role": "assistant", "status": "completed",
                "content": [{ "type": "output_text", "text": self.message_text, "annotations": [] }]
            }));
            out.push_str(&frame(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done", "output_index": 0, "item": output[0]
                }),
            ));
        }
        for tool in self.tools.values() {
            let item = json!({
                "id": tool.id, "type": "function_call", "status": "completed",
                "call_id": tool.id, "name": tool.name, "arguments": tool.arguments
            });
            out.push_str(&frame(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done", "output_index": tool.index, "item": item
                }),
            ));
            output.push(item);
        }
        out.push_str(&frame("response.completed", &json!({
            "type": "response.completed",
            "response": {
                "id": self.id, "object": "response", "status": "completed", "model": self.model,
                "output": output,
                "usage": { "input_tokens": self.input_tokens, "output_tokens": self.output_tokens,
                           "total_tokens": self.input_tokens + self.output_tokens }
            }
        })));
        out
    }
}

/// Either streaming translator, chosen by the endpoint being served.
pub enum Translator {
    Anthropic(AnthropicStream),
    Responses(ResponsesStream),
}

impl Translator {
    pub fn start(&mut self, model: &str) -> String {
        match self {
            Translator::Anthropic(state) => state.start(model),
            Translator::Responses(state) => state.start(model),
        }
    }

    pub fn chunk(&mut self, data: &str, model: &str) -> String {
        match self {
            Translator::Anthropic(state) => state.chunk(data, model),
            Translator::Responses(state) => state.chunk(data),
        }
    }

    pub fn finish(&mut self, model: &str) -> String {
        match self {
            Translator::Anthropic(state) => state.finish(model),
            Translator::Responses(state) => state.finish(model),
        }
    }

    /// Terminal frame for an upstream failure, in the caller's protocol.
    pub fn error(&self, message: &str) -> String {
        match self {
            Translator::Anthropic(_) => frame(
                "error",
                &json!({
                    "type": "error", "error": { "type": "api_error", "message": message }
                }),
            ),
            Translator::Responses(_) => frame(
                "response.failed",
                &json!({
                    "type": "response.failed",
                    "response": { "object": "response", "status": "failed",
                                  "error": { "code": "upstream_error", "message": message } }
                }),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoder_handles_crlf_and_comments() {
        let mut decoder = Decoder::default();
        assert!(
            decoder
                .push(b": keepalive\r\n\r\nevent: x\r\ndata: {\"a\":1}\r\n\r\n")
                .len()
                == 1
        );
        assert_eq!(
            decoder.push(b"data: two\r\ndata: lines\r\n\r\n"),
            vec!["two\nlines"]
        );
    }

    #[test]
    fn decoder_keeps_split_utf8_and_partial_lines() {
        let mut decoder = Decoder::default();
        let text = "data: {\"t\":\"你好\"}\n\n".as_bytes().to_vec();
        let (head, tail) = text.split_at(12);
        assert!(decoder.push(head).is_empty());
        let events = decoder.push(tail);
        assert_eq!(events, vec!["{\"t\":\"你好\"}"]);
    }

    #[test]
    fn decoder_reports_a_clean_end_on_an_event_boundary() {
        let mut decoder = Decoder::default();
        assert_eq!(decoder.push(b"data: last\n\n"), vec!["last"]);
        assert_eq!(decoder.finish(), End::Clean);
    }

    #[test]
    fn decoder_reports_a_line_without_terminator_as_truncated() {
        let mut decoder = Decoder::default();
        assert!(decoder.push(b"data: last").is_empty());
        assert_eq!(
            decoder.finish(),
            End::Truncated {
                data: "data: last".to_string()
            }
        );
        // State is consumed, so a second call cannot resurrect the residue.
        assert_eq!(decoder.finish(), End::Clean);
    }

    #[test]
    fn decoder_reports_a_frame_without_blank_line_as_truncated() {
        let mut decoder = Decoder::default();
        assert!(decoder.push(b"data: last\n").is_empty());
        assert_eq!(
            decoder.finish(),
            End::Truncated {
                data: "last".to_string()
            }
        );
    }

    #[test]
    fn completion_signal_is_detected_only_for_a_supported_finish_reason() {
        for reason in [
            "stop",
            "length",
            "tool_calls",
            "content_filter",
            "function_call",
        ] {
            let chunk = format!(
                "{{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"{reason}\"}}]}}"
            );
            assert!(
                signals_completion(&chunk),
                "{reason} must be a completion signal"
            );
        }
        // An empty string is not a completion signal.
        assert!(!signals_completion(
            "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"\"}]}"
        ));
        // Nor is a value this wire does not define.
        assert!(!signals_completion(
            "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"eos_token\"}]}"
        ));
        assert!(!signals_completion(
            "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":1}]}"
        ));
        assert!(!signals_completion(
            "{\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}"
        ));
        assert!(!signals_completion(
            "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":null}]}"
        ));
        assert!(!signals_completion("{\"usage\":{\"prompt_tokens\":1}}"));
        assert!(!signals_completion(
            "{\"choices\":[{\"delta\":{\"content\":\"Hel\""
        ));
        assert!(!signals_completion("[DONE]"));
    }

    #[test]
    fn anthropic_stream_tool_fragments_keep_order() {
        let mut stream = AnthropicStream::default();
        assert!(stream.start("m").contains("message_start"));
        let first = stream.chunk("{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"path\\\":\"}}]}}]}", "m");
        assert!(first.contains("tool_use"));
        let second = stream.chunk("{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"a\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}", "m");
        assert!(second.contains("input_json_delta"));
        let end = stream.finish("m");
        assert!(end.contains("\"stop_reason\":\"tool_use\""));
        assert!(end.contains("message_stop"));
    }
}
