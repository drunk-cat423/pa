# 本人 QQ 私聊分析登记项目

这是新协调器的只读 Codex 执行方，默认关闭。它适合回答“日报是从哪个文件开始生成的”这类问题。后台只读取维护者登记的 Git 提交和文件，把分析结果送回原私聊。回答的内容和引用需要由使用者核对。

在已开启的实例中，发 `/task 分析 daily 日报在哪天生成？请指出对应的文件。`。接单后会收到短任务号、项目和起始提交。可以继续聊天，报告完成后会送回原私聊。`/task 查询 1` 可查进度，`/task 重领 1 1` 会把之前保存的那一版再发给你。数字以实际回执为准。不认识的项目需要先由维护者登记。这个阶段不支持改文件、推 Git、提 PR 或部署。

## 两边如何登记项目

1. 在项目准备机上选定经过审阅的提交，记录完整的 40 位 Git 提交号，明确允许交给 Codex 的普通 UTF-8 文本文件。只登记允许发送给模型供应商的内容。工作目录里未提交的修改不参与分析。
2. 在只读服务主机上准备本地 Git 仓库。执行账号对仓库只读。项目名使用 1–64 位英文字母、数字、短横线和下划线。服务端项目登记文件是 JSON 数组，每项指定 `name`、本地绝对路径 `repository`、完整提交号 `commit`、文件列表 `files`。示例中的项目名为 `daily`，文件列表可为 `["src/report.ts","README.md"]`。维护者管理此文件，QQ 用户不能提供目录、Git 地址或文件清单。
3. PA 端只配置项目名和对应提交号。例如 `PA_CODEX_READ_PROJECTS={"daily":"<完整提交号>"}`。保持 `PA_TASK_COORDINATOR_ENABLED=true`，并将 `PA_CODEX_READ_SOCKET` 指向新服务 socket。两边登记必须一致。切换登记版本前先处理在途任务并保留原提交，避免已接任务在派发时失去输入。

服务按提交号读取 Git 中明确登记的文件。每个项目可以登记 1–32 个文件，每个文件最多 64 KiB，文件正文合计最多 192 KiB。需要分析的内容不在登记范围时，应由维护者先核对并更新清单。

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

Codex 同时接一项分析，PA 的文字执行方使用自己的名额。PA 断线时会按原执行编号查询，领取保存的结果。执行结果未知时不会自动再启动一次 Codex。只有本地进程已停止或工作方交回可信终态，才释放相应名额；对供应商已产生的费用无法由此推断。

第一次启用后，协调器把资源池及本机 socket 地址保存在原任务库里。暂停新分析时移除 PA 的两项 Codex 配置，保留当前版本的 PA、原地址和执行服务，让已派发的工作仍能被核对。不要直接将改过的库交给 #11 的旧程序；跨版本回退前应停接单、核对在途执行，保留新增记录并按部署文档处理匹配的备份。

## 本地验收

运行 `node scripts/verify-pa-tasks.mjs run CODEX-READ`。离线用例从临时 Git 仓库读取指定提交，通过本机 socket 派发，替换外部 Codex 调用，核对实际收到的文件、并行文字任务和重领次数。此检查不使用真实 QQ、线上项目或计费账号。
