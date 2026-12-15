//! Agent catalog, detection, npm install/uninstall, scoped launch.
use std::path::{Path, PathBuf};

mod acp;
#[cfg(test)]
mod acp_tests;
pub mod install;
pub mod launch;
pub mod runtime;
#[cfg(test)]
mod tool_approval;
pub mod turn;

pub use install::{
    AgentError, AgentSpec, CATALOG, INSTALL_TIMEOUT, REGISTRY, install_agent,
    install_agent_with_npm, npm_available, npm_path, probe_agent_version, spec_of, uninstall_agent,
    uninstall_agent_with_npm,
};
pub use launch::{
    AgentCapabilities, LaunchProfile, OutputMode, capabilities, profile_for, unsupported_reason,
};
pub use runtime::{NodeRuntime, downloads_allowed, ensure_node, node_ready};
pub use turn::{
    Provider, TurnEvent, TurnHandle, TurnResult, TurnSpec, run_claude_turn, run_turn,
    run_turn_with_script,
};

pub const AGENTS: &[&str] = &[
    "claude",
    "codex",
    "opencode",
    "gemini",
    "kimi",
    "codebuddy",
    "dsh",
    "pi",
    "mcode",
    "zcode",
];

/// Binary names as each CLI installs them.
pub fn binary_of(agent: &str) -> &str {
    spec_of(agent).map(|spec| spec.binary).unwrap_or(agent)
}

/// Directories an agent may live in: the app's private prefix first, then PATH entries.
pub fn search_dirs(private_bin: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(p) = private_bin {
        dirs.push(p.to_path_buf());
    }
    if let Some(path) = std::env::var_os("PATH") {
        for part in std::env::split_paths(&path) {
            dirs.push(part);
        }
    }
    dirs
}

/// Absolute path of an installed agent, if any.
pub fn locate(agent: &str, private_bin: Option<&Path>) -> Option<PathBuf> {
    let name = binary_of(agent);
    search_dirs(private_bin)
        .into_iter()
        .map(|d| d.join(name))
        .find(|p| is_executable(p))
}

fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match std::fs::metadata(p) {
            Ok(m) => m.is_file() && m.permissions().mode() & 0o111 != 0,
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}
