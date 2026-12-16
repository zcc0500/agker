# v3 前端切片

构建：仓库根目录 `npm run build:web`（独立 strict TypeScript 检查 → Vite）。产物 `web/dist` 为生成文件，不提交。

静态部署必须设置 `AGKER_PUBLIC` 为 `web/dist` 的绝对路径；前端通过同源 `/api/rpc` 与 `/ws` 连接服务端，不在 Vite dev server 上假装具备后端。启动及验证记录见 `docs/v3/frontend-slice-validation.md`。

## 依赖与来源

均由 npm 锁文件固定版本，不通过 CDN 下载字体或脚本，不复制竞品组件。

- React / React DOM 18.3.1：MIT，https://github.com/facebook/react
- Vite 6.4.1 / @vitejs/plugin-react 4.7.0：MIT，https://github.com/vitejs/vite
- Playwright 1.66.0（仅测试）：Apache-2.0，https://github.com/microsoft/playwright
- React TypeScript 类型（仅构建）：MIT，https://github.com/DefinitelyTyped/DefinitelyTyped

发布时保留各包的版权/许可；Vite 生产 JS 保留上游许可注释。仓库整体许可仍为 AGPL-3.0-or-later。

## 当前限制

Markdown 只支持安全的加粗、内联代码、代码块与复制，不解析 HTML，不承诺完整 CommonMark。界面中文；其他语言未实现，不提供虚假的 English 选项。外观设置只在保存/读取后应用；字号只作用于消息阅读区。

模板保存/绑定、路由元数据与 CLI 真实执行能力是不同层次；本切片不改服务端上下文传递逻辑。Windows `.cmd` CLI 的启动参数边界已由 `src/server/chat/runtime.test.ts` 与双版本真实服务端 E2E 验证（详见 `docs/v3/frontend-slice-validation.md`），但这只证明本机 loopback 假 Agent 切片。
