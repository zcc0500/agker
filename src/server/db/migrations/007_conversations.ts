import type { Migration } from './types.js';

export const conversations: Migration = {
  id: '007_conversations',
  description: '持久化会话、阶段、回合、消息与有界队列',
  up: `
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
      template_id TEXT REFERENCES templates(id) ON DELETE SET NULL,
      project_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch >= 0),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
      created_at TEXT NOT NULL,
      last_activity_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT
    ) STRICT;
    CREATE INDEX idx_conversations_activity ON conversations(deleted_at,last_activity_at DESC);
    CREATE TABLE conversation_stages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL CHECK(epoch >= 0),
      provider_session_id TEXT,
      route_revision INTEGER,
      plan_only INTEGER NOT NULL DEFAULT 0 CHECK(plan_only IN (0,1)),
      exit_code INTEGER,
      rewound_at TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT
    ) STRICT;
    CREATE INDEX idx_stages_conversation ON conversation_stages(conversation_id,started_at);
    CREATE TABLE chat_runs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      stage_id TEXT REFERENCES conversation_stages(id) ON DELETE SET NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','running','stopRequested','stopped','failed','completed')),
      route_revision INTEGER,
      error_code TEXT,
      error_message TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT
    ) STRICT;
    CREATE INDEX idx_runs_conversation ON chat_runs(conversation_id,started_at DESC);
    CREATE INDEX idx_runs_active ON chat_runs(state) WHERE state IN ('running','stopRequested');
    CREATE TABLE chat_items (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      stage_id TEXT REFERENCES conversation_stages(id) ON DELETE SET NULL,
      run_id TEXT REFERENCES chat_runs(id) ON DELETE SET NULL,
      seq INTEGER NOT NULL CHECK(seq > 0),
      epoch INTEGER NOT NULL CHECK(epoch >= 0),
      kind TEXT NOT NULL CHECK(kind IN ('user','assistant','reasoning','tool','approval','question','error','turn','state','todos')),
      state TEXT NOT NULL DEFAULT 'final' CHECK(state IN ('streaming','final','failed','superseded')),
      body_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(conversation_id,seq)
    ) STRICT;
    CREATE INDEX idx_items_conversation ON chat_items(conversation_id,seq);
    CREATE INDEX idx_items_run ON chat_items(run_id);
    CREATE TABLE chat_queue (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('queue','steer')),
      state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','held','sending','sent','cancelled')),
      position INTEGER NOT NULL DEFAULT 0 CHECK(position >= 0),
      delivery_attempt INTEGER NOT NULL DEFAULT 0 CHECK(delivery_attempt >= 0),
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX idx_queue_conversation ON chat_queue(conversation_id,state,position);
  `,
  down: `
    DROP TABLE chat_queue;
    DROP TABLE chat_items;
    DROP TABLE chat_runs;
    DROP TABLE conversation_stages;
    DROP TABLE conversations;
  `,
};
