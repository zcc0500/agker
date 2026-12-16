import type { Migration } from './types.js';

/**
 * 001_init：v3 基座表。
 *
 * 只放「基座自己要用」的表：首启标记、维护信息。业务表（设置/模型服务商/会话/任务/团队/工作区）
 * 由各领域在后续迁移里新增，不在基座迁移里预埋，避免基座绑定未定型的业务字段。
 */
export const init: Migration = {
  id: '001_init',
  description: '基座表：app_meta（首启与维护信息）',
  up: `
    CREATE TABLE app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    INSERT INTO app_meta (key, value, updated_at)
    VALUES ('schema_owner', 'agker-v3', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  `,
  down: `
    DROP TABLE app_meta;
  `,
};
