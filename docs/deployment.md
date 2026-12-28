# Linux QQ 服务部署

PA 使用 Node.js 24.15.0、Pi SDK 和本地 SQLite，不需要 MySQL、Web 端口或 Nginx 代理。当前与 personal-page 共用 Ubuntu 24.04 服务器，博客及 Waline 保持原服务；PA 使用独立 Node，不能替换 Waline 的 Node 22。

| 项目 | 路径 |
|---|---|
| PA 发布代码 | `/opt/pa/releases/<git-sha>` |
| 生效代码 | `/opt/pa/current`，指向发布目录 |
| Node | `/opt/node-v24.15.0/bin/node` |
| 私有配置 | `/etc/pa/pa.env`，root 所有、600 |
| 数据与 Pi JSONL | `/var/lib/pa`，pa 用户所有、700 |
| 服务 | `pa.service`，模板见 `scripts/deployment/pa.service` |

代码、配置和数据分开。systemd 以 `pa` 用户运行，通过 EnvironmentFile 注入配置；`PA_DATA_DIR=/var/lib/pa`。服务只发起 QQ/模型 HTTPS 和 QQ WSS 出站，不需要新增安全组入站端口。保留本机已验证的机器人凭证、群白名单和模型预算；Topic当前仅使用关键词检索，不再读取Embedding配置，旧向量数据保留。

## 首次发布与数据迁移

GitHub Actions 交付包的领取、提交号与校验和核对见[CI 与持续交付](ci-cd.md)。

发布包由已提交的 Git 版本生成，不包含 `.env`、`.local` 或 node_modules。在发布目录使用固定 lockfile 执行 `npm ci`、`npm run check` 和 `npm run build`；Node 下载包校验官方 SHA-256。服务器测试用 `node --test --test-concurrency=2 test/*.test.mjs`，不加载生产 `.env`，不请求真实模型。

先准备并验证代码，再正常停止本机 QQ 服务，防止两台机器同时连接同一机器人。停机后备份并复制整个 PA_DATA_DIR，包含 SQLite 和所有会话的 Pi JSONL；不能只迁移数据库。迁移副本中的 `conversations.pi_session_file` 从 Windows 路径改为 `/var/lib/pa/<原会话哈希>/session.jsonl`，原会话 ID、消息和 Pi entry ID 不变。保留迁移前副本，核对数据库完整性、外键和每个有关联消息的会话文件。

安装服务单元后：

```bash
systemd-analyze verify /etc/systemd/system/pa.service
systemctl daemon-reload
systemctl enable --now pa.service
systemctl status pa.service --no-pager
journalctl -u pa.service -n 30 --no-pager
```

`ready_waiting_for_mention` 表示 QQ Gateway 已就绪，不证明真实模型回答和记忆提取质量；在测试群实际 @ 机器人验证。状态文件是 `/var/lib/pa/qq-service/status.json`。服务重启会重置每次启动的聊天和后台调用计数，持久任务及整理水位保留。

服务以 `Restart=on-failure` 有限重启，SIGTERM 会正常关闭后台任务及会话。异常结束后，启动前脚本只移除已证实进程不存在的服务/会话锁；活动进程、无效锁或不明路径会阻止启动，不能跳过这些检查。V8 堆限制256 MB，systemd MemoryHigh384 MB、MemoryMax512 MB；这些是资源限制，不代表实测常驻用量。

## 旧 Codex 委派退役

新版 QQ 入口不再向旧 Codex 执行器派单或确认发布。需要保留旧任务查询时，继续运行只读历史服务，沿用原 owner、状态目录和 socket。现行文字协调器及其数字任务号独立工作。

升级前先检查旧执行器的 tasks.json、旧投递记录、发布器 releases.json、对应 deploy.json 和发布门禁。已在运行或处于切换中的项应先核对实际进程、当前生效版本与备份；不明状态保留原证据，不能标记为成功或再派一次。停用前避免产生新的旧请求。

旧执行器使用 /opt/pa/current 中的代码，更换代码后还要重新启动相应独立进程才能加载只读实现。旧发布器安装在 /opt/pa/maintenance/publisher；仅切换 PA 主服务不会更新它。维护窗口中单独停用旧发布服务，或更新其安装的 pa-publisher.mjs、publish.sh、publish-release.mjs 及 service 模板，再核对实际运行版本。需要只读历史时保留原账本、快照、工作目录与 socket 权限。无需为历史查询提供部署密钥或 Codex 订阅。

部署新版本仍使用 CI 发布包、storage 锁、停机备份、就绪检查与既有回退流程。QQ 发布门禁和收件箱继续保护维护期间的入站消息。

### 独立进程与手动门禁

在同一次维护中更换这些组件时，先核实旧作业已经结束、没有待处理的旧发布，再停止旧发布器，然后停止旧执行器。只切换 `/opt/pa/current` 不会改变已经运行的进程。需要历史查询时，先更新独立安装文件和 unit，再加载新 unit、启动只读历史服务，最后核对实际进程与 socket。已经停用的独立服务可以继续保持停用。历史服务正常退出会释放 Unix socket；如启动报告 `EADDRINUSE`，先核对持有者与 systemd 的 RuntimeDirectory，勿覆盖仍在使用的端点。

对于已经成对配置 `PA_PUBLISH_GATE_FILE`、`PA_PUBLISH_INBOX` 的实例，手动部署由维护者在 storage 锁内管理门禁。先确认门禁路径没有其他发布占用；在该路径的同目录写入临时普通文件，保证 PA 可读，再原子重命名到门禁路径。每次只写一个状态值：

1. 在停旧 PA 前写 `hold`。停机、完整备份、切换、启动候选服务后，确认状态文件 PID 与候选 PID 一致，并观察到 `publish_standby_ready`。
2. 依次写 `activate`、`opening`，分别等待同一候选进程报告 `publish_activation_ready`、`publish_open_ready`。
3. 确认候选可放行后移除本次门禁文件；PA 会接纳业务并处理暂存的入站消息。中途校验失败须保留门禁与收件箱，先核对生效版本和匹配快照再恢复。退役的发布脚本不会代写这些状态。

## Detective 停用与恢复

保留 `/opt/detective-assistant` 的代码、venv、配置和 Chroma，以及 `/var/lib/mysql` 中的数据库。经确认 MySQL 没有其他业务库，且 Waline 使用独立 SQLite 后，可停用 Detective 后端和 MySQL：

```bash
supervisorctl stop detective
# 备份配置后，将 detective.conf 中的 autostart 和 autorestart 改为 false。
supervisorctl reread
supervisorctl update
systemctl disable --now mysql.service
```

只停止后端会使 Detective API 返回网关错误。暂停公开入口时，只修改共享 Nginx 文件中 `detective.linyouwei.top` 的 HTTPS server block，使普通请求返回503，并保留 ACME 验证路径及证书配置；博客和 Waline server block 保持原样。先备份，`nginx -t` 成功后再 reload。不得停用共享 Nginx 或 Waline。

恢复时开启 MySQL，把 Detective Supervisor 的自动启动配置恢复后启动程序，再恢复 Detective 子域路由；先核对保留代码、数据库和当前博客配置，不直接用陈旧的整份 Nginx 备份覆盖后续改动。

## 更新与回退

### SQLite业务状态与Pi内存执行的切换

本轮不升级schema，但改变执行恢复契约：新聊天不写Pi JSONL或entry关联，旧文件和表原样保留。上线前仍须停服务并按现有storage锁制作完整快照。新状态字段为persistence数组；同时维护root安装的发布器和巡检脚本，使其识别新版业务会话状态及回滚旧版的integrity状态。

若需回退到依赖Pi文件的旧版本，不能假定只切代码即可：新版新建房间可能没有Pi路径，旧版本会拒绝打开。应在保留当前新增原文和诊断的完整备份后，使用匹配旧版本的升级前快照，不伪造JSONL或关联。发布门禁检查失败时沿用独立发布器的配套快照恢复；业务已放行后，不自动覆盖新接收的数据。

更新使用新的发布目录，完成构建和检查后停服务、备份数据，再切换 current 并启动。配置和数据不随发布包替换。若只有代码回退可兼容现有 schema，切回旧代码即可；schema 回退需要同一停机快照中的 SQLite 与 Pi JSONL 一起恢复，不能分别拼接。不要重新启动本机实例与服务器实例同时试用。

### 幂等发布切换与跨版本回滚注意事项

- **切换后就绪等待与自动回滚**：使用 `scripts/ops/deploy-release.mjs` 切换 `/opt/pa/current` 并启动 `pa.service` 后，远程脚本仅当 PID 有效且 `/var/lib/pa/qq-service/status.json` 的 `state` 为就绪或正常业务态（`ready_waiting_for_mention`、`QQ Gateway 已恢复`、`accepted`、`sent`，不再将早期的 `"QQ Gateway READY"` 视为就绪）时才认定切换成功。除缺失 staged 发布目录（`staged_release_missing`，`exit 3`）不触发回滚外，**切换后就绪等待失败（`pa_service_did_not_become_ready`）与后续 `sync-and-check.mjs` 校验失败同样触发自动回滚**（`executeSwitchAndVerify` 自动切回切换前 `/opt/pa/current` 并重启服务）。
- **回滚至 `5c63e6e` 之前版本的跨版本注意事项**：
  1. **压缩摘要长度约束**：自 `0324028` 起压缩摘要输出预算上限提高到 **8000 字**（`memoryOutputBudget`），而 `5c63e6e` 及更早版本按 `Math.min(2000, Math.floor(tokens * 0.23))`（默认 `PA_MEMORY_MAX_OUTPUT_TOKENS=8192` 下为 **1884 字**）校验续聊摘要上限；虽然旧版聊天读取 `conversation_context_state.summary` 正常，但下次触发压缩时可能因既有摘要偏长或沿用旧上限而拒收/缩水。回退前建议确认停机快照或在必要时按同一快照恢复数据。
  2. **`.env` 同步回滚约束**：若生产环境 `.env` 已配置 `PA_MODEL=deepseek-v4.1-flash-1214` 或通用 `PA_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1`，回滚到 `5c63e6e` 之前版本时必须同步回滚 `.env` 中对应的模型与工作空间地址——旧版 `bailianSearchEndpoint` 仅识别北京工作空间地址（开启 `PA_SEARCH_ENABLED=true` 时通用地址会直接启动报错），且旧版 `isBailianDeepSeek` 不识别 `1214` 后缀（会导致 `supportsDeveloperRole`、图片识别及百炼 payload 控制退化）。新增的 `PA_CHAT_THINKING` 与 `PA_MEMORY_COMPRESSION_INTERVAL_DAYS` 会被旧版 `readConfig` 静默忽略。

### schema37 话题归档

升级前先在副本验证旧数据、归档范围和查询结果，确认空表不影响原检索。停写、持存储锁并验证成套备份后，才可在生产副本升级并写入审核通过的归档标记。核对 `user_version=37`、完整性、外键、历史证据、归档数量和检索结果。v36 无法直接打开新库，回退同样遵守下方的成套恢复限制。旧文件整理另见[维护和验证](operations.md#维护和验证)。

### schema36 画像与记忆

1. 切换前在隔离副本验证 从 v34 或 v35 升级、重复打开和旧版恢复。核对数据库完整性、外键、旧任务成员、冻结输入、失败记录、有效画像、旧摘要和历史话题。对已有缺口先登记，不能自动重放模型请求。
2. 经发布授权后，按维护流程停写，保留完整的数据库、关联资产、匹配配置和旧程序检查点。迁移自动生成的单库备份仅供辅助核对。确认无影响切换的在途任务后才升级。
3. 放开流量前检查 `user_version=36`、版本、服务就绪、身份绑定、检查点和未建索引数量。核对所有旧画像和来源能逐版读回。模型重整与数据库升级分开执行，确认原数据未变化后再写入已审核结果。核对第一批压缩、仍在窗口的近期消息和可检索来源。
4. **只回切程序链接不能恢复旧版本。** v34 与 v35 程序拒绝打开 v36 数据库。若切换后尚无新写入，可按获准流程恢复成套检查点。已有写入、调用或投递时先停写并保留增量，不覆盖新库，不重发结果未知的消息。

### schema31增量核对与队列升级

先完成本地回归、服务器构建，停止PA后使用统一storage锁创建`before-schema-31`完整检查点，再以pa用户打开新ConversationStore。迁移新增独立Pi完整性账本、canonical关联索引及research-retention契约1；旧queued且已有run的任务仅修正调度状态，不执行请求。核对原始消息、画像/旧版、研究及整理输入进度和文件哈希，保留env/policy及实际清理drop-in。服务器不重复回归，不手动重试失败研究。

首次启动需要对所有旧任务JSONL建立真实核对checkpoint，可能比后续启动慢；确认QQ READY之外，还须检查`isolatedRooms`和`integrity`，不能把房间隔离误当完整上线。发生隔离保留原文件和账本、停止该房间后台，按[startup-and-scheduling.md](startup-and-scheduling.md)核查；不得直接将dirty/corrupt改成verified。回退旧schema30必须恢复同一完整快照。

### schema33一次性提醒

先完成类型检查、提醒工具/到期发送/台账/迁移定向回归，以及已有渠道生命周期的相关用例；沿用现有模型、QQ白名单和预算，不新增凭据。服务器准备新发布并构建后，在统一storage锁内停PA，创建`before-schema-33`完整检查点，再以pa用户打开新ConversationStore迁移。核对所有旧业务表内容及原研究清理契约保持不变，新增work-ledger契约应为2；不回填历史提醒、不重排失败研究，也不创建收费验证任务。

切换后检查实际进程与状态文件PID一致、QQ就绪、提醒服务started且未failed、房间无隔离及完整性正常。提醒到期检查随harness运行，不需要额外systemd服务或定时器；只发送用户已明确安排的事项，到期不调用模型。研究清理与Mihomo等已有服务保持当前配置，按原规则轮换备份和发布。实际模型时间理解与QQ群@仍需真实客户端验收；回退旧schema31须使用同一停机快照恢复数据。

### 画像策略与本地审阅

当前画像归纳与审阅不升级schema33，也不新增依赖。发布前先完成相关画像、来源权限、回滚及上下文回归；实际清理清单只保存在私有运维目录，不进入Git或发布包。完整版本/正文/事实哈希必须与审阅时一致；变化时重新审阅，不按旧数组索引继续修改。

先在一致的数据库副本演练，确认旧画像和来源行均保留，原始消息、Topic、压缩水位、研究及未处理任务不变；最后一步失败应撤销整批。正式操作在统一storage锁内停PA、创建`before-profile-review`完整检查点，以pa用户通过本地维护接口生成新画像版本，再切换代码并启动。若有在途资料或待自动恢复的失败任务，先完成恢复后重新审阅，不改旧任务状态绕过保护。来源群规则的归位仍走原有维护者权限核验，不自动改成全局AI设定。无需启动新调研、重放历史收费调用或发送QQ测试消息。

上线检查实际进程、QQ就绪、提醒worker、研究状态、隔离房间、SQLite完整性与外键，以及新画像版本和剩余pending；保留配置/人物绑定及其他服务。按原规则轮换备份与发布目录。代码回退兼容schema33，但恢复画像需恢复同一停机数据快照或另行审阅旧版本；不能把回退代码当作已回退画像。

### 研究功能与 schema24

研究功能首次部署将 schema23 升级到24，停机快照标记 `before-schema-24` 检查点。报告目录位于 `PA_DATA_DIR/research`，由现有整个数据目录备份一并保留。先在新发布目录完成构建及研究端到端检查；停止服务并完成快照后，以pa用户打开新版本ConversationStore迁移，核对原文和外键，再切换并启动。不能把旧schema23代码直接指向升级后的数据库。

`PA_RESEARCH_ENABLED` 默认true，独立后台预算默认16次主模型、24次工具、其中6次搜索，轻量采集最多6轮，单任务串行运行。复用当前模型和已启用的搜索/网页读取配置，无需新凭证。群聊与私聊只在原渠道白名单内接入；跨场景研究清单复用 `policy.json` 的可信人物绑定。启动就绪不等于真实研究质量或QQ文件客户端已验收，实际使用说明见 [research.md](research.md)。

### 分阶段研究与 schema25

从schema24升级时，在服务停止、MainPID为0后创建完整快照并标记 `before-schema-25`。新版本以pa用户打开ConversationStore，增量创建研究计划、周期、章节版本和审查表；旧研究档案、失败批次、固定输入、已有进度和原文不改写。迁移前后核对旧表内容哈希、数据文件哈希、完整性和外键。仅切换代码并重启，不调用continue/retry、回填或重放命令；失败研究任务不会被自动领取，失败整理任务也不会因本次升级被重试。

研究high思考与分章调度由代码生效，仍使用已有模型、凭证、允许场景及预算配置。不得为了部署初始化新的机器人凭证或覆盖生产env/policy。服务器只构建和核验迁移，不重复已在本地完成的回归。启动后确认当前发布SHA、schema25、QQ就绪，并核对历史失败批次及调用记录未增加。旧schema24代码不能直接用于升级后的数据库回退；需要恢复同一完整快照。

### 备份与发布保留规则

schema30部署先停服务并创建`before-schema-30`完整检查点，核对原文、旧任务和画像版本未改，检查真实@元数据修复数量及外键，再切换启动。用户已授权部署并检查旧失败补齐；对自动次数耗尽且仍缺组件的当前materials失败，可对最新失败尝试显式recover一次，使用新材料协议，保留旧输入和旧失败行。不要逐条重放所有历史attempt；已成功的组件不能重复生成，研究失败与旧legacy隔离范围保持原规则。

schema29自动记忆恢复部署先停止PA，创建`before-schema-29`完整检查点。迁移新增恢复审计、允许同一原文归属多个资料尝试；旧任务、原文、画像和成员数据逐表校验保持不变，再切换发布并启动。2026-10-23用户已授权上线后核对历史失败整理/压缩的实际补齐：当前materials/compression可按持久退避创建新恢复任务并使用已有模型配置，原失败行不改成成功；研究失败、旧legacy隔离和未知QQ投递不重试。观察恢复任务完成状态、实际成员覆盖和pending归属，不能仅用服务READY或failed数量下降判定补齐。没有失败压缩任务时不强制新建容量压缩；真正存储损坏仍需停止并排查。

schema28健壮性修复先停服务并创建 `before-schema-28` 完整检查点；迁移只增加失败回执表和摘要纠正指纹。核对原文、画像、旧任务输入/进度及外键后再启动。2026-10-23维护授权仅搁置已离线确认拒绝的两批旧materials提案（e54db5a8、af6a19b3），保留失败状态及冻结证据，不重新调用这两批模型；后续队列按原自动整理配置恢复。代码/数据回退仍须同一完整快照，不能将旧schema27代码直接接入schema28库。

schema26研究清单归档升级同样先停服务并创建 `before-schema-26` 完整快照，再增量迁移和核对旧表/文件哈希。新增归档表不删除原档案；定点收费测试必须先停止正常研究领取与整理，仅对明确授权的编号/批次调用runOnce，保留调用诊断，失败不重试。恢复常驻前核对任务状态与通知回执，避免重复运行或意外投递。

schema27仅增加独立资料采集周期表；部署前快照标记 `before-schema-27`，核对全部旧表/文件未改。真实新流程验证需使用已授权的单项预算；明确从头重做时归档旧试验、新建同目标任务，不把旧材料或已失败的工具历史带入纯写作会话。

轻量调研及聊天归档升级仍为schema27，无须触发清理迁移。研究材料保留工具的 `pa-research-retention.service`/`.timer` 模板以preview为安全默认，每日04:45执行；服务器已于2026-10-23经明确授权通过 `actual-cleanup.conf` drop-in启用run/apply，后续部署应保留此已批准配置并核对有效ExecStart，不自动覆盖或改变模式。部署不重试历史失败任务，保留私有配置/人物绑定。详见[研究清理说明](research-retention.md)。

统一使用 `/usr/local/sbin/pa-storage`，实现和 systemd 模板在 `scripts/deployment/`。完整快照只写入 `/var/backups/pa/snapshots/`；不再在 `/root/pa-*` 下另建数据副本。每份快照保存整个数据目录的 `data.tar.gz`、对应代码的 `source.tar.gz`（不含 node_modules）、私有配置和服务单元。完成校验后才写入带 SHA-256 的 `manifest.json` 并原子发布目录；`.partial-*` 和未知格式目录不参与自动删除。

- 保留最近 **3 份完整快照**，并额外保留最近 **2 个标记过的升级检查点**，重叠只保留一份。检查点用于表结构迁移、资料流水线切换等需要恢复旧数据的操作；普通发布不标记检查点。
- 发布代码保留 **current 和最近 2 个其他版本**。正在运行的进程、保留版本通过 node_modules 链接依赖的版本会受到保护；不能为凑够数量删断引用。依赖链接原文含 `..` 分量，或目标的祖先目录也是软链时，轮换会拒绝执行；应先整理成指向真实发布目录中 node_modules 的绝对链接。
- 数据目录中的独立 `pa.sqlite.v*.bak` 仅保留最新 **1 份**，更早的迁移备份由完整快照覆盖。原始聊天、当前数据库、Pi JSONL、图片和诊断文件不由轮换程序删除。
- 每天服务器时间 **04:30** 运行轮换；发布成功后也可手工运行。删除前核验保留快照的校验和、当前发布及 PA 运行进程；检查失败则停止。轮换记录写入 journald，不调用模型。

安装运维入口和定时器（不修改 PA 服务单元）：

```bash
sudo install -d -m 700 /opt/pa/maintenance/storage /var/backups/pa/snapshots
sudo install -m 755 scripts/deployment/pa-storage.mjs /opt/pa/maintenance/storage/pa-storage.mjs
sudo install -m 755 scripts/deployment/pa-storage /usr/local/sbin/pa-storage
sudo install -m 644 scripts/deployment/pa-retention.service scripts/deployment/pa-retention.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pa-retention.timer
sudo pa-storage plan
```

发布、创建快照、切换 current 和轮换必须共用 `/run/lock/pa-storage.lock`。入口已取得该锁；执行整段发布脚本时应在外层取得一次锁，内部直接调用 Node 脚本，避免嵌套 flock。准备中的发布目录使用非 Git SHA 名称，构建完成后才改为最终 SHA 名称。先停止 PA，再创建快照；快照命令不会自行停止或启动服务，也不允许对正在运行的数据目录制作假定一致的副本：

```bash
sudo systemctl stop pa.service
sudo pa-storage backup
# 涉及需要回退数据的升级时，改用 backup --checkpoint before-schema-N。
# 完成升级、切换 current 并启动 PA，确认正常后再执行：
sudo pa-storage prune --apply
sudo systemctl list-timers pa-retention.timer
sudo journalctl -u pa-retention.service -n 20 --no-pager
```

恢复时先停止 PA，把同一快照中的数据库和 Pi 文件作为整个数据目录恢复，不能与现有会话文件混用；按需恢复该份配置及服务单元。旧发布目录已轮换时，使用同份 `source.tar.gz` 和 lockfile 重建依赖。升级检查点不是当前消息的副本，恢复旧快照会失去快照之后的变化。这些快照保存在同一台服务器，仅用于回退，不等于异地备份。

## PA 网页读取代理

Mihomo 作为独立的 `mihomo-pa.service` 运行，只监听 `127.0.0.1:17890`，不启用 TUN、系统代理或公网代理入口。安装二进制位于 `/opt/mihomo-pa/mihomo`，私有配置位于 `/etc/mihomo-pa/config.yaml`，订阅缓存及节点选择位于 `/var/lib/mihomo-pa`。服务和不含凭证的配置模板见 `scripts/deployment/mihomo-pa.service`、`scripts/deployment/mihomo-pa.example.yaml`。安装时校验官方发布文件的 SHA-256；私有配置使用 root:mihomo-pa、640，缓存目录只允许服务账号访问。订阅每天直接刷新，已有缓存供重启时使用；真实订阅地址和节点凭证不得进入代码仓库或日志输出。

`PA-Proxy` 使用 `url-test` 自动选线：每60秒进行一次HTTPS健康检查，单次5秒超时、要求HTTP 204；当前节点可用时，延迟改善超过100ms才切换，当前节点不可用时重新选择可用线路。节点由 `use: [subscription]` 引入，因此实际定时探测必须同时配置在 `proxy-providers.subscription.health-check`，不能只修改组的 `interval`。provider与组都筛掉流量/到期信息等占位项，`lazy: false` 保持空闲时也持续探测。内核的选线结果最多缓存10秒，探测失败后切换可能有短暂延迟。探测结果只代表测试地址当时的连通性和延迟；换线作用于后续连接，现有抓取不会自动续传或重试。字段语义见 [Mihomo自动选择](https://wiki.metacubex.one/config/proxy-groups/url-test/)、[代理组健康检查](https://wiki.metacubex.one/config/proxy-groups/#url)和[v1.19.32选线实现](https://github.com/MetaCubeX/mihomo/blob/v1.19.32/adapter/outboundgroup/urltest.go)。

从手选组升级时，还需通过 Unix 控制接口调用 `DELETE /proxies/PA-Proxy`，清除并持久化该组之前保存的固定选择。验收要确认组的 `type=URLTest` 且 `fixed` 为空，热重载后仍为空，并实测故障探测后的自动换线；仅修改类型或看到定时测速记录不能证明已经解除手动固定。此操作只清除该组的选线偏好，不删除订阅、缓存文件或其他组。

在 `/etc/pa/pa.env` 设置 `PA_FETCH_PROXY_URL=http://127.0.0.1:17890`；需要通过公共 DNS 解析网页目标时，同时设置 `PA_FETCH_PUBLIC_DNS=true`。这两个配置仅作用于 `web_fetch` 及其 DNS 查询，不配置 `HTTP_PROXY`、`HTTPS_PROXY` 或全局网络 agent。QQ Gateway、QQ API、DeepSeek 模型/整理/搜索 API 及图片上传继续使用原连接。DeepSeek 服务端原生搜索的出站网络由 DeepSeek 控制，不经过 PA 的代理。

网页读取先解析并检查目标地址，再用 HTTP CONNECT 连接已验证的公网 IP；TLS 的服务器名、证书校验和 HTTP Host 保留原网页域名。代理不重新解析网页域名；内网地址、重定向和现有响应大小限制仍按原规则拒绝。普通聊天读取失败不自动重试；独立研究任务对临时网络错误最多尝试两次，仍使用原代理，不回退直连。当前只支持无认证、无路径/查询/片段的 HTTP 代理 URL。

验证时分别检查：Mihomo 仅监听回环；以 pa 用户调用实际 `fetchWebPage` 读取外网正文及公共 DNS；非公网地址仍被拒绝；PA 进程没有全局代理变量，QQ 重新就绪且 DeepSeek API 仍可直连。控制接口仅提供本机 Unix socket `/run/mihomo-pa/controller.sock`，可由服务器操作者检查节点及连接，不开放 HTTP 管理端口。此次接入无需修改 Nginx、Waline 或安全组。

回退时先将 PA 切回此前发布并恢复对应配置，确认 QQ 就绪后，再停用 `mihomo-pa.service`；不修改数据库、摘要或任务水位。

### 旧计数队列退出

升级到含schema v16的发布后，若仍有旧count任务阻塞，先停PA服务、备份整个 `/var/lib/pa` 及配置；在服务保持停止时，以pa用户运行维护命令：

```bash
sudo -u pa env PA_DATA_DIR=/var/lib/pa /opt/node-v24.15.0/bin/node /opt/pa/current/dist/memory-jobs-cli.js retire-count CONVERSATION_ID '旧计数任务退出执行，原文交85%滚动容量压缩'
```

此命令不需要模型/QQ凭证，不调用模型。只支持该会话首次rolling快照前的无租约queued/failed旧count任务；原行与旧搁置记录不变，新旁表保存退役原因和哈希。核对原文、任务和画像数据未变、retired数量及可执行队列为零后再启动服务。原文继续参与上下文，并在真实达到85%时进入新容量任务；不要把普通defer当作这次协议切换，否则会留下永久保留的原文缺口。

### schema22显式历史回填

先在本地完成验证，再停止PA服务，备份整个数据目录、配置、策略和服务单元。在新发布目录以pa用户打开数据库完成保留式迁移，核对原始消息、旧任务行及已有画像版本的哈希和外键；服务器无需重跑回归。按[记忆维护说明](memory.md#历史资料回填)执行plan、reserve和run，生产配置由原EnvironmentFile加载，不复制凭证到发布包。

群聊和私聊的回填顺序执行，避免共享人物/AI画像同时写入导致版本冲突。run只处理固定截止及任务范围，失败不能当作清空积压，保留输入、诊断与进度后明确处理；未经授权不自动重试收费调用。确认原文和旧版本保留、各run状态、剩余pending及压缩游标未变后启动服务；正常10/30分钟资料计时与85%压缩各自恢复。
