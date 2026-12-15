//! Explicitly registered project roots and workspace RPCs.
//!
//! Keep workspace RPCs in a separate source module. Access is rooted in configured
//! directories and requires a same-origin session token; writing additionally
//! requires explicit confirmation and, for edits, the revision last read.
use super::App;
use agker_protocol::workspace::{FileContents, FileEntry};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Component, Path, PathBuf},
    sync::Mutex,
};

const FILE_LIMIT: u64 = 2 * 1024 * 1024;
static WRITE_LOCK: Mutex<()> = Mutex::new(());
type Result<T> = std::result::Result<T, String>;

pub fn handles(method: &str) -> bool {
    matches!(
        method,
        "workspace.capabilities"
            | "projects.list"
            | "projects.add"
            | "projects.forget"
            | "files.list"
            | "files.read"
            | "files.write"
            | "files.create"
            | "files.mkdir"
            | "git.status"
            | "git.diff"
            | "git.log"
            | "ports.list"
            | "commands.start"
            | "commands.list"
            | "commands.get"
            | "commands.cancel"
    )
}

fn required<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}
fn confirmed(params: &Value) -> Result<()> {
    if params.get("confirm").and_then(Value::as_bool) == Some(true) {
        Ok(())
    } else {
        Err("confirm:true is required".into())
    }
}
fn err(value: impl std::fmt::Display) -> String {
    value.to_string()
}

pub fn roots(app: &App) -> Vec<(String, PathBuf)> {
    let managed = app.home.join("workspaces");
    // The managed root must exist after a fresh install; otherwise the UI would
    // show an empty root list and no project could ever be registered.
    let _ = fs::create_dir_all(&managed);
    let mut paths = vec![managed];
    paths.extend(app.workspace_roots.iter().cloned());
    let mut out = Vec::new();
    for path in paths {
        if let Ok(real) = fs::canonicalize(&path)
            && real.is_dir()
            && !out
                .iter()
                .any(|(_, existing): &(String, PathBuf)| existing == &real)
        {
            out.push((format!("root-{}", out.len() + 1), real));
        }
    }
    out
}

pub fn project_path(app: &App, project_id: &str) -> Result<PathBuf> {
    let project = app
        .store
        .lock()
        .map_err(err)?
        .get_project(project_id)
        .map_err(err)?
        .ok_or_else(|| "project not found".to_string())?;
    let root = fs::canonicalize(&project.path).map_err(err)?;
    if !roots(app)
        .iter()
        .any(|(_, allowed)| root.starts_with(allowed))
    {
        return Err("project is no longer under an allowed workspace root".into());
    }
    Ok(root)
}

fn relative(raw: &str) -> Result<PathBuf> {
    let path = Path::new(raw);
    if path.is_absolute()
        || path.components().any(|part| {
            matches!(
                part,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
        || raw.contains('\0')
    {
        return Err("path must be relative and may not escape the project".into());
    }
    Ok(if raw.is_empty() || raw == "." {
        PathBuf::new()
    } else {
        path.to_path_buf()
    })
}

fn safe_path(root: &Path, raw: &str, must_exist: bool) -> Result<PathBuf> {
    let relative = relative(raw)?;
    if relative
        .components()
        .any(|component| component.as_os_str() == ".git")
    {
        return Err(".git internals are not exposed".into());
    }
    let candidate = root.join(relative);
    let parent = if must_exist {
        candidate.as_path()
    } else {
        candidate
            .parent()
            .ok_or_else(|| "invalid parent directory".to_string())?
    };
    let canonical_parent = fs::canonicalize(parent).map_err(err)?;
    if !canonical_parent.starts_with(root) {
        return Err("path escapes project root".into());
    }
    if must_exist {
        let metadata = fs::symlink_metadata(&candidate).map_err(err)?;
        if metadata.file_type().is_symlink() {
            return Err("symbolic links are not followed".into());
        }
        if !metadata.is_file() && !metadata.is_dir() {
            return Err("unsupported file type".into());
        }
    } else if candidate.exists() || candidate.symlink_metadata().is_ok() {
        return Err("path already exists".into());
    }
    Ok(candidate)
}

fn revision(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}

fn read_contents(path: &Path, relative: String) -> Result<FileContents> {
    let meta = fs::symlink_metadata(path).map_err(err)?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err("only regular files are readable".into());
    }
    if meta.len() > FILE_LIMIT {
        return Err(format!("file exceeds the {} byte limit", FILE_LIMIT));
    }
    let bytes = fs::read(path).map_err(err)?;
    let text = String::from_utf8(bytes.clone()).map_err(|_| "file is not UTF-8 text")?;
    Ok(FileContents {
        path: relative,
        text,
        revision: revision(&bytes),
    })
}

fn relative_string(root: &Path, path: &Path) -> Result<String> {
    path.strip_prefix(root).map_err(err).map(|path| {
        if path.as_os_str().is_empty() {
            ".".into()
        } else {
            path.to_string_lossy().replace('\\', "/")
        }
    })
}

fn project_id(params: &Value) -> Result<&str> {
    required(params, "projectId")
}

pub async fn dispatch(app: &App, method: &str, params: &Value) -> Result<Value> {
    if params.get("token").and_then(Value::as_str) != Some(app.token.as_str()) {
        return Err("session token required".into());
    }
    match method {
        "workspace.capabilities" => Ok(
            json!({"roots":roots(app).iter().map(|(id,path)| json!({"id":id,"path":path})).collect::<Vec<_>>(),"commandsEnabled":std::env::var("AGKER_ALLOW_COMMANDS").as_deref()==Ok("1"),"fileLimit":FILE_LIMIT,"pty":false,"gitWrite":false,"sandbox":false}),
        ),
        "projects.list" => Ok(serde_json::to_value(
            app.store
                .lock()
                .map_err(err)?
                .list_projects()
                .map_err(err)?,
        )
        .map_err(err)?),
        "projects.add" => {
            confirmed(params)?;
            let raw = required(params, "path")?;
            let path = fs::canonicalize(raw).map_err(err)?;
            let allowed = roots(app).iter().any(|(_, root)| path.starts_with(root));
            if !allowed || !path.is_dir() {
                return Err(
                    "project must be an existing directory inside an allowed workspace root".into(),
                );
            }
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("Project")
                });
            Ok(serde_json::to_value(
                app.store
                    .lock()
                    .map_err(err)?
                    .save_project(name, &path.to_string_lossy())
                    .map_err(err)?,
            )
            .map_err(err)?)
        }
        "projects.forget" => {
            confirmed(params)?;
            Ok(
                json!({"ok":app.store.lock().map_err(err)?.forget_project(required(params,"id")?).map_err(err)?}),
            )
        }
        "files.list" => {
            let root = project_path(app, project_id(params)?)?;
            let rel = params.get("path").and_then(Value::as_str).unwrap_or(".");
            let dir = safe_path(&root, rel, true)?;
            if !dir.is_dir() {
                return Err("path is not a directory".into());
            }
            let mut entries = Vec::new();
            for entry in fs::read_dir(&dir).map_err(err)?.take(5001) {
                let entry = entry.map_err(err)?;
                let name = entry.file_name().to_string_lossy().to_string();
                if name == ".git" {
                    continue;
                }
                let meta = fs::symlink_metadata(entry.path()).map_err(err)?;
                let path = relative_string(&root, &entry.path())?;
                let kind = if meta.file_type().is_symlink() {
                    "symlink"
                } else if meta.is_dir() {
                    "directory"
                } else if meta.is_file() {
                    "file"
                } else {
                    "other"
                };
                entries.push(FileEntry {
                    name,
                    path,
                    kind: kind.into(),
                    size: meta.len(),
                });
            }
            if entries.len() > 5000 {
                return Err("directory exceeds the 5000 entry limit".into());
            }
            entries.sort_by_key(|a| (a.kind != "directory", a.name.to_lowercase()));
            Ok(serde_json::to_value(entries).map_err(err)?)
        }
        "files.read" => {
            let root = project_path(app, project_id(params)?)?;
            let raw = required(params, "path")?;
            let path = safe_path(&root, raw, true)?;
            Ok(
                serde_json::to_value(read_contents(&path, relative_string(&root, &path)?)?)
                    .map_err(err)?,
            )
        }
        "files.write" => {
            confirmed(params)?;
            let root = project_path(app, project_id(params)?)?;
            let raw = required(params, "path")?;
            let path = safe_path(&root, raw, true)?;
            let content = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "text is required".to_string())?;
            if content.len() as u64 > FILE_LIMIT {
                return Err(format!("file exceeds the {} byte limit", FILE_LIMIT));
            }
            let expected = required(params, "revision")?;
            let _guard = WRITE_LOCK.lock().map_err(err)?;
            let current = read_contents(&path, relative_string(&root, &path)?)?;
            if current.revision != expected {
                return Err("file revision conflict: reopen the file before saving".into());
            }
            #[cfg(unix)]
            let mode = {
                use std::os::unix::fs::PermissionsExt;
                fs::metadata(&path).map_err(err)?.permissions().mode()
            };
            let temp = path.with_file_name(format!(".agker-write-{}.tmp", uuid::Uuid::new_v4()));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            let result = (|| -> Result<()> {
                let mut file = options.open(&temp).map_err(err)?;
                file.write_all(content.as_bytes()).map_err(err)?;
                file.sync_all().map_err(err)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&temp, fs::Permissions::from_mode(mode)).map_err(err)?;
                }
                fs::rename(&temp, &path).map_err(err)?;
                Ok(())
            })();
            if result.is_err() {
                let _ = fs::remove_file(&temp);
            }
            result?;
            Ok(
                serde_json::to_value(read_contents(&path, relative_string(&root, &path)?)?)
                    .map_err(err)?,
            )
        }
        "files.create" => {
            confirmed(params)?;
            let root = project_path(app, project_id(params)?)?;
            let raw = required(params, "path")?;
            let path = safe_path(&root, raw, false)?;
            let content = params.get("text").and_then(Value::as_str).unwrap_or("");
            if content.len() as u64 > FILE_LIMIT {
                return Err(format!("file exceeds the {} byte limit", FILE_LIMIT));
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(err)?;
            file.write_all(content.as_bytes()).map_err(err)?;
            file.sync_all().map_err(err)?;
            Ok(
                serde_json::to_value(read_contents(&path, relative_string(&root, &path)?)?)
                    .map_err(err)?,
            )
        }
        "files.mkdir" => {
            confirmed(params)?;
            let root = project_path(app, project_id(params)?)?;
            let path = safe_path(&root, required(params, "path")?, false)?;
            fs::create_dir(&path).map_err(err)?;
            Ok(json!({"ok":true}))
        }
        "git.status" | "git.diff" | "git.log" => {
            let root = project_path(app, project_id(params)?)?;
            let mut command = std::process::Command::new("git");
            command.current_dir(&root).env_clear();
            for key in ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
            match method {
                "git.status" => {
                    command.args(["status", "--porcelain=v2", "--branch"]);
                }
                "git.diff" => {
                    command.args([
                        "--no-pager",
                        "diff",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--no-color",
                    ]);
                    if let Some(file) = params.get("path").and_then(Value::as_str) {
                        let _ = relative(file)?;
                        command.arg("--").arg(file);
                    }
                }
                _ => {
                    command.args([
                        "--no-pager",
                        "log",
                        "-50",
                        "--date=iso-strict",
                        "--format=%h%x09%an%x09%aI%x09%s",
                    ]);
                }
            }
            let output = command.output().map_err(err)?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Err(if stderr.is_empty() {
                    format!(
                        "git command failed with exit {}",
                        output.status.code().unwrap_or(-1)
                    )
                } else {
                    stderr
                });
            }
            Ok(
                json!({"text":String::from_utf8_lossy(&output.stdout),"exitCode":output.status.code().unwrap_or(-1)}),
            )
        }
        "ports.list" => {
            #[cfg(target_os = "linux")]
            {
                let mut ports = Vec::new();
                for (table, ipv6) in [("/proc/net/tcp", false), ("/proc/net/tcp6", true)] {
                    let text = tokio::fs::read_to_string(table).await.map_err(err)?;
                    ports.extend(parse_ports(&text, ipv6));
                }
                Ok(
                    json!({"ports":ports,"scope":"network namespace; ownership unknown","canStop":false}),
                )
            }
            #[cfg(not(target_os = "linux"))]
            Err("port discovery currently supports Linux only".into())
        }
        "commands.list" => Ok(serde_json::to_value(app.commands.list()?).map_err(err)?),
        "commands.get" => {
            Ok(serde_json::to_value(app.commands.get(required(params, "id")?)?).map_err(err)?)
        }
        "commands.cancel" => {
            confirmed(params)?;
            app.commands.cancel(required(params, "id")?)?;
            Ok(json!({"ok":true}))
        }
        "commands.start" => {
            confirmed(params)?;
            if !commands_allowed() {
                return Err("background commands are disabled; administrator must set AGKER_ALLOW_COMMANDS=1".into());
            }
            let root = project_path(app, project_id(params)?)?;
            let cwd = if let Some(raw) = params.get("path").and_then(Value::as_str) {
                let p = safe_path(&root, raw, true)?;
                if !p.is_dir() {
                    return Err("command path must be a project directory".into());
                }
                p
            } else {
                root.clone()
            };
            let program = required(params, "program")?.to_string();
            let args: Vec<String> = params
                .get("args")
                .and_then(Value::as_array)
                .ok_or_else(|| "args must be an array of strings".to_string())?
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| "args must contain only strings".to_string())
                })
                .collect::<Result<_>>()?;
            let timeout = params
                .get("timeoutSecs")
                .and_then(Value::as_u64)
                .unwrap_or(60);
            Ok(serde_json::to_value(app.commands.start(
                project_id(params)?.to_string(),
                cwd,
                program,
                args,
                timeout,
            )?)
            .map_err(err)?)
        }
        _ => Err(format!("unknown workspace method: {method}")),
    }
}

fn commands_allowed() -> bool {
    std::env::var("AGKER_ALLOW_COMMANDS").as_deref() == Ok("1")
}

#[cfg(target_os = "linux")]
fn parse_ports(text: &str, ipv6: bool) -> Vec<Value> {
    text.lines()
        .skip(1)
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 4 || fields[3] != "0A" {
                return None;
            }
            let (address, port) = fields[1].rsplit_once(':')?;
            let port = u16::from_str_radix(port, 16).ok()?;
            if port == 0 {
                return None;
            }
            let address = if ipv6 {
                "::".to_string()
            } else {
                let bytes = address.split('.').collect::<Vec<_>>();
                if bytes.len() != 8 {
                    return None;
                }
                format!(
                    "{}.{}.{}.{}",
                    u8::from_str_radix(bytes[6], 16).ok()?,
                    u8::from_str_radix(bytes[5], 16).ok()?,
                    u8::from_str_radix(bytes[4], 16).ok()?,
                    u8::from_str_radix(bytes[3], 16).ok()?
                )
            };
            Some(json!({"address":address,"port":port,"protocol":"tcp","pid":null,"canStop":false}))
        })
        .collect()
}
