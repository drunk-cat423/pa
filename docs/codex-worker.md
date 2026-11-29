# 旧 Codex 任务历史服务

服务通过本机 Unix socket 为本人提供历史查询。保留原有的 `PA_CODEX_OWNER`、`PA_CODEX_STATE_DIR` 和 `PA_CODEX_SOCKET`，继续使用原账号和受限 socket 组。运行此服务只需 Node 和已有记录。服务启动后只开放按本人查询旧账本及其版本的 GET 请求，旧派单与续办被拒绝。

仓库内的 `scripts/deployment/pa-codex-worker.service` 是只读服务模板。历史目录位于原来的状态路径；不要改写原任务状态、清理工作区或复制订阅凭证。独立服务的升级和在途任务处理见[部署说明](deployment.md#旧-codex-委派退役)。
