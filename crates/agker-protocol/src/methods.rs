//! Stable JSON-RPC method names. New methods must be declared here and referenced
//! by the dispatcher; legacy string literals are migrated incrementally (see docs/12).

pub const SETTINGS_GET: &str = "settings.get";
pub const SETTINGS_SET: &str = "settings.set";
pub const CHAT_SEND: &str = "chat.send";
pub const CHAT_STOP: &str = "chat.stop";
pub const SKILLS_LIST: &str = "skills.list";
pub const SKILLS_SAVE: &str = "skills.save";
pub const SKILLS_DELETE: &str = "skills.delete";

pub const CONVERSATIONS_RENAME: &str = "conversations.rename";
pub const CONVERSATIONS_ARCHIVE: &str = "conversations.archive";
pub const CONVERSATIONS_DELETE: &str = "conversations.delete";
pub const CONVERSATIONS_SEARCH: &str = "conversations.search";

pub const TASKS_CONVERSATIONS: &str = "tasks.conversations";
