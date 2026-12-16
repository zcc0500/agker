import { init } from './001_init.js';
import { settings } from './002_settings.js';
import { modelsTemplates } from './003_models_templates.js';
import type { Migration } from './types.js';

/**
 * 迁移登记表：顺序即版本（下标 + 1）。
 * 新增迁移 = 新建 `NNN_name.ts` + 在数组末尾追加。永远不要插入到中间，也不要删除已发布项。
 */
export const MIGRATIONS: readonly Migration[] = [init, settings, modelsTemplates];

export type { Migration };
