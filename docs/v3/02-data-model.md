# 02 数据模型与迁移

## 数据位置

单文件 SQLite：`AGKER_HOME/data/agker.db`（WAL 会额外生成 `-wal`/`-shm`，备份必须一起拷）。
数据库文件、WAL、日志、npm 全局目录都在 `AGKER_HOME` 内，**一律不入库**。

## 连接参数（`src/server/db/database.ts`）

| PRAGMA | 值 | 原因 |
|---|---|---|
| `journal_mode` | `WAL` | 读写不互斥；单进程内的读不阻塞写 |
| `busy_timeout` | `5000` | 避免瞬时锁竞争直接抛 `database is locked` |
| `foreign_keys` | `ON` | SQLite 默认不校验外键，必须每连接开启 |
| `synchronous` | `NORMAL` | WAL 下推荐值：崩溃最多丢最后一个事务，不损坏库 |

建表一律 `STRICT`：列类型错误在写入阶段就报错，而不是静默存成另一个类型。

## 事务边界

- **写事务用 `BEGIN IMMEDIATE`**（`db.immediate(fn)`）：先拿写锁，避免「读→升级写」死锁。
- **只读事务用 `BEGIN DEFERRED`**（`db.deferred(fn)`）。
- 嵌套调用自动改用 `SAVEPOINT agker_sp_N`：内层失败只回滚内层，外层继续。
- 事务内不要做网络/文件 IO（会把写锁持有时间拉到不可控）。
- 一个 HTTP 请求最多一个写事务；跨多个业务对象的一次性变更放在同一事务里，保证「全成或全不成」。

## 迁移接口（`src/server/db/migrations.ts`）

```ts
// 新增迁移：src/server/db/migrations/NNN_name.ts
export const myMigration: Migration = {
  id: '002_settings',            // 稳定 id，发布后不得修改（参与 checksum）
  description: '设置表',
  up: `CREATE TABLE ... STRICT;`,
  down: `DROP TABLE ...;`,       // 必须真实可执行，禁止空实现
};
// 登记：src/server/db/migrations/index.ts 末尾追加
export const MIGRATIONS = [init, myMigration];
```

规则（`migrate()` 强制）：

1. 版本 = 数组下标 + 1，单调递增、**永不复用**；新迁移只能追加到末尾。
2. 一个迁移 = 一个 `BEGIN IMMEDIATE` 事务 + 一行 `schema_migrations` 记录 + 同步 `PRAGMA user_version`。
   任何一步失败整体回滚，不会停在「一半新一半旧」。
3. 已应用迁移的 `id` 与 `checksum` 会被校验：改动历史迁移的 SQL 立刻报 `AGKER_DB_MIGRATION_FAILED`。
4. 数据库版本高于代码已知迁移 → `AGKER_DB_SCHEMA_AHEAD`，拒绝启动（禁止降级写库），提示用匹配版本或恢复备份。
5. `rollback(db, steps)` 按倒序执行 `down` 并删除记录，同样在事务里；`steps` 大于已应用数时回滚到 0。

运维命令（在仓库根）：

```bash
node scripts/smoke-db-paths.mjs     # 迁移前进/回滚/再前进 + 路径保护冒烟
```

## 表清单

| 表 | 迁移 | 状态 | 说明 |
|---|---|---|---|
| `schema_migrations` | 迁移器自建 | 已实现 | version / id / description / checksum / applied_at |
| `app_meta` | `001_init` | 已实现 | 键值：首启标记、维护信息（`schema_owner`、`first_run_completed`） |
| 设置（模型服务商 / 路由 / 模板 / 技能 / MCP / 权限 / 外观） | 待交付（设置模块） | 未实现 | 密钥列必须加密存储，永不回显 |
| 会话 / 消息 / 任务 / 团队 / 工作 / 事件 | 待交付（服务端与团队模块） | 未实现 | 会话消息以服务端事件为准 |

> 基座**故意不预埋**业务表：字段未定型的表一旦进迁移就再也改不了（只能靠新迁移补丁）。
> 各模块按上面的接口自己加迁移，并在本表登记。

## 备份与恢复

- 升级前 `cmd/upgrade_init` 会在 `AGKER_HOME/upgrade-backups/pre-upgrade-XXX/` 留一份
  `agker.db` + `-wal` + `-shm` + `port` 的一致快照（先停应用再拷）。
- 恢复：停应用 → 用快照覆盖 `agker.db*` → 启动。**不自动回滚 schema**，避免把新数据写进旧表结构。
- `PRAGMA optimize` 在每次关库时执行，刷新统计信息供查询计划使用。
