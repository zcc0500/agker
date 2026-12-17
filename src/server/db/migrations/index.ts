import { init } from './001_init.js';
import { settings } from './002_settings.js';
import { modelsTemplates } from './003_models_templates.js';
import { conversations } from './007_conversations.js';
import { eventsOutbox } from './008_events_outbox.js';
import { tasks } from './009_tasks.js';
import { squads } from './010_squads.js';
import { capabilitiesWorkspace } from './011_capabilities_workspace.js';
import type { Migration } from './types.js';

/**
 * 迁移登记表：顺序即版本（下标 + 1）。
 * 新增迁移 = 新建 `NNN_name.ts` + 在数组末尾追加。永远不要插入到中间，也不要删除已发布项。
 */
export const MIGRATIONS: readonly Migration[] = [init, settings, modelsTemplates, conversations, eventsOutbox, tasks, squads, capabilitiesWorkspace];

export type { Migration };
