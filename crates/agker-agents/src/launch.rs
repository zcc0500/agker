//! Per-agent non-interactive invocation.
//!
//! Every CLI in the catalog is a different program with its own flags and its
//! own output shape; a turn cannot assume `claude -p`. This module is the single
//! place that knows how to ask each one for a single answer, and which line
//! format it answers in.
//!
//! OpenCode and Kimi use a bidirectional ACP handshake, not print-mode flags.
//! Other session protocols remain unavailable rather than guessed.

/// How to read the program's stdout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputMode {
    /// Claude Code `--output-format stream-json`.
    ClaudeStreamJson,
    /// Codex `exec --json`: one JSON object per line, items carry the text.
    CodexJsonLines,
    /// Bidirectional Agent Client Protocol (OpenCode 2 / Node Kimi).
    Acp,
    /// Anything that prints its answer as plain text.
    Plain,
}

/// One concrete command line for one turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchProfile {
    pub args: Vec<String>,
    /// Written to the child's stdin and closed; `None` leaves stdin empty.
    pub stdin: Option<String>,
    pub mode: OutputMode,
}

/// Implemented adapters, not a claim of live installation/authentication.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub install_adapter: bool,
    pub detection_adapter: bool,
    pub conversation_adapter: bool,
    /// Native id capture + explicit continuation, not a live readiness claim.
    pub native_session_adapter: bool,
    pub third_party_provider_adapter: bool,
    /// Execution-time approval callback proven to block the adapter. None are verified yet.
    pub tool_approval_adapter: bool,
    pub protocol: &'static str,
}

pub fn capabilities(agent: &str) -> AgentCapabilities {
    AgentCapabilities {
        install_adapter: crate::spec_of(agent).is_some(),
        detection_adapter: crate::spec_of(agent).is_some(),
        conversation_adapter: matches!(agent, "claude" | "codex" | "gemini" | "opencode" | "kimi"),
        native_session_adapter: matches!(agent, "claude" | "codex" | "opencode" | "kimi"),
        third_party_provider_adapter: matches!(agent, "claude" | "codex"),
        // No adapter currently exposes a verified pre-execution approval hook.
        tool_approval_adapter: false,
        protocol: match agent {
            "claude" => "claude-stream-json",
            "codex" => "codex-exec-json",
            "gemini" => "gemini-print",
            "opencode" | "kimi" => "acp-jsonrpc",
            "codebuddy" | "mcode" => "acp-unimplemented",
            "pi" => "pi-rpc-unimplemented",
            "dsh" => "dsh-profile-unimplemented",
            "zcode" => "zcode-app-server-unimplemented",
            _ => "unknown",
        },
    }
}

/// The invocation for `agent`, or `None` when it has no one-shot mode.
///
/// `model` is only passed where the CLI takes a flag for it; elsewhere the
/// provider environment decides.
pub fn profile_for(agent: &str, prompt: &str, model: Option<&str>) -> Option<LaunchProfile> {
    profile_for_session(agent, prompt, model, None)
}

/// Native session continuation, never an implicit "most recent" session.
///
/// Claude's flags are verified against the original claude-command.ts and
/// installed 2.1.337 --help. Codex's exec ResumeArgs and stdin sentinel are
/// defined in https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs;
/// the original adapter's --ephemeral path is for quick answers only, not
/// resumable conversations. Source/help verification is not a live model test.
/// The caller owns the conversation/config-directory association of `resume`.
pub fn profile_for_session(
    agent: &str,
    prompt: &str,
    model: Option<&str>,
    resume: Option<&str>,
) -> Option<LaunchProfile> {
    let profile = match agent {
        // Verified in Antumi 5f88e6d and Orca 402c22c: models and native
        // continuation are negotiated over ACP, not guessed command flags.
        "opencode" | "kimi" => LaunchProfile {
            args: vec!["acp".into()],
            stdin: None,
            mode: OutputMode::Acp,
        },
        "claude" => {
            let mut args = vec!["-p".to_string()];
            args.extend([
                "--output-format".into(),
                "stream-json".into(),
                "--verbose".into(),
            ]);
            if let Some(model) = model {
                args.extend(["--model".into(), model.to_string()]);
            }
            if let Some(id) = resume {
                args.extend(["--resume".into(), id.to_string()]);
            }
            // A prompt beginning with '-' must remain data, not CLI options.
            args.extend(["--".into(), prompt.to_string()]);
            LaunchProfile {
                args,
                stdin: None,
                mode: OutputMode::ClaudeStreamJson,
            }
        }
        // Parent exec options must precede the resume subcommand: resume does
        // not accept every exec flag (notably -s) in all supported CLI versions.
        "codex" => {
            let mut args = vec!["exec".to_string(), "--json".to_string()];
            if let Some(model) = model {
                args.extend(["-m".into(), model.to_string()]);
            }
            args.extend([
                "-s".into(),
                "read-only".into(),
                "--skip-git-repo-check".into(),
            ]);
            if let Some(id) = resume {
                args.extend(["resume".into(), "--".into(), id.to_string(), "-".into()]);
            } else {
                args.extend(["--".into(), "-".into()]);
            }
            LaunchProfile {
                args,
                stdin: Some(prompt.to_string()),
                mode: OutputMode::CodexJsonLines,
            }
        }
        // Gemini CLI takes `-p <prompt>`; its stream-json frames are not the
        // Anthropic ones, so ask for plain text and show the answer as it lands.
        "gemini" => {
            if resume.is_some() {
                return None;
            }
            let mut args = vec!["-p".to_string(), prompt.to_string()];
            if let Some(model) = model {
                args.extend(["--model".into(), model.to_string()]);
            }
            LaunchProfile {
                args,
                stdin: None,
                mode: OutputMode::Plain,
            }
        }
        _ => return None,
    };
    Some(profile)
}

/// Why an agent cannot take a turn yet, for the UI.
pub fn unsupported_reason(agent: &str) -> String {
    let protocol = match agent {
        "kimi" | "codebuddy" | "opencode" | "mcode" => "ACP 双向会话",
        "pi" => "Pi RPC 双向会话",
        "dsh" => "DSH 专用 profile 会话",
        "zcode" => "ZCode app-server 会话",
        _ => "未验证的启动协议",
    };
    format!(
        "{agent} 的{protocol}尚未移植；安装成功不代表可对话。当前对话适配为 claude / codex / gemini / opencode / kimi"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_uses_stream_json_with_positional_prompt() {
        let profile = profile_for("claude", "hello", Some("m1")).expect("claude");
        assert_eq!(profile.mode, OutputMode::ClaudeStreamJson);
        assert_eq!(profile.args[0], "-p");
        assert_eq!(profile.args.last().map(String::as_str), Some("hello"));
        assert_eq!(profile.args[profile.args.len() - 2], "--");
        assert!(profile.args.contains(&"--output-format".to_string()));
        assert!(profile.args.contains(&"stream-json".to_string()));
        assert!(profile.args.contains(&"m1".to_string()));
        assert!(profile.stdin.is_none());
    }

    #[test]
    fn codex_reads_the_prompt_from_stdin() {
        let profile = profile_for("codex", "do it", None).expect("codex");
        assert_eq!(profile.mode, OutputMode::CodexJsonLines);
        assert_eq!(profile.args.first().map(String::as_str), Some("exec"));
        assert_eq!(profile.args.last().map(String::as_str), Some("-"));
        assert_eq!(profile.stdin.as_deref(), Some("do it"));
    }

    #[test]
    fn claude_resumes_only_the_explicit_native_session() {
        let profile = profile_for_session(
            "claude",
            "--dangerously-skip-permissions",
            Some("m1"),
            Some("session-a"),
        )
        .unwrap();
        assert_eq!(
            profile.args,
            [
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--model",
                "m1",
                "--resume",
                "session-a",
                "--",
                "--dangerously-skip-permissions"
            ]
        );
        assert!(profile.stdin.is_none());
    }

    #[test]
    fn codex_resume_keeps_parent_options_before_subcommand_and_reads_stdin() {
        let profile = profile_for_session(
            "codex",
            "second prompt\nwith details",
            Some("model-1"),
            Some("thread-a"),
        )
        .unwrap();
        assert_eq!(
            profile.args,
            [
                "exec",
                "--json",
                "-m",
                "model-1",
                "-s",
                "read-only",
                "--skip-git-repo-check",
                "resume",
                "--",
                "thread-a",
                "-"
            ]
        );
        assert_eq!(
            profile.stdin.as_deref(),
            Some("second prompt\nwith details")
        );
    }

    #[test]
    fn no_adapter_claims_a_tool_approval_gate() {
        for agent in crate::AGENTS {
            assert!(!capabilities(agent).tool_approval_adapter, "{agent}");
        }
    }

    #[test]
    fn native_session_capability_is_explicit_and_serialized() {
        for agent in crate::AGENTS {
            assert_eq!(
                capabilities(agent).native_session_adapter,
                matches!(*agent, "claude" | "codex" | "opencode" | "kimi")
            );
        }
        let serialized = serde_json::to_value(capabilities("claude")).unwrap();
        assert_eq!(
            serialized.get("nativeSessionAdapter"),
            Some(&serde_json::json!(true))
        );
        assert!(capabilities("gemini").conversation_adapter);
        assert!(!capabilities("gemini").native_session_adapter);
    }

    #[test]
    fn native_sessions_persist_without_implicit_resume_or_bypass() {
        for agent in ["claude", "codex"] {
            for resume in [None, Some("explicit-id")] {
                let profile = profile_for_session(agent, "hello", None, resume).unwrap();
                for forbidden in [
                    "--ephemeral",
                    "--no-session-persistence",
                    "--last",
                    "--continue",
                    "--dangerously-skip-permissions",
                    "--dangerously-bypass-approvals-and-sandbox",
                    "--full-auto",
                    "--yolo",
                ] {
                    assert!(
                        !profile.args.iter().any(|arg| arg == forbidden),
                        "{agent}: {forbidden}"
                    );
                }
            }
        }
        assert!(profile_for_session("gemini", "hello", None, Some("id")).is_none());
    }

    #[test]
    fn acp_only_agents_are_reported() {
        for agent in ["codebuddy", "pi", "dsh", "mcode", "zcode"] {
            assert!(profile_for(agent, "hi", None).is_none(), "{agent}");
            assert!(unsupported_reason(agent).contains(agent));
        }
    }
}
