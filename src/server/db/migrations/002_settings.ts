import type { Migration } from './types.js';

export const settings: Migration = {
  id: '002_settings',
  description: '设置、访问口令、设备会话、事件游标与幂等回执',
  up: `
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN ('immediate','newSession','nextStart')),
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL DEFAULT 'owner'
    ) STRICT;
    CREATE TABLE settings_group_meta (
      group_id TEXT PRIMARY KEY,
      defaults_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE auth_secrets (
      id TEXT PRIMARY KEY,
      algo TEXT NOT NULL CHECK (algo = 'scrypt'),
      salt BLOB NOT NULL,
      hash BLOB NOT NULL,
      params_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      token_hash BLOB NOT NULL UNIQUE,
      csrf_token TEXT NOT NULL,
      device_label TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('owner','viewer')) DEFAULT 'owner',
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      revoked_at TEXT
    ) STRICT;
    CREATE INDEX idx_sessions_active ON sessions (revoked_at, last_seen_at);
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      aggregate_kind TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      aggregate_seq INTEGER NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 0,
      topic TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX ux_events_agg_seq ON events (aggregate_kind, aggregate_id, epoch, aggregate_seq);
    CREATE TABLE mutation_receipts (
      idempotency_key TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state = 'done'),
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX idx_receipts_created ON mutation_receipts (created_at);
    CREATE TABLE audit_log (
      id TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      subject_kind TEXT,
      subject_id TEXT,
      detail_json TEXT,
      session_id TEXT
    ) STRICT;
    CREATE INDEX idx_audit_at ON audit_log (at DESC);
    CREATE INDEX idx_audit_action ON audit_log (action, at DESC);
  `,
  down: `
    DROP TABLE audit_log;
    DROP TABLE mutation_receipts;
    DROP TABLE events;
    DROP TABLE sessions;
    DROP TABLE auth_secrets;
    DROP TABLE settings_group_meta;
    DROP TABLE settings;
  `,
};
