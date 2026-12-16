---
name: verify-pa
description: >-
  为 PA (Headless TypeScript/Node.js Personal Assistant) 提供端到端离线验证：编译
  dist/、检查构建新鲜度与隔离运行目录，并通过本地 HTTP SSE Mock 与独立临时 SQLite
  驱动核心聊天思考与输出、记忆调度与周期压缩、发布切换与自动回滚及 Repo Harness
  范围选择，留存可审计证据。适用于修改核心运行时、记忆调度、发布脚本或执行冷启动验收时。
---

# Verify PA

本技能面向任意独立 Agent 或开发者冷启动执行，不依赖 `swarm`、真实 `.env`、QQ 凭证、真实模型端点、线上数据库或 SSH 主机。所有副作用均隔离在用户分配的临时目录 `RUN_DIR` 中，且清理阶段保留 `RUN_DIR/artifacts/` 证据供复查。

> 完整特性地图与各条路径的输入/观测标准见 [features/README.md](features/README.md)。

## Launch

PA 是无后台常驻守护进程的 TypeScript/Node.js Headless 应用与运维脚本集合。每次验证前先在仓库根目录完成一次编译，并分配本次验证独占的临时目录 `RUN_DIR`（勿依赖易变的 shell `$$` 或静态 `/tmp/pa` 路径，也不要把 `RUN_DIR` 建在仓库目录内）：

**Windows PowerShell 5.1:**

```powershell
npm run build
$RUN_DIR = Join-Path ([System.IO.Path]::GetTempPath()) ("verify-pa-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $RUN_DIR | Out-Null
Write-Output "RUN_DIR=$RUN_DIR"
```

**Linux / macOS Bash:**

```bash
npm run build
RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/verify-pa-XXXXXX")"
echo "RUN_DIR=$RUN_DIR"
```

- 每次驱动 `chat-thinking-and-output` 时，脚本会在 `127.0.0.1:0`（临时随机端口）启动本地 HTTP SSE Mock 服务，待该特性验证结束后立即关闭，不会残留常驻进程或占用的端口。
- 所有 SQLite 数据库、临时工作目录均写入 `"$RUN_DIR/data"`，不读取仓库 `.env` 或 `.local/`。

## Doctor

在驱动任何特性前，先执行一次预检，确认 Node.js `>=24.15.0`、`dist/` 存在且相对 `src/` 不过期、工作区为 PA 仓库根目录，以及 `RUN_DIR` 位于仓库外且可隔离写入：

**PowerShell:**

```powershell
node .agents/skills/verify-pa/scripts/verify-pa.mjs doctor --run-dir "$RUN_DIR"
```

**Bash:**

```bash
node .agents/skills/verify-pa/scripts/verify-pa.mjs doctor --run-dir "$RUN_DIR"
```

退出码为 `0` 且输出 `"ok": true` 后再进入 Drive；若提示 `dist/` 过期或缺失，先回到 Launch 重新执行 `npm run build`。

## Drive

在仓库根目录执行全部特性或单个特性（命令字面执行，不注入真实密钥）：

**驱动全部 4 个映射特性：**

```powershell
node .agents/skills/verify-pa/scripts/verify-pa.mjs drive all --run-dir "$RUN_DIR"
```

**按特性单独驱动：**

```powershell
node .agents/skills/verify-pa/scripts/verify-pa.mjs drive chat-thinking-and-output --run-dir "$RUN_DIR"
node .agents/skills/verify-pa/scripts/verify-pa.mjs drive memory-schedule-and-compaction --run-dir "$RUN_DIR"
node .agents/skills/verify-pa/scripts/verify-pa.mjs drive deploy-switch-and-rollback --run-dir "$RUN_DIR"
node .agents/skills/verify-pa/scripts/verify-pa.mjs drive repo-harness-check --run-dir "$RUN_DIR"
```

验证覆盖路径与第二视角：

1. `chat-thinking-and-output`：导入编译产物 `dist/runtime.js`、`dist/conversation.js`、`dist/config.js`，连接 `127.0.0.1:0` 本地 SSE Mock 与 `$RUN_DIR/data` 独立 SQLite，核对真实 HTTP wire payload（无 `max_tokens`/`max_completion_tokens`、无硬上限提示、工具续轮保留 `reasoning_content`、`length` 空正文抛出 `RequestError`、历史 `sentAt`/`time_gap` 与前缀字节严格不可变），并以只读 `DatabaseSync(..., { readOnly: true })` 第二视角复核落库消息与投递状态。
2. `memory-schedule-and-compaction`：导入 `dist/store.js`、`dist/memory-work.js`、`dist/memory-wire.js`、`dist/config.js`，驱动 `$RUN_DIR/data` 独立 SQLite，核对 30 条消息与单条 `>200` 字长消息门槛、pending 触发 10m `idle`、4 小时 `interval` 兜底、7 天周期压缩与 `8000` 字预算、`PA_MEMORY_COMPRESSION_INTERVAL_DAYS > 365` 拒绝校验，并以只读 SQLite 第二视角复核 `auto_memory_jobs`、`conversation_context_state` 与 `person_profile_pending`。
3. `deploy-switch-and-rollback`：直接导入 `scripts/ops/deploy-release.mjs` 的 `buildRemoteSwitchScript` 与 `executeSwitchAndVerify`，在零 SSH/零网络受控回调下验证排除 `"QQ Gateway READY"`、缺失 staged dir 退 `exit 3` 不误回滚、就绪等待超时（`pa_service_did_not_become_ready`）与 `sync-and-check` 失败均触发 `runRollback`。
4. `repo-harness-check`：通过子进程运行 `node scripts/repo-check.mjs --changed src/runtime.ts src/memory-schedule.ts scripts/ops/deploy-release.mjs --json`，核对退出码与选中的 scope/测试清单。

## Evidence

每次执行后，所有证据落盘至 `$RUN_DIR/artifacts/`，包括：

- `$RUN_DIR/artifacts/doctor.json`：Node 版本、仓库状态、源码与 `dist/` 时间戳校验、`RUN_DIR` 隔离写入探测结果。
- `$RUN_DIR/artifacts/chat-thinking-and-output.json`：真实发出的 wire 请求脱敏载荷、SSE mock 响应、异常类型/消息、`historyRaw` 前缀比对结果、只读 SQLite 快照。
- `$RUN_DIR/artifacts/memory-schedule-and-compaction.json`：各阶段阈值/调度判定、任务保留与提交记录、配置边界拒绝错误、只读 SQLite 行快照。
- `$RUN_DIR/artifacts/deploy-switch-and-rollback.json`：生成的远端切换脚本关键片段及 4 组开关/回滚场景回调追踪。
- `$RUN_DIR/artifacts/repo-harness-check.json`：实际执行命令、`cwd`、退出码、`stdout`/`stderr` 与命中清单断言结果。
- `$RUN_DIR/artifacts/summary.json`：`drive` 汇总结果与通过状态。

**证明标准与边界：**

- 必须通过真实编译产物 `dist/` 与真实 `scripts/` 入口驱动，不绕过公共接口篡改内部状态。
- 数据库副作用必须经过只读 `DatabaseSync(..., { readOnly: true })` 第二视角复查。
- 真实线上 QQ Gateway、真实百炼/DeepSeek API 响应语义及生产 SSH `systemd` 目标不在离线验证覆盖范围内；如未授权执行真实目标联调，这些边界应如实记录为未验证项。

## Cleanup

无论验证成功或中途失败，每次运行结束后都必须执行清理，删除 `$RUN_DIR/data`、`$RUN_DIR/tmp` 等临时运行时状态（若存在记录的子进程 PID 仅精确结束这些 PID，严禁使用 `pkill`、`killall` 或盲扫端口），同时**完整保留 `$RUN_DIR/artifacts/`** 供复查：

**PowerShell:**

```powershell
node .agents/skills/verify-pa/scripts/verify-pa.mjs cleanup --run-dir "$RUN_DIR"
Get-ChildItem (Join-Path $RUN_DIR "artifacts")
```

**Bash:**

```bash
node .agents/skills/verify-pa/scripts/verify-pa.mjs cleanup --run-dir "$RUN_DIR"
ls -la "$RUN_DIR/artifacts"
```

## Helpers

脚本位置：`.agents/skills/verify-pa/scripts/verify-pa.mjs`（纯 Node.js ESM，Windows / Linux 通用）。

| 命令 | 说明 |
|---|---|
| `node .agents/skills/verify-pa/scripts/verify-pa.mjs --help` | 输出全部子命令、可用特性名与参数说明 |
| `node .agents/skills/verify-pa/scripts/verify-pa.mjs doctor --run-dir <dir>` | 检查 Node `>=24.15.0`、`dist/` 存在且不落后于 `src/`、`RUN_DIR` 隔离可写，并写入 `artifacts/doctor.json` |
| `node .agents/skills/verify-pa/scripts/verify-pa.mjs drive <all\|feature> --run-dir <dir>` | 驱动全部或指定特性，输出 JSON 报告并在 `$RUN_DIR/artifacts/` 留存证据 |
| `node .agents/skills/verify-pa/scripts/verify-pa.mjs cleanup --run-dir <dir>` | 清理 `$RUN_DIR/data`、`$RUN_DIR/tmp` 及 `$RUN_DIR/pids.json` 记录的子进程，保留 `$RUN_DIR/artifacts/` |

支持可选参数 `--json`（使 stdout 仅输出结构化 JSON，便于脚本解析）。
