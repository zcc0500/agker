# v2 FPK CI 构建说明

本轮将已有 Linux 门禁与 Debian 12 FPK 构建入口收口为可复核的 CI 工作流。工作流仅在指定任务分支 push 或手动触发；不安装 NAS、不签名、不发布 Release、不读 secrets。既有 FPK 不覆盖、不重建。

## 工作流及脚本

- .github/workflows/agker-v2-fpk.yml：严格顺序为 syntax → gates → fpk。syntax 使用固定摘要的 actionlint 及 bash -n；gates 运行 cargo build、scripts/verify.sh、Unix 取消测试和 Chromium/UI 回归；任一依赖失败则不进入 FPK job。
- scripts/check-ci-syntax.sh：用 actionlint 校验 workflow YAML、Actions 表达式及结构；用 bash -n 检查门禁脚本、打包脚本和包内生命周期脚本。
- scripts/ci-fpk-debian12.sh：在 Debian 12 容器中校验 pin 后才下载依赖；执行未签名打包、包结构检查、隔离生命周期测试及 GLIBC 2.36 上限检查。build/check 失败时不上传正常 FPK artifact；仅保留失败日志。

### 固定依赖

| 依赖 | 固定值 |
| --- | --- |
| Rust | 1.100.1；Cargo 使用 Cargo.lock 与 --locked |
| Node（测试与 FPK 内置运行时） | 22.24.0 |
| Node linux-x64 tar.xz SHA256 | d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2，匹配 Node 官方 SHASUMS256.txt |
| Playwright | 1.65.2 |
| fnpack | 1.3.3，固定下载地址 https://static2.fnnas.com/fnpack/fnpack-1.3.3-linux-amd64 |
| fnpack SHA256 | 1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e |
| actionlint | 1.7.7；release checksum：023070a287cd8cccd71515fedc843f1985bf96c436b7effaecce67290e7e0757 |
| FPK 版本 | 0.1.11-2（未签名测试包） |

fnpack 官方固定 URL 可下载，但本轮未找到独立官方 checksum 文件（同目录常见 .sha256/.sha256sum/SHA256SUMS 路径返回 404）。因此不把下载旁的同源 sidecar 当独立认证；SHA256 由本机独立 Node TLS 客户端对该固定 URL 的完整下载字节计算（4,960,440 bytes），并与已有仓库 pin 比对一致。CI 仍从该固定 HTTPS URL 下载并对字节逐次 SHA256 校验。若官方文件日后改变，CI fail closed，需先经独立可信渠道复核并显式更新 pin。

### 复现

在 Linux/Bash、具备 Docker 的仓库根目录：


语法检查（actionlint 1.7.7 在 PATH 上）：`bash scripts/check-ci-syntax.sh`

FPK 构建（只在没有旧包的隔离 checkout 中执行）：

```bash
docker run --rm -v "$PWD":/work -w /work \
  -e PKG_VERSION=0.1.11-2 -e AGKER_RUST_TOOLCHAIN=1.100.1 \
  -e FNPACK_VERSION=1.3.3 \
  -e FNPACK_SHA256=1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e \
  -e NODE_RUNTIME_VERSION=22.24.0 \
  -e NODE_RUNTIME_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2 \
  debian:12 bash /work/scripts/ci-fpk-debian12.sh
```

预期输出：deliver/agker-0.1.11-2-x86.fpk 及 .sha256；另生成 ci-artifacts/fpk-identity.txt。构建解压 lifecycle 不连接 NAS。

## 既有产物与 CI 证据（只作旧基线，不代表本轮）

- 旧 run：49574444750，URL https://github.com/zcc0500/agker/actions/runs/49574444750，head commit b0b53cf13ab58528a823a3e0d1891f1386ccbdcf；API 显示 Linux gates 和 FPK 两 job 全部 success。该 run 没有新加的 syntax job，不能替代新 workflow 运行。
- 旧 artifact：agker-v2-fpk-49574444750，FPK 52,885,385 bytes，SHA256 c088a5011e35a8bf3f805879ce10c414242fb253ce312c9732bbf40743df65f8。原工作区 deliver/ 中已有文件与上述大小/哈希吻合；本轮不覆盖它。
- 仅在本轮提交对应 Actions 运行完成后，才能报告本轮 workflow 全绿与新 artifact。

## 本轮已检查 / 尚未验证

- fnpack：本机 Node TLS 下载固定官方 URL，字节长度和 SHA256 与上述值一致。官方独立 checksum 来源未找到；采用对官方下载字节计算摘要、固定到 CI 的透明策略。
- Node 运行时摘要与 Node 官方 https://nodejs.org/dist/v22.24.0/SHASUMS256.txt 匹配。
- 旧 run job/step 状态、head commit 与 artifacts 通过 GitHub Actions API 核对。
- 本地用 actionlint 1.7.7 及独立 YAML 1.2 parser 解析工作流；16 个 Bash 文件及 16 个内联 run 块通过 bash -n，两个摘要各自缺失和格式错误的 4 个用例均在联网前失败。
- fnOS 真机安装、升级、回滚及真实供应商 Agent 不在本轮范围。

## 来源

- fnpack 固定 URL：https://static2.fnnas.com/fnpack/fnpack-1.3.3-linux-amd64
- Node 官方校验清单：https://nodejs.org/dist/v22.24.0/SHASUMS256.txt
- actionlint 发布页：https://github.com/rhysd/actionlint/releases/tag/v1.7.7
- 旧 run：https://github.com/zcc0500/agker/actions/runs/49574444750
