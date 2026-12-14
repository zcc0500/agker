//! npm-backed install / uninstall for the agent catalog.
//!
//! Installation runs the host's npm against a private prefix so the app owns
//! its binaries and never depends on a user's global node_modules. The command
//! is deliberately synchronous: callers run it on a blocking thread.
//!
//! What a caller receives on `on_line` is a fixed progress stage (see
//! [`stage`]), so a private path, an npm error line or a credential-shaped
//! value cannot reach a client through install progress or through the error
//! copy. npm and CLI output goes to the local install log, capped per line and
//! bounded per file.
//!
//! One CLI line still leaves this module: the version an installed CLI reports
//! on a successful `--version`. It is adopted only when it is a version
//! *label* (see [`version_refusal`]); a path, a URL, a token-shaped value, a
//! control character or an over-long line is refused and the install fails as
//! `VersionProbeFailed` instead of being truncated into a fake success. This
//! is a shape check, not an isolation guarantee: the local log — reachable
//! through the `agents.log` RPC — still holds the raw output.
//!
//! Every exec here goes through [`apply_runtime_env`]: on Linux npm is a
//! symlink to `npm-cli.js` with a `#!/usr/bin/env node` shebang, and every
//! installed agent binary is a shim of the same shape. A private runtime lives
//! in `$AGKER_HOME/node`, which is not on PATH, so spawning one of those shims
//! without first putting its `bin` in front of PATH fails inside `spawn()` —
//! before npm has printed a single line. That failure mode is why installs
//! used to leave a downloaded Node behind and no `npm-global` directory.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::runtime::{self, NodeRuntime};

/// Mirror of the public npm registry, reachable from mainland networks.
pub const REGISTRY: &str = "https://registry.npmmirror.com";
/// Hard cap for one install; a hung npm must not pin a worker forever.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(600);
/// How many trailing output lines to keep for the failure message.
const TAIL_LINES: usize = 20;

/// Progress stages an install may report to a caller.
///
/// These constants are the whole vocabulary that may leave the process while
/// npm runs. They are fixed strings, so no npm output, no private path and no
/// credential-shaped value can be forwarded to a client by an install.
pub mod stage {
    /// npm is about to be started for the requested package.
    pub const STARTING: &str = "install:starting";
    /// npm is running; its own output stays in the local install log.
    pub const RUNNING: &str = "install:running";
    /// npm finished and the linked CLI is being verified.
    pub const VERIFYING: &str = "install:verifying";
}

/// Every progress string an install can emit, for callers and for tests.
pub const PROGRESS_STAGES: &[&str] = &[stage::STARTING, stage::RUNNING, stage::VERIFYING];

/// One installable agent: npm package plus the binary name it provides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentSpec {
    pub id: &'static str,
    /// Base npm package name. Detection, directory lookup and uninstall all
    /// use this name, never a versioned target.
    pub package: &'static str,
    /// Exact version to install, when the catalog pins one.
    pub version: Option<&'static str>,
    pub binary: &'static str,
}

impl AgentSpec {
    /// npm argument for installing this spec: the base name, plus `@version`
    /// when the catalog pins one.
    pub fn install_target(&self) -> String {
        match self.version {
            Some(version) => format!("{}@{}", self.package, version),
            None => self.package.to_string(),
        }
    }
}

/// Single source of truth for what each agent id maps to on npm.
pub const CATALOG: &[AgentSpec] = &[
    AgentSpec {
        id: "claude",
        package: "@anthropic-ai/claude-code",
        version: None,
        binary: "claude",
    },
    AgentSpec {
        id: "codex",
        package: "@openai/codex",
        version: None,
        binary: "codex",
    },
    AgentSpec {
        id: "opencode",
        package: "@opencode/cli",
        version: None,
        binary: "opencode",
    },
    AgentSpec {
        id: "gemini",
        package: "@google/gemini-cli",
        version: None,
        binary: "gemini",
    },
    AgentSpec {
        id: "kimi",
        package: "@moonshot-ai/kimi-code",
        version: Some("2.9.1"),
        binary: "kimi",
    },
    AgentSpec {
        id: "codebuddy",
        package: "@tencent-ai/codebuddy-code",
        version: None,
        binary: "codebuddy",
    },
    AgentSpec {
        id: "dsh",
        package: "@deepseek-ai/dsh",
        version: None,
        binary: "dsh",
    },
    AgentSpec {
        id: "pi",
        package: "@earendil-works/pi-coding-agent",
        version: None,
        binary: "pi",
    },
    AgentSpec {
        id: "mcode",
        package: "@minimax-ai/code",
        version: None,
        binary: "mcode",
    },
    AgentSpec {
        id: "zcode",
        package: "zcode-app-cli",
        version: None,
        binary: "zcode",
    },
];

pub fn spec_of(id: &str) -> Option<&'static AgentSpec> {
    CATALOG.iter().find(|spec| spec.id == id)
}

/// Error surface kept small so the UI can show one actionable line.
///
/// `Display` is the copy that may leave the process: stable, with no private
/// prefix paths and no npm or CLI output. The full detail is written to the
/// local install log through `AgentError::log_detail`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentError {
    UnknownAgent(String),
    NpmMissing,
    Runtime(String),
    Spawn(String),
    Timeout,
    Failed {
        code: Option<i32>,
        tail: String,
    },
    BinaryMissing(PathBuf),
    /// npm exited 0 but the linked CLI could not report a version.
    VersionProbeFailed(PathBuf),
}

/// Just the CLI's file name, so a message can say which agent failed without
/// handing out the private prefix path.
fn binary_label(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "the installed CLI".to_string())
}

impl AgentError {
    /// Stable copy for anything that leaves the process: no private paths and
    /// no npm or CLI output, only what the user can act on.
    pub fn user_message(&self) -> String {
        match self {
            AgentError::UnknownAgent(id) => format!("unknown agent: {id}"),
            AgentError::NpmMissing => "npm not found: install Node.js or set AGKER_NPM".into(),
            AgentError::Runtime(_) => "node runtime unavailable: install Node.js or allow the app to download a private Node; details are in the install log".into(),
            AgentError::Spawn(_) => "cannot start npm; details are in the install log".into(),
            AgentError::Timeout => format!("npm timed out after {}s", INSTALL_TIMEOUT.as_secs()),
            AgentError::Failed { code, .. } => {
                let code = code.map(|c| c.to_string()).unwrap_or_else(|| "signal".into());
                format!("npm failed (exit {code}); npm output is in the install log")
            }
            AgentError::BinaryMissing(path) => {
                format!("installed binary not found: {}", binary_label(path))
            }
            AgentError::VersionProbeFailed(path) => format!(
                "installed CLI {} did not report a version; the package is on disk but is not verified usable, and nothing was removed; details are in the install log",
                binary_label(path)
            ),
        }
    }

    /// Full detail for the local install log only; never forwarded to a client.
    fn log_detail(&self) -> String {
        match self {
            AgentError::UnknownAgent(id) => format!("unknown agent: {id}"),
            AgentError::NpmMissing => "npm not found: install Node.js or set AGKER_NPM".into(),
            AgentError::Runtime(message) => format!("node runtime unavailable: {message}"),
            AgentError::Spawn(err) => format!("cannot start npm: {err}"),
            AgentError::Timeout => format!("npm timed out after {}s", INSTALL_TIMEOUT.as_secs()),
            AgentError::Failed { code, tail } => {
                let code = code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "signal".into());
                if tail.is_empty() {
                    format!("npm failed (exit {code})")
                } else {
                    format!("npm failed (exit {code}): {tail}")
                }
            }
            AgentError::BinaryMissing(path) => {
                format!("installed binary not found: {}", path.display())
            }
            AgentError::VersionProbeFailed(path) => format!(
                "installed CLI did not report a version: {}; the package is on disk but is not verified usable, and nothing was removed",
                path.display()
            ),
        }
    }
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.user_message())
    }
}

impl std::error::Error for AgentError {}

/// Absolute path of npm, preferring the AGKER_NPM override.
pub fn npm_path() -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os("AGKER_NPM") {
        let path = PathBuf::from(raw);
        // An explicit override that does not exist is a configuration error,
        // not a reason to fall back to a different npm.
        return is_executable(&path).then_some(path);
    }
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(if cfg!(windows) { "npm.cmd" } else { "npm" });
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

pub fn npm_available() -> bool {
    npm_path().is_some()
}

/// Install diagnostics, appended to `$AGKER_HOME/logs/agent-install.log`.
///
/// The packaged app runs on a NAS with no reachable shell, so this file and the
/// lines streamed to the UI are the only way to find out why an install failed.
/// Outside the package (`AGKER_HOME` unset) the lines go to stderr rather than
/// being dropped.
/// Hard cap for the install log file itself, in bytes.
///
/// `agents.log` reads this file whole, so the cap bounds what that RPC has to
/// load for a file this module has written. It is not a bound on every file
/// that can sit at this path: the cap is absolute in the sense that this
/// module never rotates, renames or truncates the log. Once the file can no
/// longer take a record, appending stops and the file says so itself; a file
/// that is already over the cap is left exactly as it is and is never grown,
/// not even by the stop marker — so an over-limit file from an older build is
/// still read whole by `agents.log`.
const LOG_MAX_BYTES: u64 = 256 * 1024;

/// Suffix of the sidecar file every writer in the directory locks on.
///
/// The lock lives beside the log instead of on it: the log is a plain append
/// target that other code may read, copy or delete, while this name is stable —
/// never rotated, renamed or removed — so every writer, in this process or in
/// another one, coordinates on the same lock.
const LOG_LOCK_SUFFIX: &str = ".lock";

/// How long a writer waits for the directory lock before dropping its record.
///
/// Contention here is one record and one write, so a writer that cannot get the
/// lock for this long is looking at a stuck peer rather than at normal
/// traffic. It drops the record instead of writing unlocked.
const LOG_LOCK_TIMEOUT: Duration = Duration::from_secs(5);

/// Poll interval while waiting for the directory lock.
const LOG_LOCK_POLL: Duration = Duration::from_millis(2);

/// Why appending stopped. A constant, so the space reserved for the marker is
/// exact and neither a path nor tool output can reach it.
const LOG_STOP_REASON: &str = "size cap reached; appending stopped; earlier records are kept as-is and this file is never rotated or truncated";

/// Serialises log writes inside this process, so the size check and the append
/// cannot interleave between the reader threads and the install thread.
static LOG_WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone)]
struct InstallLog {
    file: Option<PathBuf>,
}

impl InstallLog {
    fn new() -> Self {
        let file = std::env::var_os("AGKER_HOME")
            .map(|_| runtime::data_home().join("logs").join("agent-install.log"));
        if let Some(dir) = file.as_ref().and_then(|path| path.parent()) {
            let _ = std::fs::create_dir_all(dir);
        }
        InstallLog { file }
    }

    /// Writes one diagnostic record per line of `message`, each capped.
    ///
    /// A message can carry newlines (a failure tail joins its lines with `\n`),
    /// so it is split first: one capped record per line keeps the per-line bound
    /// true for the whole file instead of only for single-line messages.
    fn line(&self, tag: &str, message: &str) {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs())
            .unwrap_or(0);
        let mut wrote = false;
        for line in message.lines() {
            self.record(tag, stamp, line);
            wrote = true;
        }
        if !wrote {
            self.record(tag, stamp, "");
        }
    }

    fn record(&self, tag: &str, stamp: u64, line: &str) {
        let line = cap_line(line);
        match &self.file {
            Some(path) => append_bounded(path, stamp, &format!("[{stamp}] {tag}: {line}")),
            None => eprintln!("agker install [{tag}]: {line}"),
        }
    }
}

/// The stop marker for `stamp`: one bounded line built from constants only.
fn stop_marker(stamp: u64) -> String {
    format!("[{stamp}] log: {LOG_STOP_REASON}")
}

/// Bytes kept free so the stop marker always fits, whatever stamp it gets.
///
/// The reserve is computed from the widest possible stamp (`u64::MAX`), so the
/// marker written later can never need more room than the records left for it.
fn stop_marker_reserve() -> u64 {
    stop_marker(u64::MAX).len() as u64 + 1
}

/// What a writer may do with one record, given the state it found under the
/// lock. Pure, so the boundary is testable without touching a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LogWrite {
    /// The record fits under the cap with the marker space still reserved.
    Append,
    /// The record does not fit; write the stop marker instead.
    Marker,
    /// Nothing may be written.
    Drop,
}

/// Decides what to do with one record of `record_bytes` bytes (the record
/// plus its newline) against a file of `len` bytes.
///
/// Counting is in bytes, not characters: the cap bounds the bytes this module
/// puts in a file that `agents.log` reads whole, and one multi-byte character
/// costs more than one byte on disk.
/// Space for the stop marker is reserved before any record is accepted, so the
/// marker always fits. A file that is already over the cap is never grown —
/// not even by the marker — so an over-limit file from an older build keeps
/// exactly the bytes it has.
///
/// `stopped` is checked before anything else: a log that already ends with the
/// stop marker is finished. A long record that triggered the marker leaves
/// room behind it, and a short record would still fit in that room — appending
/// it would put data after the line that says appending stopped.
fn log_write_for(len: u64, record_bytes: u64, stopped: bool) -> LogWrite {
    if stopped {
        return LogWrite::Drop;
    }
    if len > LOG_MAX_BYTES {
        return LogWrite::Drop;
    }
    let reserve = stop_marker_reserve();
    if len + record_bytes <= LOG_MAX_BYTES.saturating_sub(reserve) {
        return LogWrite::Append;
    }
    if len + reserve > LOG_MAX_BYTES {
        return LogWrite::Drop;
    }
    LogWrite::Marker
}

/// Whether the log already ends with the stop marker.
///
/// `None` means the tail could not be read; the caller then writes nothing,
/// because guessing could duplicate the marker or cross the cap.
fn already_stopped(file: &mut std::fs::File, len: u64) -> Option<bool> {
    if len == 0 {
        return Some(false);
    }
    let probe = stop_marker_reserve().min(len);
    file.seek(SeekFrom::Start(len - probe)).ok()?;
    let mut tail = vec![0u8; probe as usize];
    file.read_exact(&mut tail).ok()?;
    let text = String::from_utf8_lossy(&tail);
    Some(
        text.lines()
            .last()
            .is_some_and(|line| line.ends_with(LOG_STOP_REASON)),
    )
}

/// Appends one record while keeping the file this module writes under the cap.
///
/// The size check and the write happen under one exclusive OS lock on the
/// sidecar lock file, so two writers in the same directory — in this process or
/// in another one — cannot both read the same length and both append past the
/// cap. The lock is never bypassed: if it cannot be taken, or the log cannot be
/// opened, inspected or written, the record is dropped and nothing is written.
///
/// The cap is a bound on what this module appends, not a guarantee about the
/// file on disk: a file that was already over the cap is preserved as it is,
/// so `agents.log`, which reads the file whole, can still have to load more
/// than `LOG_MAX_BYTES`.
fn append_bounded(path: &Path, stamp: u64, record: &str) {
    append_bounded_with(path, stamp, record, LOG_LOCK_TIMEOUT);
}

fn append_bounded_with(path: &Path, stamp: u64, record: &str, lock_timeout: Duration) {
    let _guard = LOG_WRITE_LOCK.lock().unwrap_or_else(|err| err.into_inner());
    // Lock before touching the log at all: a writer that cannot take the lock
    // must not even create the file.
    let Some(_lock) = LogLock::acquire(path, lock_timeout) else {
        return;
    };
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(path)
    else {
        return;
    };
    let Ok(len) = file.metadata().map(|meta| meta.len()) else {
        return;
    };
    let Some(stopped) = already_stopped(&mut file, len) else {
        return;
    };
    let line = match log_write_for(len, record.len() as u64 + 1, stopped) {
        LogWrite::Append => record.to_string(),
        LogWrite::Marker => stop_marker(stamp),
        LogWrite::Drop => return,
    };
    // One write of one complete line. A failed write is not undone: `write_all`
    // may have appended part of the record before it failed, and nothing here
    // rolls that back or rewrites the file. The record is lost, the rest of the
    // file is kept as it is, and no further write is attempted unlocked.
    let _ = file.write_all(format!("{line}\n").as_bytes());
}

/// Exclusive OS lock on the stable sidecar file next to the log.
///
/// The lock is the standard library's `std::fs::File::try_lock` /
/// `std::fs::File::unlock`, so no platform binding is declared by hand and
/// the crate keeps its dependency set unchanged. It is held for the whole
/// check-and-append, and it is never bypassed: a writer that cannot take it —
/// because a peer still holds it after the timeout, because the lock call
/// failed, or because the platform has no file lock at all — drops its record
/// instead of writing unlocked.
struct LogLock {
    file: std::fs::File,
}

impl LogLock {
    fn acquire(log_path: &Path, timeout: Duration) -> Option<LogLock> {
        let mut name = log_path.as_os_str().to_os_string();
        name.push(LOG_LOCK_SUFFIX);
        // Never truncated: the lock file only has to exist and stay stable.
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(PathBuf::from(name))
            .ok()?;
        let deadline = Instant::now() + timeout;
        loop {
            match file.try_lock() {
                Ok(()) => return Some(LogLock { file }),
                Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(LOG_LOCK_POLL)
                }
                // Waited long enough, or the lock call itself failed: no lock,
                // so no write.
                Err(std::fs::TryLockError::WouldBlock) | Err(std::fs::TryLockError::Error(_)) => {
                    return None;
                }
            }
        }
    }
}

impl Drop for LogLock {
    fn drop(&mut self) {
        // A failed unlock is never a reason to write unlocked: closing the file
        // releases the lock anyway.
        let _ = self.file.unlock();
    }
}

/// The interpreter named by the shebang, e.g. `#!/usr/bin/env node`.
fn needs_node(path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let mut line = String::new();
    if BufReader::new(file).read_line(&mut line).is_err() || !line.starts_with("#!") {
        return false;
    }
    line.split_whitespace().skip(1).any(|word| {
        Path::new(word)
            .file_stem()
            .is_some_and(|stem| stem == "node")
    })
}

/// Puts the private runtime in front of the child's search paths.
///
/// `#!/usr/bin/env node` is resolved through PATH and the bundled Node needs
/// `libatomic.so.1` from `lib_dir`; neither is in the parent's environment, so
/// both have to be handed to the child explicitly.
fn apply_runtime_env(cmd: &mut Command, runtime: &NodeRuntime) {
    cmd.env(
        "PATH",
        runtime::prepend_search_path(&runtime.bin_dir, std::env::var_os("PATH")),
    );
    #[cfg(unix)]
    if runtime.lib_dir.is_dir() {
        cmd.env(
            "LD_LIBRARY_PATH",
            runtime::prepend_search_path(&runtime.lib_dir, std::env::var_os("LD_LIBRARY_PATH")),
        );
    }
}

/// Builds the command for `program`, wiring in `runtime` when there is one.
///
/// A shim without a Node behind it dies inside `env` with no output at all, so
/// report that instead of spawning something that cannot work. When a runtime is
/// present it goes in front of PATH even for a plain shell script: npm spawns
/// the node shims of the packages it links, and those inherit this environment.
fn command_for(
    program: &Path,
    runtime: Option<&NodeRuntime>,
    log: &InstallLog,
) -> Result<Command, AgentError> {
    let mut command = Command::new(program);
    match runtime {
        Some(runtime) => apply_runtime_env(&mut command, runtime),
        None if needs_node(program) => {
            log.line(
                "runtime",
                &format!(
                    "{} needs node but no Node runtime was found",
                    program.display()
                ),
            );
            return Err(AgentError::Runtime(format!(
                "{} needs a Node runtime but none was found: set AGKER_NODE or allow the installer to download one",
                program.display()
            )));
        }
        None => {}
    }
    Ok(command)
}

/// The Node that belongs to `npm`, when one can be found.
///
/// Every layout this app creates or inherits keeps `node` next to `npm`, so the
/// sibling wins; otherwise fall back to whatever `launch_runtime` can resolve.
fn runtime_for(npm: &Path) -> Option<NodeRuntime> {
    if let Some(bin_dir) = npm.parent() {
        let node = bin_dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        if node.is_file() {
            let lib_dir = bin_dir
                .parent()
                .map(|parent| parent.join("lib"))
                .unwrap_or_else(|| PathBuf::from("lib"));
            return Some(NodeRuntime {
                node,
                npm: npm.to_path_buf(),
                bin_dir: bin_dir.to_path_buf(),
                lib_dir,
            });
        }
    }
    runtime::launch_runtime(&runtime::data_home())
}

/// Installs `id` into `prefix`, reporting fixed progress stages to `on_line`.
/// Returns the version reported by the freshly installed binary.
///
/// `on_line` only ever receives the constants in [`stage`] plus the runtime's
/// own stage tags; npm and CLI output stays in the local install log.
///
/// The runtime is resolved first so a host without Node still works: a private
/// Node is downloaded into the data directory on demand (see `runtime`).
pub fn install_agent(
    id: &str,
    prefix: &Path,
    mut on_line: impl FnMut(&'static str, String) + Send + 'static,
) -> Result<String, AgentError> {
    let home = crate::runtime::data_home();
    let log = InstallLog::new();
    log.line(
        "install",
        &format!("resolving Node runtime in {}", home.display()),
    );
    let runtime =
        crate::runtime::ensure_node_blocking(&home, |stage| on_line("runtime", stage.to_string()))
            .map_err(|message| {
                log.line("runtime", &message);
                AgentError::Runtime(message)
            })?;
    log.line(
        "runtime",
        &format!(
            "node={} npm={}",
            runtime.node.display(),
            runtime.npm.display()
        ),
    );
    install_inner(id, prefix, &runtime.npm, Some(&runtime), &log, on_line)
}

/// Core installer with an explicit npm path; `None` models a host without npm.
/// Callers that already ran `ensure_node` pass the absolute path of its npm; the
/// matching runtime is derived from it so npm's own `env node` shebang resolves.
pub fn install_agent_with_npm(
    id: &str,
    prefix: &Path,
    npm: Option<&Path>,
    on_line: impl FnMut(&'static str, String) + Send + 'static,
) -> Result<String, AgentError> {
    let npm = npm.ok_or(AgentError::NpmMissing)?;
    let log = InstallLog::new();
    let runtime = runtime_for(npm);
    match runtime.as_ref() {
        Some(runtime) => log.line(
            "runtime",
            &format!(
                "node={} bin={}",
                runtime.node.display(),
                runtime.bin_dir.display()
            ),
        ),
        None => log.line(
            "runtime",
            "no Node runtime resolved; only a non-node npm can run",
        ),
    }
    install_inner(id, prefix, npm, runtime.as_ref(), &log, on_line)
}

/// npm argv for installing `spec` into `prefix`.
///
/// A pinned spec asks for one exact version so the linked CLI is the version
/// the catalog was reviewed against; unpinned specs keep the bare name.
fn install_args(spec: &AgentSpec, prefix: &Path) -> Vec<String> {
    vec![
        "install".to_string(),
        "--global".to_string(),
        "--prefix".to_string(),
        prefix.to_string_lossy().into_owned(),
        "--registry".to_string(),
        REGISTRY.to_string(),
        "--no-audit".to_string(),
        "--no-fund".to_string(),
        spec.install_target(),
    ]
}

/// npm argv for removing `spec` from `prefix`.
///
/// Always the base package name: npm uninstalls by name, so passing a pinned
/// `name@version` target here would leave the install behind.
fn uninstall_args(spec: &AgentSpec, prefix: &Path) -> Vec<String> {
    vec![
        "uninstall".to_string(),
        "--global".to_string(),
        "--prefix".to_string(),
        prefix.to_string_lossy().into_owned(),
        spec.package.to_string(),
    ]
}

/// Turns the post-install version probe into an install result.
///
/// npm exiting 0 only means the package was written. If the freshly linked CLI
/// cannot answer `--version` it is not verified usable, and reporting that as a
/// version (it used to become `"unknown"`) made the UI announce a finished
/// install that never worked. The failure is reported without touching what npm
/// wrote: an existing install is never removed here.
fn installed_version(path: &Path, probed: Option<String>) -> Result<String, AgentError> {
    probed.ok_or_else(|| AgentError::VersionProbeFailed(path.to_path_buf()))
}

/// The CLI npm just linked, resolved inside `bin_dir` and nowhere else.
///
/// `locate` also walks PATH, so a stale global install could stand in for a
/// private one. An install only counts when the prefix itself holds the binary,
/// and this function reads no environment variable: the prefix-only rule is a
/// property of the code, not of the caller's environment.
fn installed_cli(bin_dir: &Path, spec: &AgentSpec) -> Option<PathBuf> {
    let candidate = bin_dir.join(spec.binary);
    is_executable(&candidate).then_some(candidate)
}

fn install_inner(
    id: &str,
    prefix: &Path,
    npm: &Path,
    runtime: Option<&NodeRuntime>,
    log: &InstallLog,
    mut on_line: impl FnMut(&'static str, String) + Send + 'static,
) -> Result<String, AgentError> {
    let spec = spec_of(id).ok_or_else(|| AgentError::UnknownAgent(id.to_string()))?;
    log.line(
        "install",
        &format!(
            "{} ({}) into {}",
            id,
            spec.install_target(),
            prefix.display()
        ),
    );

    let args = install_args(spec, prefix);
    let (status, tail) = run_npm(npm, &args, runtime, log, &mut on_line)?;
    if !status.success() {
        let err = AgentError::Failed {
            code: status.code(),
            tail,
        };
        log.line("install", &err.log_detail());
        return Err(err);
    }

    let bin_dir = prefix.join("bin");
    // Only the CLI inside the private prefix counts. A stale binary on PATH must
    // never make a private install that linked nothing look successful.
    let path = match installed_cli(&bin_dir, spec) {
        Some(path) => path,
        None => {
            let err = AgentError::BinaryMissing(bin_dir.join(spec.binary));
            log.line("install", &err.log_detail());
            return Err(err);
        }
    };
    on_line("install", stage::VERIFYING.to_string());
    let probed = probe_version_sync(&path, runtime, log);
    let version = match installed_version(&path, probed) {
        Ok(version) => version,
        Err(err) => {
            log.line(
                "install",
                &format!("{}; leaving the install in place", err.log_detail()),
            );
            return Err(err);
        }
    };
    log.line("install", &format!("{} ready ({version})", path.display()));
    Ok(version)
}

/// Removes `id` from `prefix`; npm deletes the binary along with the package.
pub fn uninstall_agent(id: &str, prefix: &Path) -> Result<(), AgentError> {
    // Prefer the host npm, but a bootstrapped private npm must work too or an
    // install made by `install_agent` could never be undone.
    let npm = npm_path().or_else(|| crate::runtime::existing_npm(&crate::runtime::data_home()));
    uninstall_agent_with_npm(id, prefix, npm.as_deref())
}

pub fn uninstall_agent_with_npm(
    id: &str,
    prefix: &Path,
    npm: Option<&Path>,
) -> Result<(), AgentError> {
    let spec = spec_of(id).ok_or_else(|| AgentError::UnknownAgent(id.to_string()))?;
    let npm = npm.ok_or(AgentError::NpmMissing)?;
    let log = InstallLog::new();
    let runtime = runtime_for(npm);
    log.line(
        "uninstall",
        &format!("{} ({}) from {}", id, spec.package, prefix.display()),
    );
    let args = uninstall_args(spec, prefix);
    // Keep the output: an uninstall that fails silently is indistinguishable
    // from one that never ran. `run_npm` writes it to the local log itself;
    // an uninstall reports no progress to a client.
    let mut no_progress = |_: &'static str, _: String| {};
    let (status, tail) = run_npm(npm, &args, runtime.as_ref(), &log, &mut no_progress)?;
    if status.success() {
        log.line("uninstall", "done");
        Ok(())
    } else {
        log.line(
            "uninstall",
            &format!("npm failed (exit {:?}): {tail}", status.code()),
        );
        Err(AgentError::Failed {
            code: status.code(),
            tail,
        })
    }
}

/// Runs npm with piped output, reporting fixed progress stages to `on_stage`
/// and returning the exit status plus the bounded trailing output.
///
/// Raw npm output is never handed to `on_stage`: the readers write it to the
/// local install log only, capped per line and per tail.
fn run_npm(
    npm: &Path,
    args: &[String],
    runtime: Option<&NodeRuntime>,
    log: &InstallLog,
    on_stage: &mut impl FnMut(&'static str, String),
) -> Result<(std::process::ExitStatus, String), AgentError> {
    log.line("npm", &format!("{} {}", npm.display(), args.join(" ")));
    on_stage("install", stage::STARTING.to_string());
    let mut command = command_for(npm, runtime, log)?;
    let mut child = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| {
            let message = format!("cannot start {}: {err}", npm.display());
            log.line("npm", &message);
            AgentError::Spawn(message)
        })?;
    on_stage("install", stage::RUNNING.to_string());

    // The readers keep raw output local: capped per line, capped in how much
    // of it is retained, and never handed to `on_stage`.
    let log = Arc::new(InstallLog::clone(log));
    let tail = Arc::new(Mutex::new(VecDeque::<String>::with_capacity(TAIL_LINES)));
    let stdout = child
        .stdout
        .take()
        .map(|out| spawn_reader("stdout", out, Arc::clone(&log), Arc::clone(&tail)));
    let stderr = child
        .stderr
        .take()
        .map(|err| spawn_reader("stderr", err, Arc::clone(&log), Arc::clone(&tail)));

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= INSTALL_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                join_readers(stdout, stderr);
                log.line(
                    "npm",
                    &format!("timed out after {}s", INSTALL_TIMEOUT.as_secs()),
                );
                return Err(AgentError::Timeout);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                join_readers(stdout, stderr);
                log.line("npm", &format!("wait failed: {err}"));
                return Err(AgentError::Spawn(err.to_string()));
            }
        }
    };

    // Drain remaining lines before reporting completion so the local log holds
    // the whole output before the result is reported.
    join_readers(stdout, stderr);
    let tail = tail
        .lock()
        .map(|lines| lines.iter().cloned().collect::<Vec<_>>().join("\n"))
        .unwrap_or_default();
    log.line("npm", &format!("exit {:?}", status.code()));
    Ok((status, tail))
}

fn spawn_reader<R: std::io::Read + Send + 'static>(
    stream: &'static str,
    reader: R,
    log: Arc<InstallLog>,
    tail: Arc<Mutex<VecDeque<String>>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut lines = BufReader::new(reader).lines();
        while let Some(Ok(line)) = lines.next() {
            // Bounded before it is stored or logged: one line is capped, and
            // only the last TAIL_LINES of them are kept.
            let line = cap_line(&line);
            log.line(stream, &line);
            if let Ok(mut tail) = tail.lock() {
                if tail.len() == TAIL_LINES {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
        }
    })
}

/// Waits for the readers, but never forever: a killed npm can leave a
/// grandchild holding the pipe open, and the timeout must stay a timeout.
fn join_readers(
    stdout: Option<std::thread::JoinHandle<()>>,
    stderr: Option<std::thread::JoinHandle<()>>,
) {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let done = stdout.as_ref().is_none_or(|handle| handle.is_finished())
            && stderr.as_ref().is_none_or(|handle| handle.is_finished());
        if done || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    if let Some(handle) = stdout
        && handle.is_finished()
    {
        let _ = handle.join();
    }
    if let Some(handle) = stderr
        && handle.is_finished()
    {
        let _ = handle.join();
    }
}

/// Cap for one diagnostic line, so a chatty npm or CLI cannot flood the local
/// install log. It applies to every line written there, not only probe output.
const PROBE_DETAIL_CHARS: usize = 200;

/// Truncates one line of probe output to [`PROBE_DETAIL_CHARS`].
fn cap_line(line: &str) -> String {
    if line.chars().count() <= PROBE_DETAIL_CHARS {
        return line.to_string();
    }
    let mut capped: String = line.chars().take(PROBE_DETAIL_CHARS).collect();
    capped.push_str("...");
    capped
}

/// First non-empty line of `bytes`, capped: enough to diagnose a probe without
/// copying an unbounded CLI dump into the log.
fn bounded_detail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(cap_line)
        .unwrap_or_else(|| "no output".to_string())
}

/// Longest version label a CLI may report.
///
/// A real `--version` line is a short label (`2.9.1`, `codex-cli 0.5.0`). A
/// longer line is a dump, not a version, and is refused rather than truncated.
const VERSION_LABEL_CHARS: usize = 64;

/// Why a candidate line is not a version label. Logged only; never forwarded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VersionRefusal {
    TooLong,
    EdgeWhitespace,
    ControlCharacter,
    IllegalCharacter,
    RepeatedSpace,
    NoVersionToken,
    NoVersionCore,
}

impl VersionRefusal {
    fn reason(self) -> &'static str {
        match self {
            VersionRefusal::TooLong => "longer than a version label may be",
            VersionRefusal::EdgeWhitespace => "leading or trailing whitespace",
            VersionRefusal::ControlCharacter => "control character",
            VersionRefusal::IllegalCharacter => "character a version label cannot contain",
            VersionRefusal::RepeatedSpace => "more than one space between tokens",
            VersionRefusal::NoVersionToken => "no alphanumeric token",
            VersionRefusal::NoVersionCore => "no dotted numeric version core",
        }
    }
}

/// Refuses any line that is not shaped like a version label.
///
/// The allow-list is deliberately narrow: ASCII alphanumerics, dot, hyphen,
/// plus, underscore and a single space between tokens. That keeps
/// `2.9.1`, `0.9.1-fake`, `1.2.3+build.5` and `codex-cli 0.5.0`, while a path
/// (`/`, `\`), a URL (`:`), an assignment or token shape (`=`) and control
/// characters cannot pass. On top of the character set a label must carry a
/// dotted numeric core (at least one digit and one `.`), which is what every
/// real `--version` line has and what a bare secret such as
/// `npm_SECRET_abc123` does not. Nothing here truncates: a refused line is
/// refused, so an over-long line fails the probe instead of becoming a
/// truncated "version".
fn version_refusal(candidate: &str) -> Option<VersionRefusal> {
    if candidate.chars().count() > VERSION_LABEL_CHARS {
        return Some(VersionRefusal::TooLong);
    }
    if candidate.chars().any(char::is_control) {
        return Some(VersionRefusal::ControlCharacter);
    }
    if candidate.starts_with(char::is_whitespace) || candidate.ends_with(char::is_whitespace) {
        return Some(VersionRefusal::EdgeWhitespace);
    }
    let mut has_token = false;
    let mut previous_space = false;
    for ch in candidate.chars() {
        if ch == ' ' {
            if previous_space {
                return Some(VersionRefusal::RepeatedSpace);
            }
            previous_space = true;
            continue;
        }
        previous_space = false;
        if ch.is_ascii_alphanumeric() {
            has_token = true;
        } else if !matches!(ch, '.' | '-' | '+' | '_') {
            return Some(VersionRefusal::IllegalCharacter);
        }
    }
    if !has_token {
        return Some(VersionRefusal::NoVersionToken);
    }
    let has_digit = candidate.chars().any(|ch| ch.is_ascii_digit());
    if !has_digit || !candidate.contains('.') {
        return Some(VersionRefusal::NoVersionCore);
    }
    None
}

/// Result of reading a CLI's `--version` stdout.
#[derive(Debug, Clone, PartialEq, Eq)]
enum VersionProbe {
    /// A line shaped like a version label, adopted as-is.
    Version(String),
    /// The first non-empty line is not a version label; the install fails.
    Refused(VersionRefusal),
    /// Nothing on stdout.
    Silent,
}

/// Reads a version out of raw `--version` stdout.
///
/// Only the first non-blank line is ever considered: a later line is not
/// searched for a version, because a CLI that prints something else first is
/// exactly the case this refuses. The line is validated as printed, not after
/// trimming, so padding around a version is refused too. A refused line is not
/// truncated into a version, and the raw value is not rewritten anywhere.
fn version_from_stdout(bytes: &[u8]) -> VersionProbe {
    let text = String::from_utf8_lossy(bytes);
    let Some(line) = text.lines().find(|line| !line.trim().is_empty()) else {
        return VersionProbe::Silent;
    };
    match version_refusal(line) {
        None => VersionProbe::Version(line.to_string()),
        Some(refusal) => VersionProbe::Refused(refusal),
    }
}

/// Reads the version of a freshly installed binary.
///
/// Installed agent binaries are node shims, so they need the same runtime the
/// install used. A version is adopted only when the CLI itself exited
/// successfully: a shim that prints a version-looking line and then fails has
/// proven nothing, and the probe is never retried until one attempt looks
/// clean. Anything else is logged with bounded detail and returned as `None`,
/// which the install path turns into an error (see [`installed_version`]).
fn probe_version_sync(
    path: &Path,
    runtime: Option<&NodeRuntime>,
    log: &InstallLog,
) -> Option<String> {
    let mut command = match command_for(path, runtime, log) {
        Ok(command) => command,
        Err(err) => {
            log.line("probe", &format!("{}: {err}", path.display()));
            return None;
        }
    };
    let out = match command.arg("--version").stdin(Stdio::null()).output() {
        Ok(out) => out,
        Err(err) => {
            log.line("probe", &format!("cannot start {}: {err}", path.display()));
            return None;
        }
    };
    // Exit status first: stdout from a command that failed is not a version.
    if !out.status.success() {
        log.line(
            "probe",
            &format!(
                "{} --version exited {}; ignoring its stdout ({}) and stderr ({})",
                path.display(),
                out.status,
                bounded_detail(&out.stdout),
                bounded_detail(&out.stderr),
            ),
        );
        return None;
    }
    match version_from_stdout(&out.stdout) {
        VersionProbe::Version(version) => Some(version),
        VersionProbe::Refused(refusal) => {
            // Bounded diagnostic only: the refused line is never turned into a
            // version, and the install is reported as a failed probe.
            log.line(
                "probe",
                &format!(
                    "{} --version printed a line that is not a version label ({}); refusing to forward it and failing the probe; bounded detail: {}",
                    path.display(),
                    refusal.reason(),
                    bounded_detail(&out.stdout),
                ),
            );
            None
        }
        VersionProbe::Silent => {
            log.line(
                "probe",
                &format!(
                    "{} --version produced nothing ({}): {}",
                    path.display(),
                    out.status,
                    bounded_detail(&out.stderr)
                ),
            );
            None
        }
    }
}

/// Version of an installed agent binary, run with the same runtime installs use.
///
/// Agent binaries are node shims, so a bare `Command::new(path)` cannot run them
/// on a NAS where Node lives only in the app's data directory.
pub fn probe_agent_version(path: &Path) -> Option<String> {
    let log = InstallLog::new();
    let runtime = runtime::launch_runtime(&runtime::data_home());
    probe_version_sync(path, runtime.as_ref(), &log)
}

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match std::fs::metadata(path) {
            Ok(meta) => meta.is_file() && meta.permissions().mode() & 0o111 != 0,
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

/// Test-only helpers live below; they write throwaway scripts outside the crate.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::locate;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn scratch_dir(name: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "agker-install-{name}-{}-{stamp}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn write_executable(path: &Path, body: &str) {
        let mut file = std::fs::File::create(path).expect("create script");
        file.write_all(body.as_bytes()).expect("write script");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
                .expect("chmod script");
        }
    }

    /// Fake npm: records argv, creates `prefix/bin/<binary>` for the package,
    /// and prints a version. Unknown commands fail loudly.
    fn fake_npm(dir: &Path) -> PathBuf {
        let args_file = dir.join("args.txt");
        let script = dir.join("npm");
        let body = format!(
            r#"#!/bin/sh
printf '%s\n' "$@" > '{}'
cmd="$1"
prefix=""
pkg=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--prefix" ]; then prefix="$arg"; fi
  prev="$arg"
  pkg="$arg"
done
case "$cmd" in
  install)
    echo "fake npm installing $pkg into $prefix"
    mkdir -p "$prefix/bin"
    case "$pkg" in
      @openai/codex) bin=codex; ver="0.9.1-fake" ;;
      *) bin=claude; ver="9.9.9-fake" ;;
    esac
    printf '#!/bin/sh\necho "%s"\n' "$ver" > "$prefix/bin/$bin"
    chmod +x "$prefix/bin/$bin"
    echo "added 1 package"
    ;;
  uninstall)
    echo "fake npm removing $pkg"
    rm -f "$prefix/bin/codex"
    echo "removed 1 package"
    ;;
  *)
    echo "unknown command: $cmd" >&2
    exit 1
    ;;
esac
"#,
            args_file.display()
        );
        write_executable(&script, &body);
        script
    }

    #[test]
    fn fake_npm_receives_expected_arguments() {
        let dir = scratch_dir("args");
        let npm = fake_npm(&dir);
        let prefix = dir.join("prefix");

        let version = install_agent_with_npm("claude", &prefix, Some(&npm), |_, _| {})
            .expect("install succeeds");
        assert_eq!(version, "9.9.9-fake");

        let recorded = std::fs::read_to_string(dir.join("args.txt")).expect("argv recorded");
        let args: Vec<&str> = recorded.lines().collect();
        assert_eq!(args[0], "install");
        assert!(args.contains(&"--global"));
        assert!(args.contains(&"--prefix"), "argv: {args:?}");
        assert!(
            args.contains(&prefix.to_string_lossy().as_ref()),
            "argv: {args:?}"
        );
        assert!(args.contains(&"--registry"), "argv: {args:?}");
        assert!(args.contains(&REGISTRY), "argv: {args:?}");
        assert!(args.contains(&"--no-audit"));
        assert!(args.contains(&"--no-fund"));
        assert_eq!(args.last(), Some(&"@anthropic-ai/claude-code"));
    }

    #[test]
    fn install_places_binary_and_reports_version() {
        let dir = scratch_dir("locate");
        let npm = fake_npm(&dir);
        let prefix = dir.join("prefix");

        let version = install_agent_with_npm("codex", &prefix, Some(&npm), |_, _| {})
            .expect("install succeeds");
        assert_eq!(version, "0.9.1-fake");

        let found = locate("codex", Some(&prefix.join("bin"))).expect("locate finds codex");
        assert_eq!(found, prefix.join("bin").join("codex"));
        assert!(found.is_file());
    }

    #[test]
    fn missing_npm_is_actionable() {
        let dir = scratch_dir("nonpm");
        let err = install_agent_with_npm("claude", &dir.join("prefix"), None, |_, _| {})
            .expect_err("no npm");
        assert_eq!(
            err.to_string(),
            "npm not found: install Node.js or set AGKER_NPM"
        );
    }

    #[test]
    fn uninstall_removes_binary() {
        let dir = scratch_dir("uninstall");
        let npm = fake_npm(&dir);
        let prefix = dir.join("prefix");
        install_agent_with_npm("codex", &prefix, Some(&npm), |_, _| {}).expect("install succeeds");
        assert!(prefix.join("bin").join("codex").is_file());

        uninstall_agent_with_npm("codex", &prefix, Some(&npm)).expect("uninstall succeeds");
        assert!(!prefix.join("bin").join("codex").exists());
    }

    #[test]
    fn unknown_agent_is_rejected() {
        let dir = scratch_dir("unknown");
        let err = install_agent_with_npm("nope", &dir, Some(Path::new("/bin/true")), |_, _| {})
            .expect_err("unknown");
        assert!(matches!(err, AgentError::UnknownAgent(_)));
    }

    /// A private runtime laid out like the real one: `bin/node` plus `bin/npm`
    /// symlinked to a `#!/usr/bin/env node` script, exactly how npm ships.
    ///
    /// `node` is the fake interpreter: it records being called and then executes
    /// the install/uninstall logic in its place, which is what makes the test
    /// fail when the child environment is not wired up.
    fn shim_runtime(dir: &Path) -> PathBuf {
        let bin = dir.join("runtime").join("bin");
        std::fs::create_dir_all(&bin).expect("create runtime bin");
        let calls = dir.join("node-calls.txt");

        let node = bin.join("node");
        let body = format!(
            r#"#!/bin/sh
printf '%s\n' "$@" >> '{}'
shift
cmd="$1"
prefix=""
pkg=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--prefix" ]; then prefix="$arg"; fi
  prev="$arg"
  pkg="$arg"
done
case "$cmd" in
  install)
    mkdir -p "$prefix/bin"
    printf '#!/bin/sh\necho "shim-1.2.3"\n' > "$prefix/bin/claude"
    chmod +x "$prefix/bin/claude"
    echo "added 1 package"
    ;;
  uninstall)
    rm -f "$prefix/bin/claude"
    echo "removed 1 package"
    ;;
  *)
    echo "unknown command: $cmd" >&2
    exit 1
    ;;
esac
"#,
            calls.display()
        );
        write_executable(&node, &body);

        let cli = bin.join("npm-cli.js");
        write_executable(
            &cli,
            "#!/usr/bin/env node\n// replaced by the fake interpreter\n",
        );
        #[cfg(unix)]
        std::os::unix::fs::symlink("npm-cli.js", bin.join("npm")).expect("link npm");
        #[cfg(not(unix))]
        std::fs::copy(&cli, bin.join("npm")).expect("copy npm");

        calls
    }

    /// The defect this guards: `bin/npm` is only reachable through
    /// `#!/usr/bin/env node`, so without the private `bin` in PATH the spawn
    /// fails before npm prints anything.
    #[test]
    fn npm_shim_runs_through_its_private_node() {
        let dir = scratch_dir("shim");
        let calls = shim_runtime(&dir);
        let npm = dir.join("runtime").join("bin").join("npm");
        let prefix = dir.join("prefix");

        let version = install_agent_with_npm("claude", &prefix, Some(&npm), |_, _| {})
            .expect("install succeeds");
        assert_eq!(version, "shim-1.2.3");
        assert!(prefix.join("bin").join("claude").is_file());

        let recorded = std::fs::read_to_string(&calls).expect("fake node was invoked");
        // The kernel hands the interpreter the script path as argv[1]; the point
        // is that our node ran at all, which only happens with the wired PATH.
        assert!(recorded.contains("install"), "node argv: {recorded}");
        assert!(
            recorded.contains(&prefix.to_string_lossy().as_ref().to_string()),
            "node argv: {recorded}"
        );

        uninstall_agent_with_npm("claude", &prefix, Some(&npm)).expect("uninstall succeeds");
        assert!(!prefix.join("bin").join("claude").exists());
    }

    /// A node shim with no runtime must be reported, not spawned into silence.
    #[test]
    fn node_shim_without_runtime_is_reported() {
        let dir = scratch_dir("noruntime");
        let script = dir.join("claude");
        write_executable(&script, "#!/usr/bin/env node\n");
        let log = InstallLog { file: None };
        let err = command_for(&script, None, &log).expect_err("no runtime");
        assert!(matches!(err, AgentError::Runtime(_)), "{err:?}");
    }

    /// The catalog stays the single source of truth for the npm argv: exactly
    /// one agent is version-locked and every other mapping is untouched.
    #[test]
    fn kimi_is_the_only_pinned_spec() {
        let kimi = spec_of("kimi").expect("kimi stays in the catalog");
        assert_eq!(kimi.package, "@moonshot-ai/kimi-code");
        assert_eq!(kimi.binary, "kimi");
        assert_eq!(kimi.version, Some("2.9.1"));
        assert_eq!(kimi.install_target(), "@moonshot-ai/kimi-code@2.9.1");

        for spec in CATALOG {
            if spec.id == "kimi" {
                continue;
            }
            assert_eq!(spec.version, None, "{} must stay unpinned", spec.id);
            assert_eq!(
                spec.install_target(),
                spec.package,
                "{} install argv changed",
                spec.id
            );
        }
    }

    /// Detection and directory lookup go through id and binary; pinning must
    /// not move any of them.
    #[test]
    fn catalog_ids_and_binaries_are_unchanged() {
        let expected = [
            ("claude", "claude"),
            ("codex", "codex"),
            ("opencode", "opencode"),
            ("gemini", "gemini"),
            ("kimi", "kimi"),
            ("codebuddy", "codebuddy"),
            ("dsh", "dsh"),
            ("pi", "pi"),
            ("mcode", "mcode"),
            ("zcode", "zcode"),
        ];
        assert_eq!(CATALOG.len(), expected.len());
        for (spec, (id, binary)) in CATALOG.iter().zip(expected) {
            assert_eq!(spec.id, id);
            assert_eq!(spec.binary, binary);
            assert!(!spec.package.is_empty(), "{id} needs a package name");
        }
    }

    /// Uninstall addresses a package by name, so a pinned install target must
    /// never leak into it or the install could not be removed.
    #[test]
    fn argv_pins_the_install_target_but_uninstalls_by_name() {
        let prefix = Path::new("/tmp/agker-prefix");
        let kimi = spec_of("kimi").expect("kimi in catalog");

        let install = install_args(kimi, prefix);
        assert_eq!(install[0], "install");
        assert!(install.contains(&"--global".to_string()));
        assert!(install.contains(&"--prefix".to_string()));
        assert!(install.contains(&prefix.to_string_lossy().into_owned()));
        assert!(install.contains(&"--registry".to_string()));
        assert!(install.contains(&REGISTRY.to_string()));
        assert!(install.contains(&"--no-audit".to_string()));
        assert!(install.contains(&"--no-fund".to_string()));
        assert_eq!(
            install.last().map(String::as_str),
            Some("@moonshot-ai/kimi-code@2.9.1")
        );

        let uninstall = uninstall_args(kimi, prefix);
        assert_eq!(uninstall[0], "uninstall");
        assert!(uninstall.contains(&"--global".to_string()));
        assert!(uninstall.contains(&prefix.to_string_lossy().into_owned()));
        assert_eq!(
            uninstall.last().map(String::as_str),
            Some("@moonshot-ai/kimi-code")
        );
    }

    /// The false success this guards: npm exits 0 and the binary is on disk, but
    /// `--version` answers nothing. That must never come back as an install
    /// result, and reporting it must not remove what npm just wrote.
    #[test]
    fn unprobeable_install_is_a_failure_not_a_version() {
        let path = Path::new("/tmp/agker-prefix/bin/kimi");
        let err = installed_version(path, None).expect_err("a silent CLI is not a success");
        assert!(matches!(err, AgentError::VersionProbeFailed(_)), "{err:?}");
        let message = err.to_string();
        assert!(
            message.contains("kimi"),
            "the message must name the binary: {message}"
        );
        assert!(
            !message.contains("unknown"),
            "the swallowed fallback must not survive: {message}"
        );
        assert!(
            !message.contains("authenticated"),
            "a version probe says nothing about auth: {message}"
        );

        assert_eq!(
            installed_version(path, Some("2.9.1".into())).expect("a probed version passes through"),
            "2.9.1"
        );
    }

    /// Fake npm for the pinned-target paths: records argv, links a `kimi` CLI
    /// into `prefix/bin`, and can refuse the install or install a CLI that
    /// answers `--version` with nothing.
    #[cfg(unix)]
    fn fake_npm_kimi(dir: &Path, mode: &str) -> PathBuf {
        let args_file = dir.join("args.txt");
        let script = dir.join("npm");
        let body = format!(
            r#"#!/bin/sh
printf '%s\n' "$@" > '{}'
cmd="$1"
prefix=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--prefix" ]; then prefix="$arg"; fi
  prev="$arg"
done
target="$prev"
case "$cmd" in
  install)
    if [ '{mode}' = "npm-fails" ]; then
      echo "fake npm refusing $target" >&2
      exit 7
    fi
    echo "fake npm installing $target into $prefix"
    mkdir -p "$prefix/bin"
    case '{mode}' in
      no-link) ;;
      silent-cli) printf '#!/bin/sh\nexit 0\n' > "$prefix/bin/kimi" ;;
      nonzero-probe) printf '#!/bin/sh\necho "2.9.1-fake"\nexit 3\n' > "$prefix/bin/kimi" ;;
      *) printf '#!/bin/sh\necho "2.9.1-fake"\n' > "$prefix/bin/kimi" ;;
    esac
    chmod +x "$prefix/bin/kimi" 2>/dev/null || true
    echo "added 1 package"
    ;;
  uninstall)
    echo "fake npm removing $target"
    rm -f "$prefix/bin/kimi"
    echo "removed 1 package"
    ;;
  *)
    echo "unknown command: $cmd" >&2
    exit 1
    ;;
esac
"#,
            args_file.display(),
            mode = mode,
        );
        write_executable(&script, &body);
        script
    }

    #[cfg(unix)]
    #[test]
    fn kimi_install_uses_the_pinned_argv_and_returns_the_probed_version() {
        let dir = scratch_dir("kimi-argv");
        let npm = fake_npm_kimi(&dir, "ok");
        let prefix = dir.join("prefix");

        let version = install_agent_with_npm("kimi", &prefix, Some(&npm), |_, _| {})
            .expect("install succeeds");
        assert_eq!(version, "2.9.1-fake");

        let recorded = std::fs::read_to_string(dir.join("args.txt")).expect("argv recorded");
        let args: Vec<&str> = recorded.lines().collect();
        assert_eq!(args.last(), Some(&"@moonshot-ai/kimi-code@2.9.1"));
        assert!(prefix.join("bin").join("kimi").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn npm_failure_is_reported_as_a_failed_install() {
        let dir = scratch_dir("kimi-npmfails");
        let npm = fake_npm_kimi(&dir, "npm-fails");
        let prefix = dir.join("prefix");

        let err = install_agent_with_npm("kimi", &prefix, Some(&npm), |_, _| {})
            .expect_err("a non-zero npm must not look installed");
        match err {
            AgentError::Failed { code, .. } => assert_eq!(code, Some(7)),
            other => panic!("unexpected error: {other:?}"),
        }
        assert!(!prefix.join("bin").join("kimi").exists());
    }

    #[cfg(unix)]
    #[test]
    fn npm_success_without_a_probeable_cli_is_not_a_successful_install() {
        let dir = scratch_dir("kimi-silent");
        let npm = fake_npm_kimi(&dir, "silent-cli");
        let prefix = dir.join("prefix");

        let err = install_agent_with_npm("kimi", &prefix, Some(&npm), |_, _| {})
            .expect_err("an unprobeable CLI must not report success");
        assert!(matches!(err, AgentError::VersionProbeFailed(_)), "{err:?}");
        // Reporting the failure must not undo what npm already wrote.
        assert!(prefix.join("bin").join("kimi").is_file());
    }

    /// What leaves the process is path-free and output-free; the full detail is
    /// only ever written to the local install log.
    #[test]
    fn user_errors_carry_no_private_paths_or_cli_output() {
        let prefix = PathBuf::from("/home/agent/.agker/npm-global/bin/kimi");
        let errors = [
            AgentError::BinaryMissing(prefix.clone()),
            AgentError::VersionProbeFailed(prefix.clone()),
            AgentError::Failed {
                code: Some(7),
                tail: format!("npm ERR! code E404 {} not found", prefix.display()),
            },
            AgentError::Runtime(format!(
                "{} needs a Node runtime but none was found",
                prefix.display()
            )),
            AgentError::Spawn(format!("cannot start {}: os error 2", prefix.display())),
        ];
        for err in &errors {
            let message = err.to_string();
            assert!(
                !message.contains("/home/agent"),
                "private path leaked: {message}"
            );
            assert!(
                !message.contains("npm ERR!"),
                "npm output leaked: {message}"
            );
            assert!(
                !message.contains("os error"),
                "spawn detail leaked: {message}"
            );
        }

        // The binary name alone stays, so the copy is still actionable.
        assert!(
            AgentError::VersionProbeFailed(prefix.clone())
                .to_string()
                .contains("kimi")
        );

        // ... and the log keeps the full detail.
        let failed = AgentError::Failed {
            code: Some(7),
            tail: "npm ERR! code E404".to_string(),
        };
        assert!(failed.log_detail().contains("npm ERR! code E404"));
        assert!(
            AgentError::BinaryMissing(prefix)
                .log_detail()
                .contains("/home/agent")
        );
    }

    /// Diagnostics written to the log stay bounded however chatty the CLI is.
    #[test]
    fn probe_diagnostics_are_bounded() {
        let long = "x".repeat(PROBE_DETAIL_CHARS * 3);
        let detail = bounded_detail(format!("\n  \n{long}\nsecond line\n").as_bytes());
        assert_eq!(detail.chars().count(), PROBE_DETAIL_CHARS + 3);
        assert!(detail.ends_with("..."));
        assert!(!detail.contains("second line"));

        assert_eq!(bounded_detail(b""), "no output");
        assert_eq!(bounded_detail(b"\n   \n"), "no output");
        assert_eq!(bounded_detail(b"  2.9.1  \nnoise\n"), "2.9.1");
        assert_eq!(cap_line("2.9.1"), "2.9.1");
    }

    /// The defect this guards: npm exits 0 without linking anything while an
    /// older kimi exists elsewhere on disk. That stale CLI must never be
    /// adopted as the result of this install, and no process-wide environment
    /// is touched to prove it.
    #[cfg(unix)]
    #[test]
    fn npm_success_without_a_linked_cli_is_not_a_successful_install() {
        let dir = scratch_dir("kimi-no-link");
        let npm = fake_npm_kimi(&dir, "no-link");
        let prefix = dir.join("prefix");
        let stale = dir.join("stale-bin");
        std::fs::create_dir_all(&stale).expect("create stale bin dir");
        write_executable(&stale.join("kimi"), "#!/bin/sh\necho \"0.0.1-old\"\n");

        let err = install_agent_with_npm("kimi", &prefix, Some(&npm), |_, _| {})
            .expect_err("a prefix without the CLI is not an install");
        assert!(matches!(err, AgentError::BinaryMissing(_)), "{err:?}");
        assert!(!err.to_string().contains("0.0.1-old"));
    }

    /// With a stale CLI elsewhere on disk and a freshly linked one, the install
    /// reports the CLI inside the private prefix and nothing else.
    #[cfg(unix)]
    #[test]
    fn install_reports_the_prefix_cli_not_another_kimi() {
        let dir = scratch_dir("kimi-prefix-wins");
        let npm = fake_npm_kimi(&dir, "ok");
        let prefix = dir.join("prefix");
        let stale = dir.join("stale-bin");
        std::fs::create_dir_all(&stale).expect("create stale bin dir");
        write_executable(&stale.join("kimi"), "#!/bin/sh\necho \"0.0.1-old\"\n");

        let version = install_agent_with_npm("kimi", &prefix, Some(&npm), |_, _| {})
            .expect("install succeeds");
        assert_eq!(version, "2.9.1-fake");
        assert!(prefix.join("bin").join("kimi").is_file());
    }

    /// Version-looking stdout is not a version when the CLI itself failed: the
    /// probe requires a successful exit, and reporting the failure must not
    /// remove what npm wrote.
    #[cfg(unix)]
    #[test]
    fn a_probe_that_exits_non_zero_is_not_a_version() {
        let dir = scratch_dir("kimi-nonzero-probe");
        let npm = fake_npm_kimi(&dir, "nonzero-probe");
        let prefix = dir.join("prefix");

        let err = install_agent_with_npm("kimi", &prefix, Some(&npm), |_, _| {})
            .expect_err("version-looking stdout from a failing CLI is not a version");
        assert!(matches!(err, AgentError::VersionProbeFailed(_)), "{err:?}");
        assert!(prefix.join("bin").join("kimi").is_file());
    }

    /// Sentinels a fake npm prints on both streams. None of them may ever reach
    /// a client: not through the progress stages, not through the error copy.
    #[cfg(unix)]
    const SENTINEL_PATH: &str = "/home/agent/.agker/npm-global";
    #[cfg(unix)]
    const SENTINEL_NPM_ERR: &str = "npm ERR! code E401";
    #[cfg(unix)]
    const SENTINEL_TOKEN: &str = "npm_SECRET_abc123";

    /// Fake npm that is loud on purpose: a private path, an npm error line, a
    /// token-shaped value and an over-long line on both streams. It then links
    /// a working `kimi` CLI, or fails when `mode` is `npm-fails`.
    #[cfg(unix)]
    fn fake_npm_noisy(dir: &Path, mode: &str) -> PathBuf {
        let script = dir.join("npm");
        let long = "z".repeat(PROBE_DETAIL_CHARS * 4);
        let body = format!(
            r#"#!/bin/sh
cmd="$1"
prefix=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--prefix" ]; then prefix="$arg"; fi
  prev="$arg"
done
target="$prev"
echo "fake npm installing $target into {path}"
echo "{err} {token}" >&2
echo "npm ERR! noise {long}" >&2
case "$cmd" in
  install)
    if [ '{mode}' = "npm-fails" ]; then
      exit 7
    fi
    mkdir -p "$prefix/bin"
    printf '#!/bin/sh\necho "2.9.1-fake"\n' > "$prefix/bin/kimi"
    chmod +x "$prefix/bin/kimi"
    echo "added 1 package"
    ;;
  *)
    echo "unknown command: $cmd" >&2
    exit 1
    ;;
esac
"#,
            path = SENTINEL_PATH,
            err = SENTINEL_NPM_ERR,
            token = SENTINEL_TOKEN,
            long = long,
            mode = mode,
        );
        write_executable(&script, &body);
        script
    }

    /// Progress is a closed set of fixed stages: whatever npm prints, the
    /// events a caller receives carry no output, no path and no token.
    #[cfg(unix)]
    #[test]
    fn progress_events_carry_no_npm_output_or_private_paths() {
        let dir = scratch_dir("noisy-progress");
        let npm = fake_npm_noisy(&dir, "ok");
        let prefix = dir.join("prefix");
        let log_path = dir.join("install.log");
        let log = InstallLog {
            file: Some(log_path.clone()),
        };
        let events = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let sink = Arc::clone(&events);

        let version = install_inner("kimi", &prefix, &npm, None, &log, move |stream, line| {
            sink.lock()
                .unwrap_or_else(|err| err.into_inner())
                .push((stream.to_string(), line));
        })
        .expect("install succeeds");
        assert_eq!(version, "2.9.1-fake");

        let events = events.lock().unwrap_or_else(|err| err.into_inner());
        assert!(!events.is_empty(), "an install reports progress");
        for (stream, line) in events.iter() {
            assert_eq!(stream, "install");
            assert!(
                PROGRESS_STAGES.contains(&line.as_str()),
                "progress must be a fixed stage: {line}"
            );
            for sentinel in [SENTINEL_PATH, SENTINEL_NPM_ERR, SENTINEL_TOKEN] {
                assert!(
                    !line.contains(sentinel),
                    "progress leaked {sentinel}: {line}"
                );
            }
        }

        // The detail stays available locally, and bounded.
        let logged = std::fs::read_to_string(&log_path).expect("install log written");
        assert!(
            logged.contains(SENTINEL_NPM_ERR),
            "the log keeps the npm error"
        );
        assert!(
            logged.contains(SENTINEL_PATH),
            "the log keeps the private path"
        );
        assert!(logged.contains("..."), "an over-long line is capped");
        for line in logged.lines() {
            assert!(
                line.chars().count() <= PROBE_DETAIL_CHARS + 64,
                "a logged line must stay bounded: {line}"
            );
        }
    }

    /// A failing npm reports stable copy to the caller; its output, the private
    /// path and the token-shaped value stay in the local log.
    #[cfg(unix)]
    #[test]
    fn a_failing_npm_reports_no_output_to_the_caller() {
        let dir = scratch_dir("noisy-failure");
        let npm = fake_npm_noisy(&dir, "npm-fails");
        let prefix = dir.join("prefix");
        let log_path = dir.join("install.log");
        let log = InstallLog {
            file: Some(log_path.clone()),
        };
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&events);

        let err = install_inner("kimi", &prefix, &npm, None, &log, move |_stream, line| {
            sink.lock().unwrap_or_else(|e| e.into_inner()).push(line);
        })
        .expect_err("a non-zero npm must not look installed");

        let message = err.to_string();
        for sentinel in [SENTINEL_PATH, SENTINEL_NPM_ERR, SENTINEL_TOKEN] {
            assert!(
                !message.contains(sentinel),
                "the error copy leaked {sentinel}: {message}"
            );
        }
        match &err {
            AgentError::Failed { code, .. } => assert_eq!(*code, Some(7)),
            other => panic!("unexpected error: {other:?}"),
        }
        for line in events.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            assert!(
                PROGRESS_STAGES.contains(&line.as_str()),
                "progress must be a fixed stage: {line}"
            );
        }

        let logged = std::fs::read_to_string(&log_path).expect("install log written");
        assert!(
            logged.contains(SENTINEL_NPM_ERR),
            "the local log keeps the raw npm error"
        );
    }

    /// The progress vocabulary is fixed and free of anything path- or
    /// output-shaped, so it can be asserted without running npm.
    #[test]
    fn progress_stages_are_fixed_and_carry_no_paths_or_output() {
        assert_eq!(PROGRESS_STAGES.len(), 3);
        for stage in PROGRESS_STAGES {
            assert!(stage.starts_with("install:"), "unexpected stage: {stage}");
            assert!(
                !stage.contains('/'),
                "a stage must not look like a path: {stage}"
            );
            assert!(
                !stage.contains('\\'),
                "a stage must not look like a path: {stage}"
            );
            assert!(!stage.contains(' '), "a stage must be one token: {stage}");
            assert!(
                !stage.contains("npm"),
                "a stage must not look like npm output: {stage}"
            );
        }
    }

    /// An install result is resolved inside the private prefix and nowhere
    /// else: a CLI that exists in another directory is never adopted, and no
    /// environment variable is consulted.
    #[test]
    fn install_result_comes_from_the_prefix_and_nowhere_else() {
        let dir = scratch_dir("prefix-only");
        let stale = dir.join("stale-bin");
        let prefix_bin = dir.join("prefix").join("bin");
        std::fs::create_dir_all(&stale).expect("create stale bin dir");
        std::fs::create_dir_all(&prefix_bin).expect("create prefix bin dir");
        let stale_cli = stale.join("kimi");
        write_executable(&stale_cli, "#!/bin/sh\necho \"0.0.1-old\"\n");
        let kimi = spec_of("kimi").expect("kimi stays in the catalog");

        // npm linked nothing into the prefix: a CLI elsewhere is not a result.
        assert_eq!(installed_cli(&prefix_bin, kimi), None);

        // Once the prefix holds the CLI, that copy is the result.
        let linked = prefix_bin.join("kimi");
        write_executable(&linked, "#!/bin/sh\necho \"2.9.1-fake\"\n");
        assert_eq!(installed_cli(&prefix_bin, kimi), Some(linked));
    }

    /// A CLI that prints something other than a version must never have that
    /// line adopted as the version: not a private path, not a URL, not a
    /// token-shaped value. Refusal is a failed probe, never a truncated
    /// "version".
    #[test]
    fn version_labels_reject_path_url_and_token_shapes() {
        let refused = [
            "/home/agent/.agker/npm-global/bin/kimi",
            "C:\\Users\\agent\\.agker\\npm-global\\bin\\kimi",
            "https://registry.npmmirror.com/@moonshot-ai/kimi-code",
            "npm_SECRET_abc123",
            "sk-abcdefghijklmnopqrstuvwx",
            "ghp_abcdefghijklmnopqrstuvwxyz0123",
            "Authorization: Bearer npm_SECRET_abc123",
            "token=npm_SECRET_abc123",
            "api_key = npm_SECRET_abc123",
            "2.9.1\u{0}\u{1b}[31m",
            "2.9.1\t0.5.0",
            " 2.9.1",
            "2.9.1 ",
            "2.9.1  extra",
            "..",
            "-.-",
            "+++",
            "___",
        ];
        for candidate in refused {
            assert!(
                version_refusal(candidate).is_some(),
                "must not be adopted as a version: {candidate:?}"
            );
            // ... and the whole stdout path refuses it too, without scanning
            // for a later line and without rewriting the value.
            match version_from_stdout(format!("{candidate}\n2.9.1\n").as_bytes()) {
                VersionProbe::Refused(reason) => {
                    assert!(!reason.reason().is_empty());
                }
                other => panic!("{candidate:?} must be refused, got {other:?}"),
            }
        }

        // The refusal never becomes a version: a refused probe is the failure
        // path, which the install reports instead of a finished install.
        let path = Path::new("/tmp/agker-prefix/bin/kimi");
        let err = installed_version(path, None).expect_err("a refused probe is a failed probe");
        assert!(matches!(err, AgentError::VersionProbeFailed(_)), "{err:?}");
    }

    /// Real CLIs stay accepted: bare versions, prereleases, build metadata and
    /// the "name version" shape all pass untouched.
    #[test]
    fn version_labels_accept_real_cli_formats() {
        let accepted = [
            "2.9.1",
            "0.9.1-fake",
            "9.9.9-fake",
            "shim-1.2.3",
            "1.2.3+build.5",
            "codex-cli 0.5.0",
            "kimi 2.9.1",
            "v0.5.0",
            "1.0.0_rc.1",
            "0.0.1-old",
        ];
        for label in accepted {
            assert_eq!(
                version_refusal(label),
                None,
                "must stay accepted: {label:?}"
            );
            assert_eq!(
                version_from_stdout(format!("\n\n{label}\nnoise\n").as_bytes()),
                VersionProbe::Version(label.to_string()),
                "accepted labels pass through unchanged: {label:?}"
            );
        }

        // A padded version line is refused rather than silently trimmed.
        assert_eq!(
            version_from_stdout(b"  2.9.1  \n"),
            VersionProbe::Refused(VersionRefusal::EdgeWhitespace)
        );

        // The boundary itself: one char over the cap is refused, not truncated.
        let longest = format!("1.{}", "a".repeat(VERSION_LABEL_CHARS - 2));
        assert_eq!(longest.chars().count(), VERSION_LABEL_CHARS);
        assert_eq!(version_refusal(&longest), None);
        let too_long = format!("1.{}", "a".repeat(VERSION_LABEL_CHARS - 1));
        assert_eq!(version_refusal(&too_long), Some(VersionRefusal::TooLong));

        assert_eq!(version_from_stdout(b""), VersionProbe::Silent);
        assert_eq!(version_from_stdout(b"\n   \n"), VersionProbe::Silent);
    }

    /// An over-long or very chatty command cannot grow the install log without
    /// bound: every line is capped, and the file `agents.log` reads back never
    /// exceeds the hard cap.
    #[test]
    fn install_log_lines_are_capped_and_the_file_stays_bounded() {
        let dir = scratch_dir("log-bound");
        let path = dir.join("agent-install.log");
        let log = InstallLog {
            file: Some(path.clone()),
        };

        // One absurdly long line, and one message carrying many lines.
        log.line("npm", &"x".repeat(PROBE_DETAIL_CHARS * 40));
        log.line(
            "npm",
            &vec!["y".repeat(PROBE_DETAIL_CHARS * 3); 40].join("\n"),
        );

        // Then enough volume to cross the file cap several times over.
        let filler = "z".repeat(PROBE_DETAIL_CHARS + 20);
        let rounds = (LOG_MAX_BYTES as usize / filler.len()) * 3;
        for index in 0..rounds {
            log.line("npm", &format!("{index} {filler}"));
        }

        let size = std::fs::metadata(&path).expect("install log written").len();
        assert!(
            size <= LOG_MAX_BYTES,
            "the log agents.log reads must stay under the cap: {size} > {LOG_MAX_BYTES}"
        );

        let text = std::fs::read_to_string(&path).expect("install log readable");
        assert_eq!(
            text.matches(LOG_STOP_REASON).count(),
            1,
            "the log says exactly once that appending stopped"
        );
        assert!(
            !dir.join("agent-install.log.1").exists(),
            "nothing is rotated aside: the cap stops appending instead"
        );
        for line in text.lines() {
            assert!(
                line.chars().count() <= PROBE_DETAIL_CHARS + 64,
                "a logged line must stay bounded: {line}"
            );
        }
    }

    /// Once the cap is reached the log stops instead of rotating: the marker is
    /// written once, it is the last line, and nothing lands after it.
    #[test]
    fn install_log_stops_appending_once_the_cap_is_reached() {
        let dir = scratch_dir("log-stop");
        let path = dir.join("agent-install.log");
        let log = InstallLog {
            file: Some(path.clone()),
        };
        let filler = "w".repeat(PROBE_DETAIL_CHARS + 20);
        let rounds = (LOG_MAX_BYTES as usize / filler.len()) * 2;
        for index in 0..rounds {
            log.line("npm", &format!("{index} {filler}"));
        }
        log.line("install", "after the cap");

        let size = std::fs::metadata(&path).expect("log exists").len();
        assert!(
            size <= LOG_MAX_BYTES,
            "the cap holds without rotation: {size} > {LOG_MAX_BYTES}"
        );
        let text = std::fs::read_to_string(&path).expect("install log readable");
        assert_eq!(
            text.matches(LOG_STOP_REASON).count(),
            1,
            "the stop marker is written once"
        );
        assert!(
            text.lines()
                .last()
                .is_some_and(|line| line.ends_with(LOG_STOP_REASON)),
            "the marker is the last line: {text}"
        );
        assert!(
            !text.contains("after the cap"),
            "nothing is appended after the marker"
        );
        assert!(
            !dir.join("agent-install.log.1").exists(),
            "no generation is rotated aside"
        );
    }

    /// The marker really ends the file: once a record too long for the room
    /// left has triggered it, a small record that would still fit must not grow
    /// the log by a single byte.
    #[test]
    fn a_small_record_after_the_stop_marker_does_not_grow_the_log() {
        let dir = scratch_dir("log-stopped-small");
        let path = dir.join("agent-install.log");
        // Room for a short record, but not for a full-length one.
        let mut seed = vec![b'x'; (LOG_MAX_BYTES - stop_marker_reserve() - 200) as usize];
        seed.push(b'\n');
        std::fs::write(&path, &seed).expect("seed the log");

        let log = InstallLog {
            file: Some(path.clone()),
        };
        // A full-length record does not fit: it has to stop the log.
        log.line("npm", &"b".repeat(PROBE_DETAIL_CHARS));
        let text = std::fs::read_to_string(&path).expect("install log readable");
        assert!(
            text.lines()
                .last()
                .is_some_and(|line| line.ends_with(LOG_STOP_REASON)),
            "the record that does not fit must stop the log: {text}"
        );
        let stopped_size = std::fs::metadata(&path).expect("log exists").len();

        // Guard against a vacuous test: the small record below has to fit in
        // what is left, or this would pass without the stopped check.
        let small_bytes = format!("[{}] npm: small\n", 1_700_000_000).len() as u64;
        assert!(
            stopped_size + small_bytes <= LOG_MAX_BYTES - stop_marker_reserve(),
            "the small record must still fit, otherwise this test proves nothing"
        );

        log.line("npm", "small");
        log.line("install", "also small");

        let after = std::fs::metadata(&path).expect("log exists").len();
        assert_eq!(
            after, stopped_size,
            "a stopped log must not grow by a single byte"
        );
        let text = std::fs::read_to_string(&path).expect("install log readable");
        assert!(
            !text.contains("small"),
            "nothing lands after the marker: {text}"
        );
        assert_eq!(text.matches(LOG_STOP_REASON).count(), 1, "no second marker");
        assert!(after <= LOG_MAX_BYTES, "the cap still holds");
    }

    /// The reserved space is exact, and the boundary is decided in bytes.
    #[test]
    fn the_reserve_keeps_room_for_the_marker_and_bounds_the_cap() {
        let reserve = stop_marker_reserve();
        assert!(
            reserve < LOG_MAX_BYTES,
            "the marker has to fit inside the cap"
        );
        // The widest possible stamp still fits in the reserved space.
        assert_eq!(stop_marker(u64::MAX).len() as u64 + 1, reserve);
        assert!((stop_marker(1_700_000_000).len() as u64) < reserve);
        // ... and the marker stays inside the per-line bound the log enforces.
        assert!(
            stop_marker(u64::MAX).chars().count() <= PROBE_DETAIL_CHARS + 64,
            "the marker must stay a bounded line"
        );

        let usable = LOG_MAX_BYTES - reserve;
        // Exactly filling the reserved boundary is still an append.
        assert_eq!(log_write_for(usable - 10, 10, false), LogWrite::Append);
        // One byte more would eat into the space the marker needs.
        assert_eq!(log_write_for(usable - 10, 11, false), LogWrite::Marker);
        // A file already at the cap takes nothing, not even the marker.
        assert_eq!(log_write_for(LOG_MAX_BYTES, 1, false), LogWrite::Drop);
        // An over-cap file from an older build is never grown.
        assert_eq!(log_write_for(LOG_MAX_BYTES + 1, 1, false), LogWrite::Drop);
        // A stopped log stays stopped.
        assert_eq!(log_write_for(usable - 10, 11, true), LogWrite::Drop);
    }

    /// The stop marker ends the log, whatever room is left behind it: a small
    /// record that would still fit must be refused, and no second marker may be
    /// written either.
    #[test]
    fn a_stopped_log_takes_no_record_however_small() {
        let usable = LOG_MAX_BYTES - stop_marker_reserve();
        // Room for a tiny record, and the marker is already there.
        assert_eq!(log_write_for(usable - 10, 10, true), LogWrite::Drop);
        // Even an empty file that carries the marker takes nothing.
        assert_eq!(log_write_for(0, 1, true), LogWrite::Drop);
        // ... and a second marker is never written.
        assert_eq!(log_write_for(LOG_MAX_BYTES, 1, true), LogWrite::Drop);
        // The same room without the marker is still an append.
        assert_eq!(log_write_for(usable - 10, 10, false), LogWrite::Append);
    }

    /// The cap is a byte cap: a record whose characters are fewer than its
    /// bytes is refused where a character count would have accepted it.
    #[test]
    fn the_cap_counts_bytes_not_characters() {
        let dir = scratch_dir("log-bytes");
        let path = dir.join("agent-install.log");
        // Leave room for a short record by characters, but not by bytes.
        let room = 100u64;
        let seed = vec![b'x'; (LOG_MAX_BYTES - stop_marker_reserve() - room) as usize];
        std::fs::write(&path, &seed).expect("seed the log");

        let log = InstallLog {
            file: Some(path.clone()),
        };
        // 60 characters, 120 bytes: a character count would let this through.
        log.line("npm", &"é".repeat(60));

        let text = std::fs::read_to_string(&path).expect("install log readable");
        assert!(
            !text.contains('é'),
            "a record that does not fit by bytes must not be written"
        );
        assert!(
            text.lines()
                .last()
                .is_some_and(|line| line.ends_with(LOG_STOP_REASON)),
            "the marker takes the room that was left: {text}"
        );
        assert!(std::fs::metadata(&path).expect("log exists").len() <= LOG_MAX_BYTES);
    }

    /// An over-cap file is preserved exactly: it is never grown, never
    /// truncated and never given a marker.
    #[test]
    fn an_over_cap_log_is_preserved_and_never_grown() {
        let dir = scratch_dir("log-overcap");
        let path = dir.join("agent-install.log");
        let existing = vec![b'k'; (LOG_MAX_BYTES + 4096) as usize];
        std::fs::write(&path, &existing).expect("seed an over-cap log");

        let log = InstallLog {
            file: Some(path.clone()),
        };
        log.line("npm", "a record that must not land");
        log.line("install", "neither must this one");

        let after = std::fs::read(&path).expect("log still readable");
        assert_eq!(
            after.len(),
            existing.len(),
            "an over-cap file must not grow by a single byte"
        );
        assert!(after == existing, "and must not be rewritten");
        assert!(
            !String::from_utf8_lossy(&after).contains(LOG_STOP_REASON),
            "not even the marker may enlarge it"
        );
    }

    /// No lock, no write: when the lock file cannot be opened, the log is not
    /// even created.
    #[test]
    fn a_lock_that_cannot_be_opened_blocks_every_write() {
        let dir = scratch_dir("log-lock-unusable");
        let path = dir.join("agent-install.log");
        let mut lock_name = path.as_os_str().to_os_string();
        lock_name.push(LOG_LOCK_SUFFIX);
        // A directory where the lock file belongs makes opening it fail.
        std::fs::create_dir_all(PathBuf::from(lock_name)).expect("block the lock path");

        let log = InstallLog {
            file: Some(path.clone()),
        };
        log.line("npm", "must not be written");

        assert!(
            !path.exists(),
            "a writer without a lock must not touch the log"
        );
    }

    /// A log that cannot be opened writes nothing and does not panic.
    #[test]
    fn a_log_that_cannot_be_opened_writes_nothing() {
        let dir = scratch_dir("log-unusable");
        let path = dir.join("agent-install.log");
        std::fs::create_dir_all(&path).expect("a directory where the log belongs");

        let log = InstallLog {
            file: Some(path.clone()),
        };
        log.line("npm", "must not be written");

        assert!(path.is_dir(), "the log path is untouched");
        assert_eq!(
            std::fs::read_dir(&path).expect("readable dir").count(),
            0,
            "nothing was written next to it"
        );
    }

    /// A lock held by another writer is never bypassed: the record is dropped,
    /// and the same record lands once the lock is free.
    #[test]
    fn a_lock_held_elsewhere_is_never_bypassed() {
        let dir = scratch_dir("log-lock-held");
        let path = dir.join("agent-install.log");

        let held = LogLock::acquire(&path, Duration::from_secs(5)).expect("take the lock");
        append_bounded_with(&path, 1, "must not be written", Duration::from_millis(50));
        assert!(
            !path.exists(),
            "an unlocked append must never happen, not even to create the file"
        );
        drop(held);

        append_bounded_with(&path, 1, "now it lands", Duration::from_secs(5));
        let text = std::fs::read_to_string(&path).expect("written after release");
        assert!(text.contains("now it lands"), "{text}");
        assert!(!text.contains("must not be written"), "{text}");
    }

    /// Child-process worker for the cross-process tests. Without the
    /// environment it does nothing, so a normal test run is unaffected.
    #[test]
    fn log_worker_appends_records() {
        let Some(path) = std::env::var_os("AGKER_INSTALL_LOG_WORKER") else {
            return;
        };
        let id = std::env::var("AGKER_INSTALL_LOG_WORKER_ID").unwrap_or_default();
        let count: usize = std::env::var("AGKER_INSTALL_LOG_WORKER_RECORDS")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        let pad: usize = std::env::var("AGKER_INSTALL_LOG_WORKER_PAD")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        let padding = "p".repeat(pad);

        let log = InstallLog {
            file: Some(PathBuf::from(path)),
        };
        for index in 0..count {
            let payload = if pad == 0 {
                format!("{id} {index}")
            } else {
                format!("{id} {index} {padding}")
            };
            log.line("worker", &payload);
        }
    }

    /// Runs `workers` real processes that all append to the same log file.
    fn spawn_log_workers(path: &Path, workers: usize, records: usize, pad: usize) {
        let exe = std::env::current_exe().expect("test binary");
        let mut children = Vec::new();
        for worker in 0..workers {
            let child = std::process::Command::new(&exe)
                .arg("log_worker_appends_records")
                .arg("--test-threads=1")
                .env("AGKER_INSTALL_LOG_WORKER", path)
                .env("AGKER_INSTALL_LOG_WORKER_ID", format!("w{worker}"))
                .env("AGKER_INSTALL_LOG_WORKER_RECORDS", records.to_string())
                .env("AGKER_INSTALL_LOG_WORKER_PAD", pad.to_string())
                .spawn()
                .expect("spawn a worker process");
            children.push(child);
        }
        for mut child in children {
            let status = child.wait().expect("worker finishes");
            assert!(status.success(), "a worker process failed: {status}");
        }
    }

    /// Every line is either a whole worker record or the stop marker, and no
    /// record appears twice. Returns how many records landed.
    fn assert_records_are_whole_and_unique(text: &str) -> usize {
        use std::collections::BTreeSet;
        let mut seen = BTreeSet::new();
        let mut records = 0;
        for line in text.lines() {
            assert!(line.starts_with('['), "a torn line: {line}");
            assert!(
                line.chars().count() <= PROBE_DETAIL_CHARS + 64,
                "a logged line must stay bounded: {line}"
            );
            if line.ends_with(LOG_STOP_REASON) {
                continue;
            }
            let (_, payload) = line
                .split_once("] worker: ")
                .unwrap_or_else(|| panic!("torn record: {line}"));
            let mut parts = payload.split(' ');
            let id = parts
                .next()
                .unwrap_or_else(|| panic!("torn payload: {line}"));
            let index: usize = parts
                .next()
                .unwrap_or_else(|| panic!("missing index: {line}"))
                .parse()
                .unwrap_or_else(|_| panic!("torn index: {line}"));
            assert!(id.starts_with('w'), "unknown worker: {line}");
            for extra in parts {
                assert!(extra.chars().all(|ch| ch == 'p'), "torn padding: {line}");
            }
            assert!(
                seen.insert((id.to_string(), index)),
                "a record was written twice: {line}"
            );
            records += 1;
        }
        records
    }

    /// Cross-process race, far below the cap: writers in separate processes
    /// never interleave a line and never lose or duplicate a record.
    #[test]
    fn concurrent_processes_never_interleave_or_lose_a_record() {
        let dir = scratch_dir("log-race");
        let path = dir.join("agent-install.log");
        let workers = 4;
        let records = 25;

        spawn_log_workers(&path, workers, records, 0);

        let text = std::fs::read_to_string(&path).expect("log written");
        let size = std::fs::metadata(&path).expect("log exists").len();
        assert!(size <= LOG_MAX_BYTES, "{size} > {LOG_MAX_BYTES}");
        assert!(
            !text.contains(LOG_STOP_REASON),
            "the cap is not reached at this volume"
        );
        assert_eq!(
            assert_records_are_whole_and_unique(&text),
            workers * records,
            "every record lands exactly once"
        );
    }

    /// Cross-process race across the cap: the size check and the write are held
    /// under one lock, so the file never crosses the cap and the marker is
    /// written once even when several processes hit the boundary together.
    #[test]
    fn concurrent_processes_stop_at_the_cap_with_a_single_marker() {
        let dir = scratch_dir("log-race-cap");
        let path = dir.join("agent-install.log");
        let workers = 4;
        let records = 400;
        let pad = 180;

        spawn_log_workers(&path, workers, records, pad);

        let text = std::fs::read_to_string(&path).expect("log written");
        let size = std::fs::metadata(&path).expect("log exists").len();
        assert!(
            size <= LOG_MAX_BYTES,
            "the cap holds across processes: {size} > {LOG_MAX_BYTES}"
        );
        assert_eq!(
            text.matches(LOG_STOP_REASON).count(),
            1,
            "one marker, however many processes hit the cap"
        );
        assert!(
            text.lines()
                .last()
                .is_some_and(|line| line.ends_with(LOG_STOP_REASON)),
            "the marker is the last line"
        );
        let landed = assert_records_are_whole_and_unique(&text);
        assert!(
            landed > 0 && landed < workers * records,
            "the cap was reached but records still landed: {landed}"
        );
        assert!(
            !dir.join("agent-install.log.1").exists(),
            "nothing is rotated aside"
        );
    }
}
