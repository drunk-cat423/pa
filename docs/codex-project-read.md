# 本人 QQ 私聊分析登记项目

这是新协调器的只读 Codex 执行方，默认关闭。它适合回答“日报是从哪个文件开始生成的”这类问题。后台只读取维护者登记的 Git 提交和文件，把分析结果送回原私聊。回答的内容和引用需要由使用者核对。

在已开启的实例中，发 `/task 分析 daily 日报在哪天生成？请指出对应的文件。`。接单后会收到短任务号、项目和起始提交。可以继续聊天，报告完成后会送回原私聊。`/task 查询 1` 可查进度，`/task 重领 1 1` 会把之前保存的那一版再发给你。数字以实际回执为准。不认识的项目需要先由维护者登记。这个阶段不支持改文件、推 Git、提 PR 或部署。

## 两边如何登记项目

服务支持两种登记方式：**固定提交快照（`snapshot`）** 和 **受控分支只读工作树（`worktree`）**。两者都只读取 Git 提交对象中的受控文本文件；工作目录里未提交或未跟踪的修改永远不参与分析。

### 方式一：固定提交快照（兼容旧配置）

1. 在项目准备机上选定经过审阅的提交，记录完整的 40 位 Git 提交号，明确允许交给 Codex 的普通 UTF-8 文本文件。只登记允许发送给模型供应商的内容。
2. 在只读服务主机上准备本地 Git 仓库。执行账号对仓库只读。项目名使用 1–64 位英文字母、数字、短横线和下划线。服务端项目登记文件是 JSON 数组，每项指定 `name`、本地绝对路径 `repository`、完整提交号 `commit`、文件列表 `files`（默认 `mode: "snapshot"`）。示例中的项目名为 `daily`，文件列表可为 `["src/report.ts","README.md"]`。维护者管理此文件，QQ 用户不能提供目录、Git 地址或文件清单。
3. PA 端只配置项目名和对应提交号。例如 `PA_CODEX_READ_PROJECTS={"daily":"<完整提交号>"}`。保持 `PA_TASK_COORDINATOR_ENABLED=true`，并将 `PA_CODEX_READ_SOCKET` 指向新服务 socket。两边登记必须一致。切换登记版本前先处理在途任务并保留原提交，避免已接任务在派发时失去输入。

快照模式下，服务按提交号读取 Git 中明确登记的 1–32 个文件，单个文件最多 64 KiB，文件正文合计最多 192 KiB。

### 方式二：动态分支与隔离只读工作树（`worktree`）

当项目需要跟随主分支（如 `main`）最新已提交状态、又不想每次手动更新 40 位提交号时，可在服务端登记 `branch`：

- 服务端字段：`name`、`repository`、`branch`（安全分支名，禁止 `..`、`//`、`@{`、`.lock` 或 `/` 结尾），可选 `mode`（默认为 `"worktree"`；若显式设为 `"snapshot"` 则仍须提供 `files`）、可选 `files`、可选路径前缀白名单 `allowedPaths`、数量上限 `maxFiles`（`1..512`，默认 `256`）和总字节上限 `maxTotalBytes`（`1024..8388608`，默认 `4 MiB`）。`commit` 与 `branch` 二选一，不能同时配置。
- PA 端 `PA_CODEX_READ_PROJECTS` 支持三种引用格式：40 位小写提交号、`"branch:<分支名>"` 或 `"*"`（由服务端解析到该项目的受控分支尖端）。例如 `PA_CODEX_READ_PROJECTS={"daily":"branch:main"}` 或 `{"daily":"*"}`。
- 接单冻结：服务端在 `POST /attempts` 收到请求时立即通过 `git rev-parse --verify refs/heads/<branch>^{commit}` 解析并冻结当前提交 `resolvedCommit` 存入 `attempts.resolved_commit`，并在 `202`/`GET /attempts/:key` 返回；后续分支推进不影响该笔已接任务的重放与核对，协调器会在任务摘要和 `result.md` 中写明实际冻结的提交号。
- 隔离物化与敏感文件过滤：执行时使用 `git ls-tree -r -z` 枚举已提交的普通文件（`100644`/`100755`），自动跳过符号链接（`120000`）、子模块（`160000`）、二进制/含 NUL/非 UTF-8 文件、单文件超过 256 KiB 的文件，以及 `.env*`、`*secret*`、`*credential*`、`id_rsa*`、`id_ed25519*`、`auth.json`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`*.sqlite*`、`*.db` 等敏感文件。仅将干净的文本文件写入不含 `.git` 的临时只读目录（POSIX 下文件 `0400`、目录 `0500`），通过 `--cd` 交给 Codex 只读沙盒读取，结束后恢复写权限并彻底清理。
- 服务端提供 `GET /projects` 返回 `{ projects: [{ name, mode, commit?, branch? }] }`，绝不暴露宿主机 `repository` 路径。

## 独立进程

模板为 `scripts/deployment/pa-codex-read.service`。它使用专用账号 `pa-codex-read`。受控组 `pa-codex-read-client` 只允许该服务和运行 PA 的服务账号连接 socket。主服务如需加入该组，使用 systemd 补充组配置。把服务端项目清单和环境文件交给维护者管理；账号仅需读取项目仓库，不应持有仓库推送、发布、QQ 或 PA 模型凭据。

worker 的环境文件为 `/etc/pa-codex-read.env`。位置示例如下，实际二进制、项目路径和账号需先独立验收。

```dotenv
PA_CODEX_READ_SOCKET=/run/pa-codex-read/worker.sock
PA_CODEX_READ_STATE_DIR=/var/lib/pa-codex-read/state
PA_CODEX_READ_PROJECTS_FILE=/etc/pa-codex-read/projects.json
PA_CODEX_READ_BIN=/opt/codex-read/bin/codex
PA_CODEX_READ_HOME=/var/lib/pa-codex-read/auth
```

应在 Linux 上运行；本次核对的官方命令行为 Codex CLI 0.172.0。Codex 从空的临时工作目录启动，接收准许文件的正文，不在实际仓库里运行。使用专用 Codex 登录目录，模型调用可能计费。同一执行编号不会重新启动 CLI；供应商请求和计费请以实际回执为准。旧 Codex 历史服务、旧发布器和新执行方使用不同的 socket、账号和目录。启动新服务不需要重新启用旧服务。

## 中断和回退

默认全局和每位发起人各有两个执行名额，其中 Codex 最多占一个。另一项文字任务在仍有全局余量时可运行；如果两个名额都在使用，新任务排队。

PA 断线后按原执行编号核对。过了核对期限，原任务会以“结果未确认”结案。此时若旧 CLI 仍在运行，继续保留对应名额。只读服务确认本地执行已停止后，PA 会在随后的核对中释放名额，原结论保留；后续任务可以开工。重启或释放名额不会重新启动旧任务，供应商是否已经计费需另行核对。

运行时使用 Linux procfs、/bin/sh 和 GNU /usr/bin/timeout。工作方先把本次 Linux 启动标识、PID 命名空间和进程组写进自己的数据库，再允许启动配置好的 Codex CLI。即使服务进程意外退出，旧调用仍有自己的时限。在同一主机、同一 PID 命名空间内重新启动服务，可以按原编号确认进程组是否还在运行。状态目录应由该主机上的专用服务独占，不得跨机器共享。无法证明停止时保留名额，避免把仍在工作的进程算成空闲。

旧试验版遗留的未知记录可能没有进程组凭据。在原主机上用本版首次核对后，会保存当前系统启动标识；若此后主机经过正常维护重启，再次核对即可确认旧本地进程已结束。不要手工清空任务表、改写结果或把系统重启当作重跑授权。

生产服务使用独立的 systemd 账号和 RuntimeDirectory。遇到服务被强制结束，重启后如发现 socket 路径残留，只有路径仍指向本实例上次登记的 socket、目录仅由该账号控制，且连接确认被拒绝时才回收。若端点归属不符或仍有监听者，服务会拒绝占用。此时先查服务、进程和 socket 归属，保留任务库。

第一次启用后，协调器把资源池及本机 socket 地址保存在原任务库里。暂停新分析时移除 PA 的两项 Codex 配置，保留当前版本的 PA、原地址和执行服务，让已派发的工作仍能被核对。不要直接将改过的库交给 #11 的旧程序；跨版本回退前应停接单、核对在途执行，保留新增记录并按部署文档处理匹配的备份。

## 本地验收

运行 `node scripts/verify-pa-tasks.mjs run CODEX-READ`。离线用例从临时 Git 仓库读取指定提交，通过本机 socket 派发，替换外部 Codex 调用，核对实际收到的文件、并行文字任务和重领次数。此检查不使用真实 QQ、线上项目或计费账号。
