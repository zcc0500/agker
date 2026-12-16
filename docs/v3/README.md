# Agker v3 设计与契约（初稿）

v3 是从零重写的实现：Node.js 22 + TypeScript 全栈，产物是 fnOS FPK。本目录只记录**已经落到代码里的约定**，
未实现的部分明确标注为「待交付」，不把计划写成现状。

| 文档 | 内容 | 归属 |
|---|---|---|
| [01-architecture.md](01-architecture.md) | 运行形态、目录约定、环境变量、启动/关闭顺序 | 基座（数据与打包） |
| [02-data-model.md](02-data-model.md) | `AGKER_HOME` 数据布局、迁移与事务规则、表清单 | 基座（数据与打包） |
| [03-paths-and-home.md](03-paths-and-home.md) | 路径越界保护的接口与判定规则 | 基座（数据与打包） |
| [04-packaging-fpk.md](04-packaging-fpk.md) | FPK 结构、内置 Node 22、npm/npx shim、包检查、生命周期 | 基座（数据与打包） |
| [05-ci.md](05-ci.md) | 门禁顺序、固定依赖、fail-closed 与 e2e 接入点 | 基座（数据与打包） |
| [../v3-known-limitations.md](../v3-known-limitations.md) | 当前已知限制（随交付更新） | 全员 |

## 本目录尚缺（由对应模块补）

- RPC / 事件契约（HTTP 路由表 + WS 帧 + 设置保存回读语义）：服务端模块。
- 设置中心的页面清单与线框要点：前端模块。
- 验收用例矩阵（首启 / 会话 / 任务 / 团队 / 打包）：测试验收模块。

上面三项在补之前不要在本目录写「已完成」。
