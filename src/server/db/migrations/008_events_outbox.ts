import type { Migration } from './types.js';

export const eventsOutbox: Migration = {
  id: '008_events_outbox',
  description: '事件 outbox 与回执幂等持久化',
  up: `
    CREATE TABLE outbox (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','done','failed')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      last_error TEXT,
      run_after TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX idx_outbox_pending ON outbox(state,run_after);
    CREATE INDEX idx_events_topic ON events(topic,seq);
    CREATE INDEX idx_events_created ON events(created_at);
  `,
  down: `
    DROP INDEX idx_events_created;
    DROP INDEX idx_events_topic;
    DROP INDEX idx_outbox_pending;
    DROP TABLE outbox;
  `,
};
