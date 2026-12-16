# 03 AGKER_HOME 与路径越界保护

## 接口（`src/shared/paths.ts`）

```ts
resolveAgkerHome(env?, platform?) -> { home, source: 'env' | 'default' }
defaultHome(platform?, env?)      -> string
resolveWithin(root, relativePath, platform?) -> string   // 越界抛 AgkerError
assertWithin(root, absolutePath, platform?)  -> string
isWithin(root, candidate, platform?)         -> boolean
```

## 判定规则

`resolveWithin` 拒绝（并给出稳定错误码 + 下一步提示）：

| 输入 | 错误码 | 说明 |
|---|---|---|
| `/etc/passwd`、`\\server\share` | `AGKER_PATH_ESCAPE` | 绝对路径 / UNC |
| `../x`、`a/../../b`、`a\..\..\b` | `AGKER_PATH_ESCAPE` | 目录穿越（两种分隔符都算） |
| `C:windows`、`file.txt:stream`（Windows） | `AGKER_PATH_ESCAPE` | 盘符相对路径与 NTFS 数据流 |
| `dir./x`、`dir /x`（Windows） | `AGKER_PATH_INVALID` | 结尾点/空格：Windows 会静默裁掉，校验路径与实际打开路径不一致 |
| 含 NUL 或控制字符 | `AGKER_PATH_INVALID` | |
| 符号链接跳出根目录 | `AGKER_PATH_ESCAPE` | 用 `realpath` 复核真实去向 |

实现要点：先拒绝绝对路径与 `..`，再从目标向上找最近的已存在祖先、取其 `realpath`，
还原出真实目标路径后与根的真实路径比较。因此「目标不存在」也能校验（创建新文件的场景），
而「父目录是符号链接、链到根外」照样拒绝。

## 为什么不用字符串前缀

`startsWith` 会被 `/data2` 骗过（`/data` 的子目录判断），Windows 上还受大小写影响。
`isWithin` 按「根 + 分隔符」前缀比较，并在 Windows 上统一小写。

## 调用约定

- 用户输入（URL 路径、工作区相对路径、API 参数）**一律**走 `resolveWithin`。
- 程序内部拼出的绝对路径（日志文件、数据库文件）用 `assertWithin` 复核。
- 拿到返回值后直接 open，不再二次拼接原始输入。
- 静态资源层会先把 URL 的前导 `/` 去掉再交给 `resolveWithin`：
  URL 标准会在进入服务端前归一化 `%2e%2e`，而 `%2f` 编码的穿越只有在「先解码再校验」下才挡得住，
  这两个行为都在测试里固定（`src/server/http/server.test.ts`）。

## 已验证的证据

```bash
node scripts/smoke-db-paths.mjs
#  ✔ 路径：拒绝 ../ 穿越        ✔ 路径：拒绝绝对路径
#  ✔ 路径：符号链接逃逸被 realpath 复核拒绝
#  ✔ AGKER_HOME：相对路径被拒绝  ✔ AGKER_HOME：默认值为 fnOS 应用目录
```
