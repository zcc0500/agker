//! Bounded ACP subset verified against Antumi 5f88e6d / Orca 402c22c.
//! No host filesystem/terminal service or automatic permission grants.
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout};

use crate::turn::{SharedSink, TurnEvent, TurnSpec, emit};

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
fn rpc(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
}

struct Transport {
    stdout: BufReader<ChildStdout>,
    stdin: ChildStdin,
    serial: u64,
    session: Option<String>,
    tools: std::collections::HashSet<String>,
}
impl Transport {
    async fn send(&mut self, frame: Value) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        self.stdin.write_all(&bytes).await?;
        self.stdin.flush().await
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        sink: &SharedSink,
        errors: &AtomicUsize,
        streaming: bool,
    ) -> io::Result<Value> {
        self.serial += 1;
        let id = self.serial;
        self.send(rpc(id, method, params)).await?;
        loop {
            let mut bytes = Vec::new();
            let size = tokio::time::timeout(
                Duration::from_secs(120),
                (&mut self.stdout)
                    .take(1024 * 1024 + 1)
                    .read_until(b'\n', &mut bytes),
            )
            .await
            .map_err(|_| invalid("ACP response timed out"))??;
            if size == 0 {
                return Err(invalid("ACP stdout ended before the response"));
            }
            if size > 1024 * 1024 {
                return Err(invalid("ACP frame exceeds one MiB"));
            }
            if bytes.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let frame: Value = serde_json::from_slice(&bytes).map_err(|_| {
                errors.fetch_add(1, Ordering::Relaxed);
                invalid("Malformed ACP JSON frame")
            })?;
            if frame.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
                return Err(invalid("Unsupported ACP envelope"));
            }
            if let Some(method) = frame.get("method").and_then(Value::as_str) {
                if let Some(request_id) = frame.get("id") {
                    // Deny, don't hang or silently grant agent-requested capabilities.
                    if method == "session/request_permission" {
                        self.send(json!({"jsonrpc":"2.0","id":request_id,"result":{"outcome":{"outcome":"cancelled"}}})).await?;
                        return Err(invalid(
                            "ACP permission request cancelled: no tool authorization was granted; this turn failed and termination was attempted. sessionId/toolCallId are not bound to an approval decision; a non-compliant Agent may execute before termination completes",
                        ));
                    }
                    self.send(json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32601,"message":"Client method not supported"}})).await?;
                    return Err(invalid("ACP requested an unsupported client service"));
                }
                if method == "session/update" && streaming {
                    let params = &frame["params"];
                    if params.get("sessionId").and_then(Value::as_str) != self.session.as_deref() {
                        return Err(invalid("ACP update belongs to a different session"));
                    }
                    let update = &params["update"];
                    match update.get("sessionUpdate").and_then(Value::as_str) {
                        Some("agent_message_chunk") => {
                            if update["content"]["type"] == "text" {
                                let text = update["content"]["text"]
                                    .as_str()
                                    .ok_or_else(|| invalid("ACP text chunk has no text"))?;
                                emit(sink, TurnEvent::Text { delta: text.into() });
                            }
                        }
                        Some("tool_call") => {
                            let tool_id = update["toolCallId"]
                                .as_str()
                                .ok_or_else(|| invalid("ACP tool call has no id"))?;
                            if self.tools.insert(tool_id.into()) {
                                let name = update["name"]
                                    .as_str()
                                    .or_else(|| update["title"].as_str())
                                    .or_else(|| update["kind"].as_str())
                                    .unwrap_or("tool");
                                emit(sink, TurnEvent::ToolUse { name: name.into() });
                            }
                        }
                        _ => {}
                    }
                }
                continue;
            }
            if frame.get("id").and_then(Value::as_u64) != Some(id) {
                return Err(invalid(
                    "ACP response id does not match the pending request",
                ));
            }
            if let Some(error) = frame.get("error") {
                let message = error["message"].as_str().unwrap_or("ACP request failed");
                return Err(io::Error::other(format!("ACP {method}: {message}")));
            }
            return frame
                .get("result")
                .filter(|result| result.is_object())
                .cloned()
                .ok_or_else(|| invalid("ACP response has no result object"));
        }
    }
}
pub(crate) async fn drive(
    stdout: ChildStdout,
    stdin: ChildStdin,
    spec: &TurnSpec,
    sink: &SharedSink,
    errors: &AtomicUsize,
) -> io::Result<()> {
    let mut transport = Transport {
        stdout: BufReader::new(stdout),
        stdin,
        serial: 0,
        session: None,
        tools: Default::default(),
    };
    let initialized = transport.request("initialize", json!({"protocolVersion":1,"clientInfo":{"name":"agker","version":"1"},"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}}), sink, errors, false).await?;
    if initialized["protocolVersion"] != 1 && initialized["protocolVersion"] != "1" {
        return Err(invalid("ACP protocol version is not 1"));
    }
    let method = if spec.resume.is_some() {
        if initialized["agentCapabilities"]["loadSession"] == true {
            "session/load"
        } else if initialized["agentCapabilities"]["sessionCapabilities"]["resume"].is_object() {
            "session/resume"
        } else {
            return Err(invalid(
                "ACP agent did not advertise native session continuation",
            ));
        }
    } else {
        "session/new"
    };
    let cwd = match &spec.cwd {
        Some(cwd) => cwd.clone(),
        None => std::env::current_dir()?,
    };
    if !cwd.is_absolute() {
        return Err(invalid("ACP cwd must be absolute"));
    }
    let mut params = json!({"cwd":cwd,"mcpServers":[]});
    if let Some(id) = &spec.resume {
        params["sessionId"] = json!(id);
    }
    let opened = transport
        .request(method, params, sink, errors, false)
        .await?;
    let id = opened
        .get("sessionId")
        .and_then(Value::as_str)
        .or(spec.resume.as_deref())
        .ok_or_else(|| invalid("ACP session response has no native id"))?;
    if id.is_empty()
        || id.starts_with('-')
        || id.chars().any(|c| c.is_whitespace() || c.is_control())
        || spec.resume.as_ref().is_some_and(|expected| expected != id)
    {
        return Err(invalid(
            "ACP native session id is invalid or changed during continuation",
        ));
    }
    let id = id.to_string();
    transport.session = Some(id.clone());
    emit(sink, TurnEvent::Session { id: id.clone() });
    if let Some(model) = &spec.model {
        let modern = opened["configOptions"]
            .as_array()
            .and_then(|options| options.iter().find(|option| option["category"] == "model"));
        let (method, params) = if let Some(option) = modern {
            let config_id = option["id"]
                .as_str()
                .ok_or_else(|| invalid("ACP model config has no id"))?;
            (
                "session/set_config_option",
                json!({"sessionId":id,"configId":config_id,"value":model}),
            )
        } else {
            ("session/set_model", json!({"sessionId":id,"modelId":model}))
        };
        let confirmed = transport
            .request(method, params, sink, errors, false)
            .await?;
        if let Some(option) = modern {
            let config_id = &option["id"];
            if confirmed["configOptions"]
                .as_array()
                .and_then(|options| options.iter().find(|option| &option["id"] == config_id))
                .is_some_and(|option| {
                    option
                        .get("currentValue")
                        .is_some_and(|value| value != model)
                })
            {
                return Err(invalid("ACP did not select the requested model"));
            }
        }
    }
    let mut wire = if spec.agent == "kimi" {
        Some(KimiWire::before(spec, &id).await?)
    } else {
        None
    };
    let result = transport
        .request(
            "session/prompt",
            json!({"sessionId":id,"prompt":[{"type":"text","text":spec.prompt}]}),
            sink,
            errors,
            true,
        )
        .await?;
    if result["stopReason"] != "end_turn" {
        return Err(invalid("ACP turn did not end successfully"));
    }
    if let Some(wire) = &mut wire {
        wire.verify().await?;
    }
    emit(
        sink,
        TurnEvent::Result {
            text: String::new(),
            is_error: false,
        },
    );
    // A persistent ACP process is terminated by the owner after this verified
    // terminal; EOF/exit failures still propagate through the turn runner.
    let _ = transport.stdin.shutdown().await;
    Ok(())
}

// Kimi 2.5.3/2.6.1 may answer end_turn on failure. Read only this prompt's
// appended main-agent outcome (T3 kimiAcp.ts), never infer success from silence.
struct KimiWire {
    root: PathBuf,
    id: String,
    path: Option<PathBuf>,
    offset: u64,
}
impl KimiWire {
    async fn before(spec: &TurnSpec, id: &str) -> io::Result<Self> {
        if !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(invalid("Kimi wire session id is unsafe"));
        }
        let home = spec
            .env
            .iter()
            .rev()
            .find(|(key, _)| key == "KIMI_CODE_HOME")
            .map(|(_, value)| PathBuf::from(value))
            .or_else(|| spec.config_dir.clone())
            .or_else(|| std::env::var_os("KIMI_CODE_HOME").map(PathBuf::from))
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".kimi-code")))
            .ok_or_else(|| invalid("Kimi home is unavailable for outcome verification"))?;
        let root = home.join("sessions");
        let path = find_wire(&root, id).await?;
        let offset = if let Some(path) = &path {
            tokio::fs::metadata(path).await?.len()
        } else {
            0
        };
        Ok(Self {
            root,
            id: id.into(),
            path,
            offset,
        })
    }
    async fn verify(&mut self) -> io::Result<()> {
        let mut pending = Vec::new();
        for _ in 0..40 {
            if self.path.is_none() {
                self.path = find_wire(&self.root, &self.id).await?;
            }
            if let Some(path) = &self.path {
                let mut file = tokio::fs::File::open(path).await?;
                if file.metadata().await?.len() < self.offset {
                    return Err(invalid("Kimi outcome log was truncated"));
                }
                file.seek(std::io::SeekFrom::Start(self.offset)).await?;
                let read = (&mut file)
                    .take(1024 * 1024 + 1)
                    .read_to_end(&mut pending)
                    .await?;
                if pending.len() > 1024 * 1024 {
                    return Err(invalid("Kimi outcome exceeds one MiB"));
                }
                self.offset += read as u64;
                if let Some(end) = pending.iter().rposition(|byte| *byte == b'\n') {
                    let mut outcome = None;
                    for line in pending[..=end]
                        .split(|byte| *byte == b'\n')
                        .filter(|line| !line.is_empty())
                    {
                        let frame: Value = serde_json::from_slice(line)
                            .map_err(|_| invalid("Malformed Kimi outcome log"))?;
                        if frame["type"] == "turn.ended" && frame["agentId"] == "main" {
                            outcome = Some(frame);
                        }
                    }
                    pending.drain(..=end);
                    if let Some(frame) = outcome {
                        return if frame["reason"] == "completed" {
                            Ok(())
                        } else {
                            Err(io::Error::other(format!(
                                "Kimi turn failed: {}",
                                frame["error"]["message"]
                                    .as_str()
                                    .or_else(|| frame["error"]["code"].as_str())
                                    .unwrap_or("unverified outcome")
                            )))
                        };
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Err(invalid(
            "Kimi end_turn has no verified main-agent outcome; success was not assumed",
        ))
    }
}
async fn find_wire(root: &Path, id: &str) -> io::Result<Option<PathBuf>> {
    let mut directories = match tokio::fs::read_dir(root).await {
        Ok(dirs) => dirs,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut found = None;
    while let Some(directory) = directories.next_entry().await? {
        if !directory.file_type().await?.is_dir() {
            continue;
        }
        let path = directory.path().join(id).join("agents/main/wire.jsonl");
        if tokio::fs::try_exists(&path).await? {
            if found.is_some() {
                return Err(invalid("Kimi native id has ambiguous workspace logs"));
            }
            found = Some(path);
        }
    }
    Ok(found)
}
